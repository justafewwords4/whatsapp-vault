/**
 * ChatVault — WhatsApp Web Content Script
 *
 * Runs strictly on https://web.whatsapp.com/* in an isolated world.
 * Performs controlled, non-blocking upward auto-scroll and extracts messages
 * and loaded media locally without transmitting anything off-device.
 */

(() => {
  if (window.__CHATVAULT_CONTENT_LOADED__) return;
  window.__CHATVAULT_CONTENT_LOADED__ = true;

  const SPEED_PRESETS = {
    safe: { delayMs: 780, maxStaleRounds: 14, scrollRatio: 0.7 },
    normal: { delayMs: 450, maxStaleRounds: 10, scrollRatio: 0.85 },
    fast: { delayMs: 240, maxStaleRounds: 7, scrollRatio: 1.0 },
  };

  const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB safety cap per embedded image
  const CHUNK_TARGET_BYTES = 3.5 * 1024 * 1024; // Keep IPC messages well below Chrome limits

  const state = {
    running: false,
    paused: false,
    stopMode: null, // 'keep' | 'cancel' | null
    sessionId: null,
  };

  // ---------- Utilities ----------

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function yieldMainThread() {
    await new Promise((resolve) => requestAnimationFrame(() => resolve()));
    if (typeof scheduler !== 'undefined' && typeof scheduler.yield === 'function') {
      await scheduler.yield();
    }
  }

  function prefersDayFirst() {
    const lang = (document.documentElement.lang || navigator.language || 'en-US').toLowerCase();
    // US & PH typically default to MM/DD/YYYY; most other locales (es, en-GB, pt, fr, de, etc.) use DD/MM/YYYY
    if (lang === 'en-us' || lang === 'en' || lang.startsWith('en-us') || lang.startsWith('en-ph')) {
      return false;
    }
    return true;
  }

  /**
   * Parse WhatsApp Web's `data-pre-plain-text` attribute.
   * Examples:
   *   "[19:05, 29/11/2026] Ana López: "
   *   "[7:05 PM, 11/29/2026] John Doe: "
   *   "[7:05 p. m., 29/11/2026] Ana: "
   *   "[29/11/2026, 19:05] Ana: "
   */
  function parsePrePlainText(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const match = raw.match(/^\s*\[([^\]]+)\]\s*(.*?):\s*$/);
    if (!match) return null;

    const meta = match[1].trim();
    const sender = match[2].trim();

    // Extract time (supports 24h and 12h with AM/PM or a. m./p. m.)
    const timeMatch = meta.match(
      /(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm|a\.?\s*m\.?|p\.?\s*m\.?)?/i
    );
    // Extract date (DD/MM/YYYY, MM/DD/YYYY, YYYY-MM-DD, DD.MM.YYYY, etc.)
    const dateMatch = meta.match(/(\d{1,4})[\/.\-](\d{1,2})[\/.\-](\d{1,4})/);

    let epochMs = null;
    let isoDate = null;

    if (dateMatch) {
      let p1 = parseInt(dateMatch[1], 10);
      let p2 = parseInt(dateMatch[2], 10);
      let p3 = parseInt(dateMatch[3], 10);
      let year, month, day;

      if (p1 > 1000) {
        // YYYY-MM-DD
        year = p1;
        month = p2;
        day = p3;
      } else {
        year = p3 < 100 ? 2000 + p3 : p3;
        if (p1 > 12) {
          day = p1;
          month = p2;
        } else if (p2 > 12) {
          month = p1;
          day = p2;
        } else if (prefersDayFirst()) {
          day = p1;
          month = p2;
        } else {
          month = p1;
          day = p2;
        }
      }

      let hours = 0;
      let minutes = 0;
      let seconds = 0;

      if (timeMatch) {
        hours = parseInt(timeMatch[1], 10);
        minutes = parseInt(timeMatch[2], 10);
        seconds = timeMatch[3] ? parseInt(timeMatch[3], 10) : 0;
        const meridiem = (timeMatch[4] || '').toLowerCase().replace(/[\s.]/g, '');
        if (meridiem === 'pm' && hours < 12) hours += 12;
        if (meridiem === 'am' && hours === 12) hours = 0;
      }

      const d = new Date(year, month - 1, day, hours, minutes, seconds);
      if (!Number.isNaN(d.getTime())) {
        epochMs = d.getTime();
        isoDate = d.toISOString();
      }
    }

    return {
      rawTimestamp: meta,
      sender,
      epochMs,
      isoDate,
    };
  }

  /**
   * Extract readable text from a message node while preserving emojis (<img alt="...">)
   * and line breaks (<br>).
   */
  function extractRichText(root) {
    if (!root) return '';
    let out = '';

    function walk(node) {
      if (!node) return;
      if (node.nodeType === Node.TEXT_NODE) {
        out += node.nodeValue || '';
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;

      const tag = node.tagName;
      if (tag === 'BR') {
        out += '\n';
        return;
      }
      if (tag === 'IMG') {
        const alt = node.getAttribute('alt');
        if (alt) out += alt;
        return;
      }
      for (const child of node.childNodes) {
        walk(child);
      }
    }

    walk(root);
    return out.replace(/\u200e|\u200f/g, '').trim();
  }

  // ---------- DOM Discovery ----------

  function getMainPane() {
    return document.querySelector('#main');
  }

  function getChatTitle(mainPane) {
    if (!mainPane) return null;
    const header = mainPane.querySelector('header');
    if (!header) return null;

    const selectors = [
      '[data-testid="conversation-info-header-chat-title"]',
      'span[dir="auto"][title]',
      'div[role="button"] span[dir="auto"]',
      'span[dir="auto"]',
    ];

    for (const sel of selectors) {
      const el = header.querySelector(sel);
      if (el) {
        const text = (el.getAttribute('title') || extractRichText(el) || '').trim();
        if (text) return text;
      }
    }
    return null;
  }

  function findScrollContainer(mainPane) {
    if (!mainPane) return null;

    // 1. Check known semantic containers first
    const preferred = [
      mainPane.querySelector('[data-testid="conversation-panel-messages"]'),
      mainPane.querySelector('[role="application"]')?.parentElement,
    ].filter(Boolean);

    for (const candidate of preferred) {
      let cur = candidate;
      for (let depth = 0; depth < 4 && cur && cur !== mainPane; depth++) {
        const style = getComputedStyle(cur);
        if (
          (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
          cur.clientHeight > 120
        ) {
          return cur;
        }
        cur = cur.parentElement;
      }
    }

    // 2. Dynamic fallback: climb from any message element inside #main
    const sampleMsg = mainPane.querySelector('[data-id], .message-in, .message-out');
    if (sampleMsg) {
      let cur = sampleMsg.parentElement;
      while (cur && cur !== mainPane) {
        const style = getComputedStyle(cur);
        if (
          (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
          cur.clientHeight > 120
        ) {
          return cur;
        }
        cur = cur.parentElement;
      }
    }

    // 3. Broadest fallback: largest scrollable div inside #main
    const divs = mainPane.querySelectorAll('div');
    let best = null;
    let bestArea = 0;
    for (const div of divs) {
      if (div.clientHeight < 150 || div.clientWidth < 200) continue;
      const style = getComputedStyle(div);
      if (style.overflowY === 'auto' || style.overflowY === 'scroll') {
        const area = div.clientHeight * div.clientWidth;
        if (area > bestArea) {
          bestArea = area;
          best = div;
        }
      }
    }
    return best;
  }

  function getChatInfo() {
    const mainPane = getMainPane();
    if (!mainPane) {
      return { hasOpenChat: false, chatName: null };
    }
    const chatName = getChatTitle(mainPane);
    const scroller = findScrollContainer(mainPane);
    return {
      hasOpenChat: Boolean(chatName && scroller),
      chatName: chatName || null,
    };
  }

  // ---------- Media Capture ----------

  async function blobUrlToDataUrl(url) {
    try {
      const response = await fetch(url);
      if (!response.ok) return null;
      const blob = await response.blob();
      if (blob.size > MAX_IMAGE_BYTES) return null;
      return await new Promise((resolve) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(typeof reader.result === 'string' ? reader.result : null);
        reader.onerror = () => resolve(null);
        reader.readAsDataURL(blob);
      });
    } catch {
      return null;
    }
  }

  function imgElementToDataUrl(img) {
    try {
      if (!img.complete || img.naturalWidth === 0 || img.naturalHeight === 0) return null;
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(img, 0, 0);
      return canvas.toDataURL('image/png');
    } catch {
      return null;
    }
  }

  async function captureBubbleMedia(rowEl, mediaCache) {
    const mediaList = [];
    const imgs = rowEl.querySelectorAll('img');

    for (const img of imgs) {
      // Skip emojis and tiny UI icons
      if (
        img.classList.contains('emoji') ||
        img.closest('[data-testid="msg-meta"]') ||
        img.closest('[data-testid="quoted-message"]')
      ) {
        continue;
      }
      const rect = img.getBoundingClientRect();
      const natW = img.naturalWidth || rect.width;
      const natH = img.naturalHeight || rect.height;
      if (natW < 36 && natH < 36) continue;

      const src = img.currentSrc || img.src || '';
      if (!src) continue;
      // Skip profile avatars (usually circular small thumbnails with pps.whatsapp.net or data-testid="default-user")
      if (img.closest('[data-testid="avatar"]') || src.includes('pps.whatsapp.net')) {
        continue;
      }

      if (mediaCache.has(src)) {
        const cached = mediaCache.get(src);
        if (cached) mediaList.push(cached);
        continue;
      }

      let dataUrl = null;
      if (src.startsWith('data:image/')) {
        dataUrl = src;
      } else if (src.startsWith('blob:')) {
        dataUrl = await blobUrlToDataUrl(src);
        if (!dataUrl) dataUrl = imgElementToDataUrl(img);
      }

      if (dataUrl) {
        const mimeMatch = dataUrl.match(/^data:([^;]+);base64,/);
        const mime = mimeMatch ? mimeMatch[1] : 'image/jpeg';
        const isSticker = Boolean(
          img.closest('[data-testid="sticker"]') ||
            mime === 'image/webp' ||
            (img.alt && img.alt.toLowerCase().includes('sticker'))
        );
        const item = {
          kind: isSticker ? 'sticker' : 'image',
          mime,
          dataUrl,
          alt: img.alt || '',
        };
        mediaCache.set(src, item);
        mediaList.push(item);
      }
    }

    return mediaList;
  }

  // ---------- Message Parsing ----------

  function detectMessageTypeAndAttachments(rowEl, mediaItems, text) {
    if (rowEl.querySelector('[data-testid="audio-play"], [data-testid="ptt-status"], audio')) {
      const dur = rowEl.querySelector('[data-testid="audio-duration"]')?.textContent?.trim() || '';
      return {
        type: 'audio',
        attachmentLabel: dur ? `[Audio ${dur}]` : '[Audio]',
      };
    }
    if (rowEl.querySelector('[data-testid="media-play"], [data-testid="video-pip"], video')) {
      return { type: 'video', attachmentLabel: '[Video]' };
    }
    if (rowEl.querySelector('[data-testid="document-thumb"], [data-testid="audio-file"]')) {
      const docName =
        rowEl.querySelector('span[title]')?.getAttribute('title') ||
        rowEl.querySelector('[dir="auto"]')?.textContent?.trim() ||
        'Document';
      return { type: 'document', attachmentLabel: `[Document: ${docName}]` };
    }
    if (mediaItems.some((m) => m.kind === 'sticker')) {
      return { type: 'sticker', attachmentLabel: '[Sticker]' };
    }
    if (mediaItems.length > 0 || rowEl.querySelector('[data-testid="image-thumb"]')) {
      return { type: 'image', attachmentLabel: text ? '' : '[Image]' };
    }
    return { type: 'text', attachmentLabel: '' };
  }

  function extractQuotedMessage(rowEl) {
    const quoteBox =
      rowEl.querySelector('[data-testid="quoted-message"]') ||
      rowEl.querySelector('[aria-label*="Quoted"]') ||
      rowEl.querySelector('.quoted-mention')?.closest('div[role="button"], div');

    if (!quoteBox) return null;
    const textEl = quoteBox.querySelector('.quoted-mention, [dir="auto"], span');
    const quoteText = extractRichText(textEl || quoteBox);
    if (!quoteText) return null;

    const authorEl = quoteBox.querySelector('span[dir="auto"]');
    const quoteAuthor = authorEl && authorEl !== textEl ? extractRichText(authorEl) : '';
    return { author: quoteAuthor, text: quoteText };
  }

  function extractFallbackTime(rowEl) {
    const meta = rowEl.querySelector('[data-testid="msg-meta"]');
    if (meta) {
      const t = meta.textContent?.trim();
      if (t) return t;
    }
    // Look for short time-like text in trailing spans
    const spans = rowEl.querySelectorAll('span[dir="auto"]');
    for (let i = spans.length - 1; i >= 0; i--) {
      const txt = (spans[i].textContent || '').trim();
      if (/^\d{1,2}:\d{2}(\s*(am|pm|a\.?\s*m\.?|p\.?\s*m\.?))?$/i.test(txt)) {
        return txt;
      }
    }
    return '';
  }

  function extractGroupSenderName(rowEl) {
    // Group chats often display sender name in an author span above the text
    const candidates = rowEl.querySelectorAll(
      '[data-testid="author"], span[dir="auto"][role="button"], ._ahxt'
    );
    for (const el of candidates) {
      if (el.closest('[data-testid="quoted-message"]')) continue;
      const t = extractRichText(el);
      if (t) return t;
    }
    return '';
  }

  async function parseRowElement(rowEl, chatName, options, mediaCache) {
    const dataId =
      rowEl.getAttribute('data-id') ||
      rowEl.querySelector('[data-id]')?.getAttribute('data-id') ||
      null;

    const isOutgoing = Boolean(
      (dataId && dataId.startsWith('true_')) ||
        rowEl.classList.contains('message-out') ||
        rowEl.querySelector('.message-out')
    );
    const isIncoming = Boolean(
      (dataId && dataId.startsWith('false_')) ||
        rowEl.classList.contains('message-in') ||
        rowEl.querySelector('.message-in')
    );

    // System message / date divider handling
    if (!isOutgoing && !isIncoming) {
      if (!options.includeSystem) return null;
      const sysText = extractRichText(rowEl);
      if (!sysText || sysText.length > 260) return null;
      // Ignore interactive "load older messages" prompt banners
      if (/older messages|mensajes m[aá]s antiguos/i.test(sysText)) return null;
      const sysId = dataId || `sys_${sysText.slice(0, 64)}`;
      return {
        id: sysId,
        direction: 'system',
        sender: 'System',
        text: sysText,
        timestampRaw: '',
        isoDate: null,
        epochMs: null,
        type: 'system',
        quote: null,
        media: [],
      };
    }

    // Parse data-pre-plain-text
    const preEl = rowEl.hasAttribute('data-pre-plain-text')
      ? rowEl
      : rowEl.querySelector('[data-pre-plain-text]');
    const preAttr = preEl?.getAttribute('data-pre-plain-text') || '';
    const parsedMeta = parsePrePlainText(preAttr);

    // Extract text body (excluding quoted replies)
    const textContainers = rowEl.querySelectorAll(
      '.selectable-text.copyable-text, [data-testid="selectable-text"]'
    );
    const textParts = [];
    for (const tc of textContainers) {
      if (tc.closest('[data-testid="quoted-message"]')) continue;
      const t = extractRichText(tc);
      if (t) textParts.push(t);
    }
    const text = textParts.join('\n').trim();

    // Quoted message
    const quote = extractQuotedMessage(rowEl);

    // Media capture
    const media = options.includeMedia ? await captureBubbleMedia(rowEl, mediaCache) : [];
    const { type, attachmentLabel } = detectMessageTypeAndAttachments(rowEl, media, text);

    const finalText = text || attachmentLabel;
    if (!finalText && media.length === 0) return null;

    const fallbackTime = extractFallbackTime(rowEl);
    const sender =
      parsedMeta?.sender ||
      (isOutgoing ? 'You' : extractGroupSenderName(rowEl) || chatName || 'Contact');

    const timestampRaw = parsedMeta?.rawTimestamp || fallbackTime || '';
    const id =
      dataId ||
      `msg_${isOutgoing ? 'out' : 'in'}_${timestampRaw}_${sender}_${finalText.slice(0, 48)}`;

    return {
      id,
      direction: isOutgoing ? 'out' : 'in',
      sender,
      text: finalText,
      timestampRaw,
      isoDate: parsedMeta?.isoDate || null,
      epochMs: parsedMeta?.epochMs || null,
      type,
      quote,
      media,
    };
  }

  // ---------- Order-Preserving Merge ----------

  /**
   * Merges a top-to-bottom batch of IDs into the master chronological ID list.
   * Because we scroll upward, new batches overlap near the top of `orderedIds`.
   */
  function mergeOrderedIds(orderedIds, batchIds) {
    if (batchIds.length === 0) return orderedIds;
    if (orderedIds.length === 0) {
      return [...new Set(batchIds)];
    }

    const existingSet = new Set(orderedIds);
    // Find first batch item that already exists in orderedIds
    let firstOverlapBatchIdx = -1;
    let firstOverlapMasterIdx = -1;

    for (let i = 0; i < batchIds.length; i++) {
      if (existingSet.has(batchIds[i])) {
        firstOverlapBatchIdx = i;
        firstOverlapMasterIdx = orderedIds.indexOf(batchIds[i]);
        break;
      }
    }

    if (firstOverlapBatchIdx === -1) {
      // No overlap — since we are scrolling upward, these are older messages -> prepend
      const uniqueNew = batchIds.filter((id) => !existingSet.has(id));
      return [...uniqueNew, ...orderedIds];
    }

    // Items before firstOverlapBatchIdx belong immediately before firstOverlapMasterIdx
    const beforeAnchor = [];
    for (let i = 0; i < firstOverlapBatchIdx; i++) {
      const id = batchIds[i];
      if (!existingSet.has(id)) {
        beforeAnchor.push(id);
        existingSet.add(id);
      }
    }

    const result = [...orderedIds];
    if (beforeAnchor.length > 0) {
      result.splice(firstOverlapMasterIdx, 0, ...beforeAnchor);
    }

    // Any remaining unseen items after firstOverlapBatchIdx get inserted right after their preceding known neighbor
    for (let i = firstOverlapBatchIdx + 1; i < batchIds.length; i++) {
      const id = batchIds[i];
      if (existingSet.has(id)) continue;
      const prevId = batchIds[i - 1];
      const prevIdx = result.indexOf(prevId);
      if (prevIdx !== -1) {
        result.splice(prevIdx + 1, 0, id);
      } else {
        result.push(id);
      }
      existingSet.add(id);
    }

    return result;
  }

  // ---------- Auto-Scroll Helpers ----------

  function isLoadingOlder(mainPane) {
    if (!mainPane) return false;
    return Boolean(
      mainPane.querySelector(
        '[data-testid="spinner"], [role="progressbar"], [aria-label*="Loading"], [aria-label*="Cargando"]'
      )
    );
  }

  function tryClickLoadOlderButton(mainPane) {
    if (!mainPane) return false;
    const buttons = mainPane.querySelectorAll('button, [role="button"]');
    for (const btn of buttons) {
      const txt = (btn.textContent || '').trim();
      if (
        /older messages from your phone|get older messages|mensajes m[aá]s antiguos|obtener mensajes/i.test(
          txt
        )
      ) {
        btn.click();
        return true;
      }
    }
    return false;
  }

  function collectVisibleRowElements(scroller) {
    // Primary: direct message rows with data-id
    const dataIdNodes = scroller.querySelectorAll('[data-id]');
    if (dataIdNodes.length > 0) {
      const seen = new Set();
      const rows = [];
      for (const el of dataIdNodes) {
        const id = el.getAttribute('data-id');
        if (!id || seen.has(id)) continue;
        seen.add(id);
        rows.push(el);
      }
      return rows;
    }

    // Fallback: .message-in / .message-out elements
    return Array.from(scroller.querySelectorAll('.message-in, .message-out'));
  }

  function sendProgress(payload) {
    try {
      chrome.runtime.sendMessage({ type: 'EXTRACTION_PROGRESS', ...payload });
    } catch {
      // Side panel might have closed
    }
  }

  async function sendResultInChunks(meta, messages) {
    let chunk = [];
    let chunkBytes = 0;
    let chunkIndex = 0;

    for (const msg of messages) {
      const approxSize = JSON.stringify(msg).length;
      if (chunk.length > 0 && chunkBytes + approxSize > CHUNK_TARGET_BYTES) {
        await chrome.runtime.sendMessage({
          type: 'EXTRACTION_CHUNK',
          sessionId: meta.sessionId,
          chunkIndex,
          messages: chunk,
        });
        chunkIndex++;
        chunk = [];
        chunkBytes = 0;
        await yieldMainThread();
      }
      chunk.push(msg);
      chunkBytes += approxSize;
    }

    if (chunk.length > 0) {
      await chrome.runtime.sendMessage({
        type: 'EXTRACTION_CHUNK',
        sessionId: meta.sessionId,
        chunkIndex,
        messages: chunk,
      });
    }

    await chrome.runtime.sendMessage({
      type: 'EXTRACTION_COMPLETE',
      meta,
      totalMessages: messages.length,
    });
  }

  // ---------- Main Extraction Loop ----------

  async function runExtraction(options) {
    const mainPane = getMainPane();
    const chatName = getChatTitle(mainPane);
    const scroller = findScrollContainer(mainPane);

    if (!mainPane || !chatName || !scroller) {
      chrome.runtime.sendMessage({
        type: 'EXTRACTION_ERROR',
        error: 'No active WhatsApp Web conversation found.',
      });
      return;
    }

    const preset = SPEED_PRESETS[options.speed] || SPEED_PRESETS.normal;
    const dateFromMs = options.dateFrom ? new Date(`${options.dateFrom}T00:00:00`).getTime() : null;
    const dateToMs = options.dateTo ? new Date(`${options.dateTo}T23:59:59.999`).getTime() : null;

    state.running = true;
    state.paused = false;
    state.stopMode = null;
    state.sessionId = `cv_${Date.now()}`;

    const messageMap = new Map();
    const mediaCache = new Map();
    let orderedIds = [];
    let staleRounds = 0;
    let pastDateFromRounds = 0;
    let totalMediaCount = 0;
    let oldestEpochMs = null;
    let oldestDateLabel = '';

    // Remember original scroll position so we don't leave the chat jarring if cancelled
    const initialScrollTop = scroller.scrollTop;

    try {
      while (state.running) {
        if (state.stopMode === 'cancel' || state.stopMode === 'keep') {
          break;
        }

        if (state.paused) {
          sendProgress({
            status: 'paused',
            count: messageMap.size,
            mediaCount: totalMediaCount,
            oldestDate: oldestDateLabel,
          });
          await sleep(250);
          continue;
        }

        const rowEls = collectVisibleRowElements(scroller);
        const batchIds = [];
        let newlyAddedInBatch = 0;
        let batchOldestMs = null;

        // Process visible DOM rows in small non-blocking chunks
        const BATCH_STEP = 15;
        for (let i = 0; i < rowEls.length; i += BATCH_STEP) {
          if (state.stopMode) break;
          const slice = rowEls.slice(i, i + BATCH_STEP);

          for (const rowEl of slice) {
            const parsed = await parseRowElement(rowEl, chatName, options, mediaCache);
            if (!parsed) continue;

            batchIds.push(parsed.id);

            const existing = messageMap.get(parsed.id);
            if (!existing) {
              messageMap.set(parsed.id, parsed);
              newlyAddedInBatch++;
              totalMediaCount += parsed.media.length;
            } else if (existing.media.length === 0 && parsed.media.length > 0) {
              // Enrich with newly loaded media if image finished decoding on revisit
              existing.media = parsed.media;
              totalMediaCount += parsed.media.length;
            }

            if (parsed.epochMs !== null) {
              if (batchOldestMs === null || parsed.epochMs < batchOldestMs) {
                batchOldestMs = parsed.epochMs;
              }
              if (oldestEpochMs === null || parsed.epochMs < oldestEpochMs) {
                oldestEpochMs = parsed.epochMs;
                oldestDateLabel = new Date(oldestEpochMs).toLocaleDateString();
              }
            }
          }

          await yieldMainThread();
        }

        orderedIds = mergeOrderedIds(orderedIds, batchIds);

        sendProgress({
          status: 'running',
          count: messageMap.size,
          mediaCount: totalMediaCount,
          oldestDate: oldestDateLabel,
        });

        // Early stop if we passed the user's "From date"
        if (dateFromMs !== null && batchOldestMs !== null && batchOldestMs < dateFromMs) {
          pastDateFromRounds++;
          if (pastDateFromRounds >= 2) {
            break;
          }
        }

        // Scroll upward to load older messages
        const prevScrollTop = scroller.scrollTop;
        const prevScrollHeight = scroller.scrollHeight;
        const stepPx = Math.max(420, Math.floor(scroller.clientHeight * preset.scrollRatio));

        if (prevScrollTop > 0) {
          scroller.scrollTop = Math.max(0, prevScrollTop - stepPx);
        } else {
          // Already at scrollTop 0: nudge slightly to trigger WhatsApp's top intersection loader
          scroller.scrollTop = 10;
          await sleep(60);
          scroller.scrollTop = 0;
        }

        if (options.autoClickOlder) {
          tryClickLoadOlderButton(mainPane);
        }

        await sleep(preset.delayMs);

        // If WhatsApp is actively fetching older messages from phone/IndexedDB, wait patiently
        let spinnerWait = 0;
        while (isLoadingOlder(mainPane) && spinnerWait < 10 && !state.stopMode) {
          await sleep(450);
          spinnerWait++;
        }

        const movedOrGrew =
          scroller.scrollTop !== prevScrollTop || scroller.scrollHeight !== prevScrollHeight;

        if (newlyAddedInBatch === 0 && !movedOrGrew && scroller.scrollTop <= 2) {
          staleRounds++;
          if (staleRounds >= preset.maxStaleRounds) {
            break;
          }
        } else {
          staleRounds = 0;
        }
      }

      if (state.stopMode === 'cancel') {
        scroller.scrollTop = initialScrollTop;
        chrome.runtime.sendMessage({ type: 'EXTRACTION_CANCELLED' });
        return;
      }

      // Build chronologically ordered array & apply optional date range filter
      let finalMessages = orderedIds
        .map((id) => messageMap.get(id))
        .filter(Boolean);

      if (dateFromMs !== null || dateToMs !== null) {
        finalMessages = finalMessages.filter((msg) => {
          if (msg.epochMs === null) {
            // Keep system or undated items only if no strict bounds exclude them
            return dateFromMs === null && dateToMs === null;
          }
          if (dateFromMs !== null && msg.epochMs < dateFromMs) return false;
          if (dateToMs !== null && msg.epochMs > dateToMs) return false;
          return true;
        });
      }

      // Assign final sequential index and count media accurately
      let finalMediaCount = 0;
      finalMessages.forEach((msg, idx) => {
        msg.index = idx + 1;
        finalMediaCount += msg.media.length;
      });

      const meta = {
        sessionId: state.sessionId,
        chatName,
        exportedAt: new Date().toISOString(),
        dateFrom: options.dateFrom || null,
        dateTo: options.dateTo || null,
        messageCount: finalMessages.length,
        mediaCount: finalMediaCount,
        stoppedEarly: state.stopMode === 'keep',
      };

      await sendResultInChunks(meta, finalMessages);
    } catch (err) {
      chrome.runtime.sendMessage({
        type: 'EXTRACTION_ERROR',
        error: err?.message || String(err),
      });
    } finally {
      state.running = false;
      state.paused = false;
      state.stopMode = null;
    }
  }

  // ---------- Message Listener ----------

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message.type !== 'string') return;

    switch (message.type) {
      case 'PING': {
        sendResponse({ ok: true });
        return;
      }
      case 'GET_CHAT_INFO': {
        sendResponse({
          ok: true,
          ...getChatInfo(),
          isRunning: state.running,
          isPaused: state.paused,
        });
        return;
      }
      case 'START_EXTRACTION': {
        if (state.running) {
          sendResponse({ ok: false, error: 'Extraction already in progress.' });
          return;
        }
        sendResponse({ ok: true });
        runExtraction(message.options || {});
        return;
      }
      case 'PAUSE_EXTRACTION': {
        if (state.running) state.paused = true;
        sendResponse({ ok: true });
        return;
      }
      case 'RESUME_EXTRACTION': {
        if (state.running) state.paused = false;
        sendResponse({ ok: true });
        return;
      }
      case 'STOP_EXTRACTION': {
        if (state.running) {
          state.paused = false;
          state.stopMode = message.keep ? 'keep' : 'cancel';
        }
        sendResponse({ ok: true });
        return;
      }
    }
  });
})();
