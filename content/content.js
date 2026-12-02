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
    safe: { delayMs: 950, maxStaleRounds: 16, scrollRatio: 0.45, mediaWaitMs: 650 },
    normal: { delayMs: 620, maxStaleRounds: 12, scrollRatio: 0.55, mediaWaitMs: 400 },
    fast: { delayMs: 360, maxStaleRounds: 8, scrollRatio: 0.65, mediaWaitMs: 220 },
  };

  const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // Re-encode images larger than 5 MB instead of dropping them
  const MAX_IMAGE_DIM = 1600; // Max width/height when downscaling oversized images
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
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      requestAnimationFrame(finish);
      setTimeout(finish, 50);
    });
    if (typeof scheduler !== 'undefined' && typeof scheduler.yield === 'function') {
      await scheduler.yield();
    }
  }

  function safeSendMessage(payload) {
    try {
      const result = chrome.runtime.sendMessage(payload);
      if (result && typeof result.catch === 'function') {
        return result.catch(() => {});
      }
      return Promise.resolve(result);
    } catch {
      return Promise.resolve();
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
    // Format: [DD/MM/YYYY, HH:MM] Sender: (trailing space) or optional text
    const match =
      raw.match(/^\s*\[([^\]]+)\]\s*(.*?):\s*$/) ||
      raw.match(/^\s*\[([^\]]+)\]\s*([^:]+?):\s*(.*)$/);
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

  function isScrollableY(el) {
    if (!el || el.clientHeight <= 120) return false;
    const oy = getComputedStyle(el).overflowY;
    return oy === 'auto' || oy === 'scroll' || oy === 'overlay';
  }

  function isInsideHeaderOrFooter(el, mainPane) {
    let cur = el;
    while (cur && cur !== mainPane) {
      if (cur.tagName === 'HEADER' || cur.tagName === 'FOOTER') return true;
      cur = cur.parentElement;
    }
    return false;
  }

  function findScrollContainer(mainPane) {
    if (!mainPane) return null;

    // 1. Most reliable: climb from an actual message element inside #main (excluding header/footer)
    const msgCandidates = mainPane.querySelectorAll(
      '.message-in, .message-out, [data-pre-plain-text], [data-id^="true_"], [data-id^="false_"], [role="row"] [data-id], [role="row"] .selectable-text'
    );
    for (const sampleMsg of msgCandidates) {
      if (isInsideHeaderOrFooter(sampleMsg, mainPane)) continue;
      let cur = sampleMsg.parentElement;
      let firstScrollable = null;
      while (cur && cur !== mainPane) {
        if (isScrollableY(cur)) {
          if (!firstScrollable) firstScrollable = cur;
          if (cur.scrollHeight > cur.clientHeight + 20) {
            return cur;
          }
        }
        cur = cur.parentElement;
      }
      if (firstScrollable) return firstScrollable;
      break;
    }

    // 2. Semantic containers (check the element itself and its ancestors)
    const preferred = [
      mainPane.querySelector('[data-scrolltracepolicy*="conversation.messages"]'),
      mainPane.querySelector('[data-testid="conversation-panel-messages"]'),
      mainPane.querySelector('[role="application"]'),
      mainPane.querySelector('[role="grid"]'),
    ].filter(Boolean);

    for (const candidate of preferred) {
      let cur = candidate;
      for (let depth = 0; depth < 5 && cur && cur !== mainPane; depth++) {
        if (isScrollableY(cur)) {
          return cur;
        }
        cur = cur.parentElement;
      }
    }

    // 3. Broadest fallback: largest scrollable div inside #main (outside header/footer),
    //    preferring one that overflows or contains message-like rows
    const divs = mainPane.querySelectorAll('div');
    let bestOverflow = null;
    let bestOverflowArea = 0;
    let bestAny = null;
    let bestAnyArea = 0;
    for (const div of divs) {
      if (div.clientHeight < 150 || div.clientWidth < 200) continue;
      if (isInsideHeaderOrFooter(div, mainPane)) continue;
      if (!isScrollableY(div)) continue;
      const area = div.clientHeight * div.clientWidth;
      if (div.scrollHeight > div.clientHeight + 20) {
        if (area > bestOverflowArea) {
          bestOverflowArea = area;
          bestOverflow = div;
        }
      } else if (area > bestAnyArea) {
        bestAnyArea = area;
        bestAny = div;
      }
    }
    return bestOverflow || bestAny;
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

  // ---------- MAIN-World Media Hook Bridge ----------

  let hookSeq = 0;

  function sendHookRequest(action, payload = {}, timeoutMs = 2500) {
    if (typeof window.dispatchEvent !== 'function' || typeof CustomEvent !== 'function') {
      return Promise.resolve({ ok: false });
    }
    const requestId = `cv_req_${++hookSeq}_${Date.now()}`;
    return new Promise((resolve) => {
      let settled = false;
      const done = (res) => {
        if (settled) return;
        settled = true;
        window.removeEventListener('chatvault:res', onRes);
        clearTimeout(timer);
        resolve(res);
      };
      const onRes = (ev) => {
        if (ev?.detail?.requestId === requestId) {
          done(ev.detail);
        }
      };
      const timer = setTimeout(() => done({ ok: false, timedOut: true }), timeoutMs);
      window.addEventListener('chatvault:res', onRes);
      window.dispatchEvent(
        new CustomEvent('chatvault:req', {
          detail: { requestId, action, ...payload },
        })
      );
    });
  }

  async function setMediaHookActive(active) {
    await sendHookRequest('SET_ACTIVE', { active }, 1000);
  }

  async function readBlobFromHook(url, filename = '') {
    if (!url || !url.startsWith('blob:')) return null;
    const res = await sendHookRequest('READ_BLOB', { url, filename }, 4000);
    return res?.ok && res.dataUrl ? res : null;
  }

  function findOpenMediaViewer() {
    const explicit = document.querySelector('[data-testid="media-viewer"]');
    if (explicit) return explicit;
    const closeIcon = document.querySelector('[data-icon="x-viewer"], [data-icon="x-alt"]');
    if (closeIcon) {
      // Climb to the overlay container (direct child of #app or body)
      let cur = closeIcon;
      while (cur.parentElement && cur.parentElement !== document.body && cur.parentElement.id !== 'app') {
        cur = cur.parentElement;
      }
      return cur;
    }
    return null;
  }

  function closeMediaViewerIfOpen() {
    const closeBtn = document.querySelector(
      '[data-testid="media-viewer"] [data-icon="x-viewer"], [data-testid="media-viewer"] [data-icon="x"], [data-icon="x-viewer"], [data-icon="x-alt"], [data-testid="btn-closer-drawer"]'
    );
    if (closeBtn) {
      (closeBtn.closest('button, [role="button"]') || closeBtn).click();
      return true;
    }
    const viewer = findOpenMediaViewer();
    if (viewer) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
      return true;
    }
    return false;
  }

  function findViewerDownloadButton(viewerRoot) {
    const root = viewerRoot || document;
    const mainPane = getMainPane();
    const selectors = [
      '[data-icon="download"]',
      '[data-icon="media-download"]',
      '[data-icon="media-download-doc"]',
      '[data-icon*="download"]',
      'button[aria-label*="Download" i]',
      'button[aria-label*="Descargar" i]',
      '[role="button"][aria-label*="Download" i]',
      '[role="button"][aria-label*="Descargar" i]',
      '[title*="Download" i]',
      '[title*="Descargar" i]',
    ];
    for (const sel of selectors) {
      const nodes = root.querySelectorAll(sel);
      for (const node of nodes) {
        if (mainPane && mainPane.contains(node)) continue;
        return node.closest('button, [role="button"]') || node;
      }
    }
    return null;
  }

  function pauseAllAudioAndVideo(rowEl) {
    try {
      const pauseIcon = rowEl?.querySelector('[data-icon="audio-pause"], [data-testid="audio-pause"]');
      if (pauseIcon) {
        (pauseIcon.closest('button, [role="button"]') || pauseIcon).click();
      }
      for (const el of document.querySelectorAll('audio, video')) {
        try {
          if (!el.paused) el.pause();
        } catch {
          // Ignore
        }
      }
    } catch {
      // Ignore
    }
  }

  async function triggerAndCaptureAttachment(clickTarget, rowEl, opts) {
    if (!clickTarget || typeof window.dispatchEvent !== 'function' || typeof CustomEvent !== 'function') {
      return null;
    }
    const captureId = `cv_cap_${++hookSeq}_${Date.now()}`;
    const timeoutMs = opts.timeoutMs || 5500;

    let settled = false;
    let resolveCapture;
    const capturePromise = new Promise((resolve) => {
      resolveCapture = (val) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };
    });

    const onCapture = (ev) => {
      if (ev?.detail?.captureId === captureId) {
        window.removeEventListener('chatvault:capture', onCapture);
        clearTimeout(fallbackTimer);
        resolveCapture(ev.detail);
      }
    };

    const fallbackTimer = setTimeout(() => {
      window.removeEventListener('chatvault:capture', onCapture);
      resolveCapture({ ok: false, timedOut: true });
    }, timeoutMs + 800);

    window.addEventListener('chatvault:capture', onCapture);

    const armed = await sendHookRequest(
      'ARM_CAPTURE',
      {
        captureId,
        expectedKind: opts.expectedKind,
        suppressDownload: Boolean(opts.suppressDownload),
        muteAutoPlay: Boolean(opts.muteAutoPlay),
        timeoutMs,
      },
      1200
    );

    if (!armed?.ok) {
      window.removeEventListener('chatvault:capture', onCapture);
      clearTimeout(fallbackTimer);
      return null;
    }

    try {
      clickTarget.click();
    } catch {
      await sendHookRequest('DISARM_CAPTURE', {}, 500);
      window.removeEventListener('chatvault:capture', onCapture);
      clearTimeout(fallbackTimer);
      return null;
    }

    // Modern WhatsApp Web opens a full-screen PDF/Media Preview Viewer on card click.
    // Watch briefly for a viewer overlay: either grab its embedded blob iframe or click its Download button.
    let viewerFallbackResult = null;
    if (opts.expectedKind === 'document' || opts.expectedKind === 'video') {
      let clickedViewerDl = false;
      for (let poll = 0; poll < 10 && !settled && !state.stopMode; poll++) {
        await sleep(220);
        if (settled) break;
        const viewer = findOpenMediaViewer();
        if (!viewer) continue;

        if (opts.expectedKind === 'document') {
          const embed = viewer.querySelector('iframe[src^="blob:"], embed[src^="blob:"], object[data^="blob:"]');
          const embedUrl = embed?.getAttribute('src') || embed?.getAttribute('data') || '';
          if (embedUrl.startsWith('blob:')) {
            const blobRes = await readBlobFromHook(embedUrl, opts.fallbackFilename || 'document.pdf');
            if (blobRes?.dataUrl) {
              viewerFallbackResult = blobRes;
              await sendHookRequest('DISARM_CAPTURE', {}, 500);
              resolveCapture(blobRes);
              break;
            }
          }
        }

        if (!clickedViewerDl) {
          const dlBtn = findViewerDownloadButton(viewer);
          if (dlBtn) {
            clickedViewerDl = true;
            dlBtn.click();
          }
        }
      }
    }

    const result = viewerFallbackResult || (await capturePromise);

    if (opts.expectedKind === 'audio') {
      pauseAllAudioAndVideo(rowEl);
    } else if (opts.expectedKind === 'video' || opts.expectedKind === 'document') {
      pauseAllAudioAndVideo(rowEl);
      await sleep(120);
      closeMediaViewerIfOpen();
    }

    return result?.ok && result.dataUrl ? result : null;
  }

  const DOC_EXT_RE = /\.(pdf|docx?|xlsx?|pptx?|csv|txt|zip|rar|7z|odt|ods|odp|rtf|epub|xml|json)$/i;

  function extractDocumentFilename(rowEl) {
    const titleSpans = rowEl.querySelectorAll('span[title], div[title]');
    for (const s of titleSpans) {
      if (s.closest('[data-testid="quoted-message"], [data-testid="msg-meta"]')) continue;
      const t = (s.getAttribute('title') || '').trim();
      if (t && DOC_EXT_RE.test(t)) return t;
    }
    const dirEls = rowEl.querySelectorAll('span[dir="auto"], span[dir="ltr"], div[dir="auto"], span');
    for (const el of dirEls) {
      if (el.closest('[data-testid="quoted-message"], [data-testid="msg-meta"], [data-testid="author"]')) continue;
      if (el.children && el.children.length > 0) continue;
      const t = (el.textContent || '').trim();
      if (t && t.length <= 180 && DOC_EXT_RE.test(t)) return t;
    }
    const ariaEls = rowEl.querySelectorAll('[aria-label]');
    for (const el of ariaEls) {
      if (el.closest('[data-testid="quoted-message"], [data-testid="msg-meta"]')) continue;
      const m = (el.getAttribute('aria-label') || '').match(/"([^"]+\.[a-z0-9]{2,5})"/i);
      if (m && DOC_EXT_RE.test(m[1])) return m[1].trim();
    }
    return (
      rowEl.querySelector('span[title]')?.getAttribute('title')?.trim() ||
      'document'
    );
  }

  function hasDocumentCardSignature(rowEl) {
    if (
      rowEl.querySelector(
        '[data-testid="document-thumb"], [data-testid="document-thumbnail"], [data-testid="audio-file"], [data-icon^="document"], [data-icon^="doc-"], [data-icon="media-download-doc"], [data-icon="audio-download"]'
      )
    ) {
      return true;
    }

    // Check for explicit document filename in title/text (e.g., "Contrato.pdf", "Reporte.docx")
    const titleEls = rowEl.querySelectorAll('span[title], div[title]');
    for (const el of titleEls) {
      if (el.closest('[data-testid="quoted-message"], [data-testid="msg-meta"]')) continue;
      if (DOC_EXT_RE.test((el.getAttribute('title') || '').trim())) return true;
    }

    // Check aria-label mentioning Download/Descargar of a document or PDF
    if (
      hasAriaMatch(
        rowEl,
        /(download|descargar).*\.(pdf|docx?|xlsx?|pptx?|csv|txt|zip|rar)|\b(pdf|document|documento)\b/i
      )
    ) {
      return true;
    }

    // Check WhatsApp document metadata pattern (e.g. "PDF · 12 páginas · 1.2 MB" or "DOCX · 45 kB")
    const spans = rowEl.querySelectorAll('span');
    let hasDocTypeWord = false;
    let hasSizeOrPages = false;
    for (const s of spans) {
      if (s.closest('[data-testid="quoted-message"], [data-testid="msg-meta"], [data-testid="author"]')) continue;
      const t = (s.textContent || '').trim();
      if (!t || t.length > 180) continue;
      if (DOC_EXT_RE.test(t) && !/\shttps?:\/\//i.test(t) && !/^https?:\/\//i.test(t)) {
        // Standalone filename span inside a document card (not a sentence)
        if (!/[!?]\s/.test(t)) return true;
      }
      if (/\b(PDF|DOCX?|XLSX?|PPTX?|CSV|ZIP|RAR|TXT|ODT|ODS)\b/i.test(t)) hasDocTypeWord = true;
      if (/\b\d+([.,]\d+)?\s*(B|KB|kB|MB|GB)\b|\b(page|pages|p[aá]gina|p[aá]ginas|hoja|hojas|sheet|sheets)\b/i.test(t)) {
        hasSizeOrPages = true;
      }
    }
    if (hasDocTypeWord && hasSizeOrPages) return true;

    return false;
  }

  function findClickableTrigger(rowEl, selectors) {
    for (const sel of selectors) {
      const nodes = rowEl.querySelectorAll(sel);
      for (const node of nodes) {
        if (node.closest('[data-testid="quoted-message"], [data-testid="msg-meta"]')) continue;
        // Skip message context menu / reaction / forward chrome buttons
        const aria = (node.getAttribute('aria-label') || node.closest('[aria-label]')?.getAttribute('aria-label') || '').toLowerCase();
        if (/context menu|men[uú] contextual|react|reaccionar|forward|reenviar/i.test(aria)) continue;
        // Never click an external hyperlink inside a message caption/preview
        const anchor = node.closest('a[href]');
        if (anchor && /^https?:/i.test(anchor.getAttribute('href') || '')) continue;
        return node.closest('button, [role="button"]') || node;
      }
    }
    return null;
  }

  function findDocumentTrigger(rowEl) {
    const primary = findClickableTrigger(rowEl, [
      '[data-icon="audio-download"]',
      '[data-icon="media-download-doc"]',
      '[data-icon="download"]',
      '[data-icon*="download"]',
      '[aria-label*="Download" i]',
      '[aria-label*="Descargar" i]',
      '[data-testid="document-thumb"]',
      '[data-testid="document-thumbnail"]',
      '[data-icon^="document"]',
      '[data-icon^="doc-"]',
    ]);
    if (primary) return primary;

    // Fallback for sent PDFs/docs where clicking the document card button itself triggers download
    const buttons = rowEl.querySelectorAll('button, [role="button"]');
    for (const btn of buttons) {
      if (btn.closest('[data-testid="quoted-message"], [data-testid="msg-meta"], [data-testid="author"]')) continue;
      if (btn.querySelector('[data-icon="down-context"], [data-icon="reactions"], [data-icon="forward-chat"]')) continue;
      const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
      if (/context menu|men[uú]|react|reaccionar|forward|reenviar|emoji/i.test(aria)) continue;
      const anchor = btn.closest('a[href]');
      if (anchor && /^https?:/i.test(anchor.getAttribute('href') || '')) continue;
      const txt = (btn.textContent || '').trim();
      if (DOC_EXT_RE.test(txt) || /\b(PDF|DOCX?|XLSX?|PPTX?|KB|kB|MB)\b/i.test(txt)) {
        return btn;
      }
    }
    return null;
  }

  async function captureFullAttachment(rowEl, msgType, mediaItems, mediaCache, attemptedSet, rowKey, options) {
    if (!options.downloadFiles || state.stopMode) return;

    // 1. Audio / Voice Notes
    if (msgType === 'audio') {
      const alreadyHasAudio = mediaItems.some((m) => m.kind === 'audio');
      if (alreadyHasAudio) return;

      const audioEl = rowEl.querySelector('audio');
      const existingSrc =
        audioEl?.currentSrc ||
        audioEl?.src ||
        audioEl?.querySelector('source')?.src ||
        '';

      if (existingSrc && existingSrc.startsWith('blob:')) {
        const cached = mediaCache.get(existingSrc);
        if (cached) {
          mediaItems.push(cached);
          return;
        }
        const res = await readBlobFromHook(existingSrc, 'audio.ogg');
        if (res?.dataUrl) {
          const item = {
            kind: 'audio',
            mime: res.mime || 'audio/ogg',
            dataUrl: res.dataUrl,
            filename: res.filename || 'voice_note.ogg',
            size: res.size || 0,
            alt: 'Audio',
          };
          mediaCache.set(existingSrc, item);
          mediaItems.push(item);
          return;
        }
      }

      if (attemptedSet.has(`audio::${rowKey}`)) return;
      attemptedSet.add(`audio::${rowKey}`);

      const trigger = findClickableTrigger(rowEl, [
        '[data-icon="media-download"]',
        '[data-testid="audio-play"]',
        '[data-icon="audio-play"]',
        'button[aria-label*="voice" i]',
        'button[aria-label*="voz" i]',
        'button[aria-label*="audio" i]',
      ]);
      if (!trigger) return;

      const captured = await triggerAndCaptureAttachment(trigger, rowEl, {
        expectedKind: 'audio',
        muteAutoPlay: true,
        suppressDownload: false,
        timeoutMs: 5000,
      });
      if (captured?.dataUrl) {
        const item = {
          kind: 'audio',
          mime: captured.mime || 'audio/ogg',
          dataUrl: captured.dataUrl,
          filename: captured.filename || 'voice_note.ogg',
          size: captured.size || 0,
          alt: 'Audio',
        };
        if (captured.url) mediaCache.set(captured.url, item);
        mediaItems.push(item);
      }
      return;
    }

    // 2. Videos / GIFs
    if (msgType === 'video') {
      const alreadyHasVideo = mediaItems.some((m) => m.kind === 'video');
      if (alreadyHasVideo) return;

      const videoEl = rowEl.querySelector('video');
      const existingSrc =
        videoEl?.currentSrc ||
        videoEl?.src ||
        videoEl?.querySelector('source')?.src ||
        '';

      if (existingSrc && existingSrc.startsWith('blob:')) {
        const cached = mediaCache.get(existingSrc);
        if (cached) {
          mediaItems.push(cached);
          return;
        }
        const res = await readBlobFromHook(existingSrc, 'video.mp4');
        if (res?.dataUrl) {
          const item = {
            kind: 'video',
            mime: res.mime || 'video/mp4',
            dataUrl: res.dataUrl,
            filename: res.filename || 'video.mp4',
            size: res.size || 0,
            alt: 'Video',
          };
          mediaCache.set(existingSrc, item);
          mediaItems.push(item);
          return;
        }
      }

      if (attemptedSet.has(`video::${rowKey}`)) return;
      attemptedSet.add(`video::${rowKey}`);

      // Prefer inline download button before play button (play may open fullscreen viewer)
      const trigger = findClickableTrigger(rowEl, [
        '[data-icon="media-download"]',
        '[data-testid="media-play"]',
        '[data-icon="media-play"]',
        'button[aria-label*="video" i]',
      ]);
      if (!trigger) return;

      const captured = await triggerAndCaptureAttachment(trigger, rowEl, {
        expectedKind: 'video',
        muteAutoPlay: true,
        suppressDownload: false,
        timeoutMs: 6500,
      });
      if (captured?.dataUrl) {
        const item = {
          kind: 'video',
          mime: captured.mime || 'video/mp4',
          dataUrl: captured.dataUrl,
          filename: captured.filename || 'video.mp4',
          size: captured.size || 0,
          alt: 'Video',
        };
        if (captured.url) mediaCache.set(captured.url, item);
        mediaItems.push(item);
      }
      return;
    }

    // 3. Documents (PDF, Word, Excel, PowerPoint, ZIP, TXT, etc.)
    if (msgType === 'document') {
      const alreadyHasDoc = mediaItems.some((m) => m.kind === 'document');
      if (alreadyHasDoc) return;
      if (attemptedSet.has(`doc::${rowKey}`)) return;
      attemptedSet.add(`doc::${rowKey}`);

      const docName = extractDocumentFilename(rowEl);
      const trigger = findDocumentTrigger(rowEl);
      if (!trigger) {
        console.warn('[ChatVault] Document detected but no clickable trigger found:', docName);
        return;
      }

      const captured = await triggerAndCaptureAttachment(trigger, rowEl, {
        expectedKind: 'document',
        suppressDownload: true,
        muteAutoPlay: false,
        timeoutMs: 8000,
        fallbackFilename: docName,
      });
      console.info('[ChatVault] Document capture result:', {
        docName,
        triggerTag: trigger.tagName,
        triggerAria: trigger.getAttribute('aria-label') || '',
        captured: Boolean(captured?.dataUrl),
        mime: captured?.mime || null,
        size: captured?.size || 0,
      });
      if (captured?.dataUrl) {
        const item = {
          kind: 'document',
          mime: captured.mime || 'application/octet-stream',
          dataUrl: captured.dataUrl,
          filename: captured.filename || docName || 'document',
          size: captured.size || 0,
          alt: captured.filename || docName || 'Document',
        };
        if (captured.url) mediaCache.set(captured.url, item);
        mediaItems.push(item);
      }
      return;
    }

    // 4. Undownloaded images showing a download button
    if (msgType === 'image' && mediaItems.length === 0) {
      if (attemptedSet.has(`img::${rowKey}`)) return;
      const trigger = findClickableTrigger(rowEl, ['[data-icon="media-download"]']);
      if (!trigger) return;
      attemptedSet.add(`img::${rowKey}`);

      const captured = await triggerAndCaptureAttachment(trigger, rowEl, {
        expectedKind: 'image',
        suppressDownload: false,
        muteAutoPlay: false,
        timeoutMs: 5000,
      });
      if (captured?.dataUrl) {
        const item = buildMediaItem(captured.dataUrl, { alt: 'Image' });
        if (captured.url) mediaCache.set(captured.url, item);
        mediaItems.push(item);
      }
    }
  }

  // ---------- Media Capture ----------

  function drawSourceToDataUrl(source, width, height, preferPng = false) {
    try {
      if (!width || !height) return null;
      const scale = Math.min(1, MAX_IMAGE_DIM / Math.max(width, height));
      const targetW = Math.max(1, Math.round(width * scale));
      const targetH = Math.max(1, Math.round(height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(source, 0, 0, targetW, targetH);
      if (preferPng) {
        return canvas.toDataURL('image/png');
      }
      return canvas.toDataURL('image/jpeg', 0.84);
    } catch {
      return null;
    }
  }

  async function compressImageBlobToDataUrl(blob) {
    try {
      if (typeof createImageBitmap === 'function') {
        const bitmap = await createImageBitmap(blob);
        try {
          const isTransparent = blob.type === 'image/png' || blob.type === 'image/webp';
          const preferPng = isTransparent && bitmap.width <= 512 && bitmap.height <= 512;
          return drawSourceToDataUrl(bitmap, bitmap.width, bitmap.height, preferPng);
        } finally {
          bitmap.close?.();
        }
      }
      const objUrl = URL.createObjectURL(blob);
      try {
        const img = new Image();
        await new Promise((resolve, reject) => {
          img.onload = resolve;
          img.onerror = reject;
          img.src = objUrl;
        });
        return drawSourceToDataUrl(img, img.naturalWidth, img.naturalHeight, false);
      } finally {
        URL.revokeObjectURL(objUrl);
      }
    } catch {
      return null;
    }
  }

  async function sniffImageMime(blob) {
    try {
      const buf = await blob.slice(0, 16).arrayBuffer();
      const b = new Uint8Array(buf);
      if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
      if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
      if (b.length >= 4 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif';
      if (
        b.length >= 12 &&
        b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
        b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50
      ) {
        return 'image/webp';
      }
      if (b.length >= 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
        const brand = String.fromCharCode(b[8], b[9], b[10], b[11]);
        if (brand === 'avif' || brand === 'avis') return 'image/avif';
      }
      return null;
    } catch {
      return null;
    }
  }

  async function blobUrlToDataUrl(url) {
    try {
      const response = await fetch(url);
      if (!response.ok) return null;
      const blob = await response.blob();
      const mime =
        blob.type && blob.type.startsWith('image/') ? blob.type : await sniffImageMime(blob);
      if (!mime) return null;

      const typedBlob = blob.type === mime ? blob : new Blob([blob], { type: mime });
      if (typedBlob.size > MAX_IMAGE_BYTES) {
        return await compressImageBlobToDataUrl(typedBlob);
      }
      return await new Promise((resolve) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(typeof reader.result === 'string' ? reader.result : null);
        reader.onerror = () => resolve(null);
        reader.readAsDataURL(typedBlob);
      });
    } catch {
      return null;
    }
  }

  function imgElementToDataUrl(img) {
    if (!img.complete || img.naturalWidth === 0 || img.naturalHeight === 0) return null;
    const isSmallOrSticker =
      Boolean(img.closest('[data-testid="sticker"]')) ||
      (img.naturalWidth <= 512 && img.naturalHeight <= 512);
    return drawSourceToDataUrl(img, img.naturalWidth, img.naturalHeight, isSmallOrSticker);
  }

  function isSkippedMediaElement(el) {
    return Boolean(
      el.classList?.contains('emoji') ||
        el.hasAttribute?.('data-plain-text') ||
        el.closest?.('[data-testid="msg-meta"]') ||
        el.closest?.('[data-testid="quoted-message"]') ||
        el.closest?.('[data-testid="avatar"]') ||
        el.closest?.('[data-testid="default-user"]')
    );
  }

  function isSkippedMediaUrl(url) {
    if (!url) return true;
    if (url.includes('pps.whatsapp.net')) return true;
    if (url.includes('/img/emoji') || url.includes('emoji-apple')) return true;
    return false;
  }

  function buildMediaItem(dataUrl, { isStickerHint = false, alt = '' } = {}) {
    const mimeMatch = dataUrl.match(/^data:([^;]+);base64,/);
    const mime = mimeMatch ? mimeMatch[1] : 'image/jpeg';
    const isSticker = Boolean(
      isStickerHint ||
        mime === 'image/webp' ||
        (alt && alt.toLowerCase().includes('sticker'))
    );
    return {
      kind: isSticker ? 'sticker' : 'image',
      mime,
      dataUrl,
      alt,
    };
  }

  async function resolveMediaUrl(url, mediaCache, { imgEl = null, isStickerHint = false, alt = '' } = {}) {
    if (isSkippedMediaUrl(url)) return null;

    if (mediaCache.has(url)) {
      return mediaCache.get(url);
    }

    let dataUrl = null;
    if (url.startsWith('data:image/')) {
      if (url.length > MAX_IMAGE_BYTES * 1.4 && imgEl) {
        dataUrl = imgElementToDataUrl(imgEl) || url;
      } else {
        dataUrl = url;
      }
    } else if (url.startsWith('blob:')) {
      dataUrl = await blobUrlToDataUrl(url);
      if (!dataUrl) {
        const fromHook = await readBlobFromHook(url, alt);
        if (fromHook?.dataUrl && fromHook.dataUrl.startsWith('data:image/')) {
          dataUrl = fromHook.dataUrl;
        }
      }
      if (!dataUrl && imgEl) dataUrl = imgElementToDataUrl(imgEl);
    } else if (url.startsWith('https://') || url.startsWith('http://')) {
      if (imgEl) dataUrl = imgElementToDataUrl(imgEl);
      if (!dataUrl) dataUrl = await blobUrlToDataUrl(url);
    }

    if (!dataUrl) return null;
    const item = buildMediaItem(dataUrl, { isStickerHint, alt });
    mediaCache.set(url, item);
    return item;
  }

  async function captureBubbleMedia(rowEl, mediaCache) {
    const mediaList = [];
    const seenUrls = new Set();

    // 1. Standard <img> elements (photos, stickers, link thumbnails)
    const imgs = rowEl.querySelectorAll('img');
    for (const img of imgs) {
      if (isSkippedMediaElement(img)) continue;

      const rect = typeof img.getBoundingClientRect === 'function' ? img.getBoundingClientRect() : { width: 0, height: 0 };
      const dimW = Math.max(img.naturalWidth || 0, rect.width || 0);
      const dimH = Math.max(img.naturalHeight || 0, rect.height || 0);
      if (dimW < 36 && dimH < 36) continue;

      const src = img.currentSrc || img.src || '';
      if (!src || seenUrls.has(src)) continue;

      const item = await resolveMediaUrl(src, mediaCache, {
        imgEl: img,
        isStickerHint: Boolean(img.closest('[data-testid="sticker"]')),
        alt: img.alt || '',
      });
      if (item) {
        seenUrls.add(src);
        mediaList.push(item);
      }
    }

    // 2. CSS background / background-image thumbnails (video previews, albums, stickers, cards)
    const bgNodes = rowEl.querySelectorAll('[style*="url("]');
    for (const node of bgNodes) {
      if (isSkippedMediaElement(node)) continue;

      const rect = typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : { width: 0, height: 0 };
      if ((rect.width > 0 || rect.height > 0) && rect.width < 36 && rect.height < 36) continue;

      const rawStyle = node.getAttribute('style') || '';
      const bgMatch = rawStyle.match(/url\(["']?([^"')]+)["']?\)/i);
      const url = bgMatch ? bgMatch[1].trim() : '';
      if (!url || seenUrls.has(url)) continue;

      const item = await resolveMediaUrl(url, mediaCache, {
        isStickerHint: Boolean(node.closest('[data-testid="sticker"]')),
        alt: node.getAttribute('aria-label') || '',
      });
      if (item) {
        seenUrls.add(url);
        mediaList.push(item);
      }
    }

    // 3. Video posters or loaded video frames (for visual preview in HTML/PDF/ZIP)
    const videos = rowEl.querySelectorAll('video');
    for (const video of videos) {
      if (isSkippedMediaElement(video)) continue;
      const poster = video.poster || video.getAttribute('poster') || '';
      if (poster && !seenUrls.has(poster)) {
        const item = await resolveMediaUrl(poster, mediaCache, { alt: 'Video' });
        if (item) {
          seenUrls.add(poster);
          mediaList.push(item);
          continue;
        }
      }
      if (mediaList.length === 0 && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
        const frameUrl = drawSourceToDataUrl(video, video.videoWidth, video.videoHeight, false);
        if (frameUrl) {
          mediaList.push(buildMediaItem(frameUrl, { alt: 'Video' }));
        }
      }
    }

    return mediaList;
  }

  async function waitForVisibleMedia(rowEls, maxWaitMs) {
    if (!maxWaitMs || maxWaitMs <= 0 || rowEls.length === 0) return;

    const hasPendingMedia = () => {
      for (const rowEl of rowEls) {
        const imgs = rowEl.querySelectorAll('img');
        for (const img of imgs) {
          if (isSkippedMediaElement(img)) continue;
          const src = img.currentSrc || img.src || '';
          if (isSkippedMediaUrl(src)) continue;
          if (!img.complete || img.naturalWidth === 0) return true;
        }
        if (rowEl.querySelector('[role="progressbar"]')) return true;
      }
      return false;
    };

    const deadline = Date.now() + maxWaitMs;
    while (!state.stopMode && Date.now() < deadline && hasPendingMedia()) {
      await sleep(80);
    }
  }

  function totalMediaDataBytes(mediaList) {
    if (!Array.isArray(mediaList)) return 0;
    let total = 0;
    for (const item of mediaList) {
      total += item?.dataUrl?.length || 0;
    }
    return total;
  }

  // ---------- Message Parsing ----------

  function hasAriaMatch(rowEl, regex) {
    const els = rowEl.querySelectorAll('[aria-label]');
    for (const el of els) {
      if (el.closest('[data-testid="quoted-message"]')) continue;
      const label = el.getAttribute('aria-label') || '';
      if (regex.test(label)) return true;
    }
    return false;
  }

  function detectMessageTypeAndAttachments(rowEl, mediaItems, text) {
    // 1. Voice notes / Audio
    if (
      rowEl.querySelector(
        '[data-testid="audio-play"], [data-testid="ptt-status"], [data-icon="audio-play"], [data-icon="audio-pause"], [data-icon^="ptt-"], [data-icon="mic"], audio'
      ) ||
      hasAriaMatch(rowEl, /voice message|mensaje de voz|play audio|reproducir audio/i)
    ) {
      let dur = rowEl.querySelector('[data-testid="audio-duration"]')?.textContent?.trim() || '';
      if (!dur) {
        const spans = rowEl.querySelectorAll('span');
        for (const s of spans) {
          if (s.closest('[data-testid="msg-meta"], [data-testid="quoted-message"]')) continue;
          const t = (s.textContent || '').trim();
          if (/^\d{1,2}:\d{2}$/.test(t)) {
            dur = t;
            break;
          }
        }
      }
      return {
        type: 'audio',
        attachmentLabel: dur ? `[Audio ${dur}]` : '[Audio]',
      };
    }

    // 2. Video / GIF
    if (
      rowEl.querySelector(
        '[data-testid="media-play"], [data-testid="video-pip"], [data-icon="media-play"], [data-icon="video-pip"], [data-icon="msg-video"], [data-icon="gif"], video'
      ) ||
      hasAriaMatch(rowEl, /play video|reproducir video|\bgif\b/i)
    ) {
      return { type: 'video', attachmentLabel: text ? '' : '[Video]' };
    }

    // 3. Documents (check before Images because WhatsApp renders page-1 preview thumbnails on PDFs)
    if (hasDocumentCardSignature(rowEl)) {
      const docName = extractDocumentFilename(rowEl);
      return { type: 'document', attachmentLabel: `[Document: ${docName}]` };
    }

    // 4. Stickers
    if (
      mediaItems.some((m) => m.kind === 'sticker') ||
      rowEl.querySelector('[data-testid="sticker"], [data-icon="sticker"]') ||
      hasAriaMatch(rowEl, /\bsticker\b/i)
    ) {
      return { type: 'sticker', attachmentLabel: mediaItems.length > 0 ? '' : '[Sticker]' };
    }

    // 5. Location
    if (
      rowEl.querySelector(
        '[data-icon="location"], [data-testid="location-thumb"], a[href*="maps.google.com"], a[href*="google.com/maps"]'
      )
    ) {
      return { type: 'location', attachmentLabel: text ? '' : '[Location]' };
    }

    // 6. Polls
    if (
      rowEl.querySelector('[data-testid="poll-container"], [data-icon="poll"]') ||
      hasAriaMatch(rowEl, /\bpoll\b|\bencuesta\b/i)
    ) {
      return { type: 'poll', attachmentLabel: text ? '' : '[Poll]' };
    }

    // 7. View-once media
    if (rowEl.querySelector('[data-icon="view-once"], [data-icon="view-once-viewed"]')) {
      return { type: 'view-once', attachmentLabel: text ? '' : '[View-once media]' };
    }

    // 8. Deleted / Recalled messages
    if (rowEl.querySelector('[data-icon="recalled"]')) {
      return { type: 'deleted', attachmentLabel: text ? '' : '[Deleted message]' };
    }

    // 9. Contact / vCard
    if (rowEl.querySelector('[data-testid="vcard-container"]')) {
      return { type: 'contact', attachmentLabel: text ? '' : '[Contact]' };
    }

    // 10. Images (loaded or pending download)
    if (
      mediaItems.length > 0 ||
      rowEl.querySelector(
        '[data-testid="image-thumb"], [data-icon="media-download"], [data-icon="media-cancel"], [data-icon="msg-image"]'
      ) ||
      hasAriaMatch(rowEl, /open picture|abrir foto|abrir imagen|download|descargar/i)
    ) {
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

  function extractMessageText(rowEl) {
    const isIgnored = (el) =>
      Boolean(
        el.closest('[data-testid="quoted-message"]') ||
          el.closest('[data-testid="msg-meta"]') ||
          el.closest('[data-testid="author"]')
      );

    // 1. Primary WhatsApp Web selector
    let containers = Array.from(
      rowEl.querySelectorAll('.selectable-text.copyable-text, [data-testid="selectable-text"]')
    );

    // 2. Fallback: .selectable-text alone (when .copyable-text only lives on parent wrapper)
    if (containers.length === 0) {
      containers = Array.from(rowEl.querySelectorAll('.selectable-text'));
    }

    // 3. Fallback: text spans inside [data-pre-plain-text] / .copyable-text
    if (containers.length === 0) {
      const preRoot = rowEl.hasAttribute('data-pre-plain-text')
        ? rowEl
        : rowEl.querySelector('[data-pre-plain-text], .copyable-text');
      if (preRoot) {
        const spans = Array.from(preRoot.querySelectorAll('span[dir], div[dir]')).filter(
          (el) => !isIgnored(el) && !el.querySelector('span[dir], div[dir]')
        );
        containers = spans;
      }
    }

    const textParts = [];
    for (const tc of containers) {
      if (isIgnored(tc)) continue;
      // Skip nested container if its parent is already in containers
      if (containers.some((other) => other !== tc && other.contains(tc))) continue;
      const t = extractRichText(tc);
      if (t) textParts.push(t);
    }
    return textParts.join('\n').trim();
  }

  function hasOutgoingIndicator(rowEl) {
    const candidates = rowEl.querySelectorAll(
      '[data-icon*="dblcheck"], [data-icon*="check"], [data-icon="msg-time"], [data-testid="msg-dblcheck"], [data-testid="msg-check"], [aria-label]'
    );
    for (const el of candidates) {
      if (el.closest('[data-testid="quoted-message"]')) continue;
      if (
        el.hasAttribute('data-icon') ||
        el.getAttribute('data-testid') === 'msg-dblcheck' ||
        el.getAttribute('data-testid') === 'msg-check'
      ) {
        return true;
      }
      const label = (el.getAttribute('aria-label') || '').trim();
      if (/^(read|delivered|sent|pending|le[ií]do|entregado|enviado|pendiente)$/i.test(label)) {
        return true;
      }
    }
    return false;
  }

  function detectDirectionByGeometry(rowEl, preEl, scroller) {
    // 1. Check flex alignment on the row or its immediate wrapper
    if (typeof getComputedStyle === 'function') {
      const checkEl = [rowEl, rowEl.parentElement].filter(Boolean);
      for (const el of checkEl) {
        const style = getComputedStyle(el);
        if (style.display && style.display.includes('flex')) {
          const align =
            style.flexDirection && style.flexDirection.startsWith('column')
              ? style.alignItems
              : style.justifyContent;
          if (align === 'flex-end' || align === 'end' || align === 'right') return 'out';
          if (align === 'flex-start' || align === 'start' || align === 'left') return 'in';
        }
      }
    }

    // 2. Compare bubble horizontal center against the chat scroll viewport center
    if (
      scroller &&
      typeof scroller.getBoundingClientRect === 'function' &&
      typeof rowEl.getBoundingClientRect === 'function'
    ) {
      const scrollerRect = scroller.getBoundingClientRect();
      const targetEl =
        preEl ||
        rowEl.querySelector('.copyable-text, .selectable-text') ||
        rowEl.firstElementChild ||
        rowEl;
      if (targetEl && typeof targetEl.getBoundingClientRect === 'function') {
        const bubbleRect = targetEl.getBoundingClientRect();
        if (
          scrollerRect.width > 100 &&
          bubbleRect.width > 0 &&
          bubbleRect.width < scrollerRect.width * 0.92
        ) {
          const scrollerCenter = (scrollerRect.left + scrollerRect.right) / 2;
          const bubbleCenter = (bubbleRect.left + bubbleRect.right) / 2;
          if (bubbleCenter > scrollerCenter + 12) return 'out';
          if (bubbleCenter < scrollerCenter - 12) return 'in';
        }
      }
    }

    return null;
  }

  async function parseRowElement(
    rowEl,
    chatName,
    options,
    mediaCache,
    scroller = null,
    attemptedDownloads = null,
    existingMap = null
  ) {
    const dataId =
      rowEl.getAttribute('data-id') ||
      rowEl.querySelector('[data-id]')?.getAttribute('data-id') ||
      rowEl.closest('[data-id]')?.getAttribute('data-id') ||
      null;

    // Parse data-pre-plain-text early so real messages are never mistaken for system notices
    const preEl = rowEl.hasAttribute('data-pre-plain-text')
      ? rowEl
      : rowEl.querySelector('[data-pre-plain-text]');
    const preAttr = preEl?.getAttribute('data-pre-plain-text') || '';
    const parsedMeta = parsePrePlainText(preAttr);

    const hasOutgoingCheck = hasOutgoingIndicator(rowEl);

    let isOutgoing = Boolean(
      (dataId && dataId.startsWith('true_')) ||
        rowEl.classList.contains('message-out') ||
        Boolean(rowEl.querySelector('.message-out')) ||
        Boolean(rowEl.closest('.message-out')) ||
        hasOutgoingCheck
    );
    let isIncoming = Boolean(
      (dataId && dataId.startsWith('false_')) ||
        rowEl.classList.contains('message-in') ||
        Boolean(rowEl.querySelector('.message-in')) ||
        Boolean(rowEl.closest('.message-in'))
    );

    // Media/attachment rows often lack data-pre-plain-text; recognize them so they are not dropped as system notices
    const hasMediaOrAttachmentNode = Boolean(
      rowEl.querySelector(
        'img:not(.emoji), video, audio, [style*="url("], [data-icon="audio-play"], [data-icon^="ptt-"], [data-icon="media-play"], [data-icon="media-download"], [data-icon="download"], [data-icon^="document"], [data-icon^="doc-"], [data-icon="sticker"], [data-icon="gif"], [data-icon="view-once"], [data-icon="recalled"], [data-testid="image-thumb"], [data-testid="audio-play"], [data-testid="media-play"], [data-testid="document-thumb"], [data-testid="document-thumbnail"], [data-testid="sticker"], [data-testid="msg-meta"]'
      ) ||
        hasDocumentCardSignature(rowEl) ||
        extractFallbackTime(rowEl)
    );

    // If explicit markers didn't match, use WhatsApp Web's rendered left/right bubble alignment
    if (!isOutgoing && !isIncoming && (preEl || hasMediaOrAttachmentNode)) {
      const geoDir = detectDirectionByGeometry(rowEl, preEl, scroller);
      if (geoDir === 'out') {
        isOutgoing = true;
      } else {
        isIncoming = true;
      }
    }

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

    // Extract text body (excluding quoted replies)
    const text = extractMessageText(rowEl);

    // Quoted message
    const quote = extractQuotedMessage(rowEl);

    // Media capture (images/stickers + full videos, audios, voice notes & documents)
    const media = options.includeMedia ? await captureBubbleMedia(rowEl, mediaCache) : [];
    const { type, attachmentLabel } = detectMessageTypeAndAttachments(rowEl, media, text);

    const rowKey =
      dataId ||
      `${isOutgoing ? 'out' : 'in'}_${parsedMeta?.rawTimestamp || extractFallbackTime(rowEl)}_${type}_${text.slice(0, 32)}`;
    const existingMsg = existingMap?.get(dataId || rowKey);
    const alreadyHasFullFile = Boolean(
      existingMsg?.media?.some((m) => m.kind === 'video' || m.kind === 'audio' || m.kind === 'document')
    );

    if (options.downloadFiles && !alreadyHasFullFile && attemptedDownloads) {
      await captureFullAttachment(
        rowEl,
        type,
        media,
        mediaCache,
        attemptedDownloads,
        rowKey,
        options
      );
    }

    let finalText = text || attachmentLabel;
    if (!finalText && media.length === 0) {
      // Last-resort fallback for non-standard cards (polls, link previews, calls, contacts, deleted notices)
      const fallbackSpans = Array.from(rowEl.querySelectorAll('span[dir], div[dir]')).filter(
        (el) =>
          !el.closest('[data-testid="msg-meta"], [data-testid="quoted-message"], [data-testid="author"]') &&
          !el.querySelector('span[dir], div[dir]')
      );
      const fallbackText = fallbackSpans
        .map((el) => extractRichText(el))
        .filter((t) => t && !/^\d{1,2}:\d{2}(\s*(am|pm|a\.?\s*m\.?|p\.?\s*m\.?))?$/i.test(t))
        .join('\n')
        .trim();
      finalText = fallbackText || (preEl ? '[Attachment]' : '');
    }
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

  function collectRowsFromRoot(root, mainPane) {
    if (!root) return [];

    // 1. Primary: message rows with data-id (only accept nodes that look like chat rows)
    const dataIdNodes = root.querySelectorAll('[data-id]');
    if (dataIdNodes.length > 0) {
      const seenEls = new Set();
      const seenIds = new Set();
      const rows = [];
      for (const el of dataIdNodes) {
        if (mainPane && isInsideHeaderOrFooter(el, mainPane)) continue;
        const id = el.getAttribute('data-id');
        if (!id || seenIds.has(id)) continue;

        // If data-id lives inside .message-in / .message-out, promote to the full bubble container
        const bubble = el.closest('.message-in, .message-out');
        const target = bubble && root.contains(bubble) ? bubble : el;

        const looksLikeMessage =
          /^(true|false)_/.test(id) ||
          target.classList.contains('message-in') ||
          target.classList.contains('message-out') ||
          Boolean(
            target.querySelector(
              '.message-in, .message-out, [data-pre-plain-text], .selectable-text, .copyable-text, img, video, audio'
            )
          );
        if (!looksLikeMessage) continue;
        if (seenEls.has(target)) continue;

        seenIds.add(id);
        seenEls.add(target);
        rows.push(target);
      }
      if (rows.length > 0) return rows;
    }

    // 2. Fallback: .message-in / .message-out elements
    const bubbleRows = Array.from(root.querySelectorAll('.message-in, .message-out')).filter(
      (el) => !(mainPane && isInsideHeaderOrFooter(el, mainPane))
    );
    if (bubbleRows.length > 0) return bubbleRows;

    // 3. Fallback: ARIA rows ([role="row"])
    const ariaRows = Array.from(root.querySelectorAll('[role="row"]')).filter(
      (el) => !(mainPane && isInsideHeaderOrFooter(el, mainPane))
    );
    if (ariaRows.length > 0) return ariaRows;

    // 4. Fallback: [data-pre-plain-text] promoted to enclosing row/container
    const preNodes = root.querySelectorAll('[data-pre-plain-text]');
    if (preNodes.length > 0) {
      const seen = new Set();
      const rows = [];
      for (const pre of preNodes) {
        if (mainPane && isInsideHeaderOrFooter(pre, mainPane)) continue;
        const container =
          pre.closest('[role="row"], [data-id], .message-in, .message-out') ||
          pre.parentElement ||
          pre;
        if (seen.has(container)) continue;
        seen.add(container);
        rows.push(container);
      }
      if (rows.length > 0) return rows;
    }

    return [];
  }

  function collectVisibleRowElements(scroller, mainPane) {
    const rows = collectRowsFromRoot(scroller, mainPane);
    if (rows.length > 0) return rows;
    if (mainPane && mainPane !== scroller) {
      return collectRowsFromRoot(mainPane, mainPane);
    }
    return [];
  }

  function sendProgress(payload) {
    safeSendMessage({ type: 'EXTRACTION_PROGRESS', ...payload });
  }

  async function sendResultInChunks(meta, messages) {
    let chunk = [];
    let chunkBytes = 0;
    let chunkIndex = 0;

    for (const msg of messages) {
      const approxSize = JSON.stringify(msg).length;
      if (chunk.length > 0 && chunkBytes + approxSize > CHUNK_TARGET_BYTES) {
        await safeSendMessage({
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
      await safeSendMessage({
        type: 'EXTRACTION_CHUNK',
        sessionId: meta.sessionId,
        chunkIndex,
        messages: chunk,
      });
    }

    await safeSendMessage({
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
      await safeSendMessage({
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
    const attemptedDownloads = new Set();
    let orderedIds = [];
    let staleRounds = 0;
    let pastDateFromRounds = 0;
    let totalMediaCount = 0;
    let oldestEpochMs = null;
    let oldestDateLabel = '';
    let loggedDiagnostics = false;

    // Remember original scroll position so we don't leave the chat jarring if cancelled
    const initialScrollTop = scroller.scrollTop;

    try {
      await setMediaHookActive(true);

      // Start from the bottom of the chat so messages below the initial viewport are not missed
      if (scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 40) {
        const jumpBottomBtn = mainPane.querySelector(
          '[data-testid="scroll-to-bottom"], [aria-label*="Scroll to bottom" i], [aria-label*="Ir al final" i]'
        );
        if (jumpBottomBtn) {
          jumpBottomBtn.click();
          await sleep(preset.delayMs);
        }
        for (let settle = 0; settle < 2; settle++) {
          scroller.scrollTop = scroller.scrollHeight;
          await sleep(Math.min(preset.delayMs, 350));
        }
      }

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

        const rowEls = collectVisibleRowElements(scroller, mainPane);
        if (!loggedDiagnostics) {
          loggedDiagnostics = true;
          console.info('[ChatVault] Extraction started', {
            chatName,
            scrollerScrollHeight: scroller.scrollHeight,
            scrollerClientHeight: scroller.clientHeight,
            initialRowsFound: rowEls.length,
          });
        }

        // Briefly wait for visible lazy-loaded images/stickers to finish decoding before reading
        if (options.includeMedia) {
          await waitForVisibleMedia(rowEls, preset.mediaWaitMs);
        }

        const batchIds = [];
        let newlyAddedInBatch = 0;
        let batchOldestMs = null;

        // Process visible DOM rows in small non-blocking chunks
        const BATCH_STEP = 15;
        for (let i = 0; i < rowEls.length; i += BATCH_STEP) {
          if (state.stopMode) break;
          const slice = rowEls.slice(i, i + BATCH_STEP);

          for (const rowEl of slice) {
            const parsed = await parseRowElement(
              rowEl,
              chatName,
              options,
              mediaCache,
              scroller,
              attemptedDownloads,
              messageMap
            );
            if (!parsed) continue;

            batchIds.push(parsed.id);

            const existing = messageMap.get(parsed.id);
            if (!existing) {
              messageMap.set(parsed.id, parsed);
              newlyAddedInBatch++;
              totalMediaCount += parsed.media.length;
            } else if (parsed.media.length > 0) {
              // Never overwrite an already-captured full video/audio/document with a preview-only pass
              const isRich = (m) => m.kind === 'video' || m.kind === 'audio' || m.kind === 'document';
              const existingHasRich = existing.media.some(isRich);
              const parsedHasRich = parsed.media.some(isRich);
              if (!existingHasRich || parsedHasRich) {
                const prevBytes = totalMediaDataBytes(existing.media);
                const nextBytes = totalMediaDataBytes(parsed.media);
                if (
                  (!existingHasRich && parsedHasRich) ||
                  parsed.media.length > existing.media.length ||
                  nextBytes > prevBytes * 1.25
                ) {
                  totalMediaCount += parsed.media.length - existing.media.length;
                  existing.media = parsed.media;
                  if (existing.type === 'text' && parsed.type !== 'text') {
                    existing.type = parsed.type;
                  }
                }
              }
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

        // Scroll upward with generous overlap so virtualized messages and lazy media are not skipped
        const prevScrollTop = scroller.scrollTop;
        const prevScrollHeight = scroller.scrollHeight;
        const stepPx = Math.max(220, Math.floor(scroller.clientHeight * preset.scrollRatio));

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
        await safeSendMessage({ type: 'EXTRACTION_CANCELLED' });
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
        oldestDate: oldestDateLabel,
        stoppedEarly: state.stopMode === 'keep',
      };

      const typeCounts = {};
      for (const m of finalMessages) {
        typeCounts[m.type] = (typeCounts[m.type] || 0) + 1;
      }
      console.info('[ChatVault] Extraction finished', {
        totalMessages: finalMessages.length,
        mediaCount: finalMediaCount,
        byType: typeCounts,
      });

      await sendResultInChunks(meta, finalMessages);
    } catch (err) {
      await safeSendMessage({
        type: 'EXTRACTION_ERROR',
        error: err?.message || String(err),
      });
    } finally {
      await setMediaHookActive(false);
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
