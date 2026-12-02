/**
 * ChatVault — MAIN-World Media Interceptor
 *
 * Runs at document_start on https://web.whatsapp.com/* in the page's MAIN world.
 * Passively tracks Blob URLs created by WhatsApp Web ONLY while an extraction
 * session is active, and suppresses stray browser downloads only during
 * ChatVault-initiated attachment captures so videos, audios, voice notes, and
 * documents (PDF, Word, Excel, etc.) flow directly into the local export.
 */

(() => {
  if (window.__CHATVAULT_MEDIA_HOOK_LOADED__) return;
  window.__CHATVAULT_MEDIA_HOOK_LOADED__ = true;

  const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024; // 25 MB safety cap per attachment
  const MAX_STORE_ENTRIES = 300;
  const MAX_STORE_BYTES = 160 * 1024 * 1024; // 160 MB rolling cap while active

  const nativeCreateObjectURL = URL.createObjectURL.bind(URL);
  const nativeRevokeObjectURL = URL.revokeObjectURL.bind(URL);
  const nativeAnchorClick = HTMLAnchorElement.prototype.click;
  const nativeMediaPlay = HTMLMediaElement.prototype.play;
  const nativeWindowOpen = typeof window.open === 'function' ? window.open.bind(window) : null;

  const blobStore = new Map(); // blobUrl -> { blob, url, type, size, createdAt }
  const capturedUrls = new Set(); // blob URLs already captured by ChatVault in this session
  let totalStoredBytes = 0;

  const hookState = {
    active: false,
    suppressDownload: false,
    suppressUntil: 0,
    muteAutoPlay: false,
    pendingCapture: null, // { id, expectedKind, startedAt, resolve }
  };

  function isSuppressionActive() {
    return hookState.active && (hookState.suppressDownload || Date.now() < hookState.suppressUntil);
  }

  function clearStore() {
    blobStore.clear();
    capturedUrls.clear();
    totalStoredBytes = 0;
  }

  function evictIfNeeded() {
    while (blobStore.size > MAX_STORE_ENTRIES || totalStoredBytes > MAX_STORE_BYTES) {
      const oldestKey = blobStore.keys().next().value;
      if (!oldestKey) break;
      const entry = blobStore.get(oldestKey);
      if (entry) totalStoredBytes = Math.max(0, totalStoredBytes - (entry.size || 0));
      blobStore.delete(oldestKey);
    }
  }

  function storeBlob(url, blob) {
    if (!hookState.active || !(blob instanceof Blob)) return;
    if (blob.size <= 0 || blob.size > MAX_ATTACHMENT_BYTES) return;

    const prev = blobStore.get(url);
    if (prev) totalStoredBytes = Math.max(0, totalStoredBytes - (prev.size || 0));

    blobStore.set(url, {
      blob,
      url,
      type: blob.type || '',
      size: blob.size,
      createdAt: Date.now(),
    });
    totalStoredBytes += blob.size;
    evictIfNeeded();
  }

  async function sniffMime(blob, filename = '') {
    if (blob.type && blob.type !== 'application/octet-stream' && blob.type !== 'binary/octet-stream') {
      return blob.type;
    }

    try {
      const buf = await blob.slice(0, 32).arrayBuffer();
      const b = new Uint8Array(buf);
      // Images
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
      // PDF (%PDF)
      if (b.length >= 4 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) {
        return 'application/pdf';
      }
      // Audio: Ogg/Opus (OggS), MP3 (ID3 or frame sync), WAV (RIFF..WAVE), FLAC
      if (b.length >= 4 && b[0] === 0x4f && b[1] === 0x67 && b[2] === 0x67 && b[3] === 0x53) {
        return 'audio/ogg';
      }
      if (
        (b.length >= 3 && b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) ||
        (b.length >= 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0)
      ) {
        return 'audio/mpeg';
      }
      if (
        b.length >= 12 &&
        b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
        b[8] === 0x57 && b[9] === 0x41 && b[10] === 0x56 && b[11] === 0x45
      ) {
        return 'audio/wav';
      }
      // WebM / Matroska
      if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
        return filename.toLowerCase().endsWith('.weba') ? 'audio/webm' : 'video/webm';
      }
      // ISO BMFF (MP4 / M4A / MOV / 3GP / AVIF)
      if (b.length >= 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
        const brand = String.fromCharCode(b[8], b[9], b[10], b[11]);
        if (brand === 'avif' || brand === 'avis') return 'image/avif';
        if (brand === 'M4A ' || brand === 'M4B ') return 'audio/mp4';
        if (brand === 'qt  ') return 'video/quicktime';
        if (brand.startsWith('3gp')) return 'video/3gpp';
        return 'video/mp4';
      }
      // ZIP / OOXML (DOCX, XLSX, PPTX)
      if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && (b[2] === 0x03 || b[2] === 0x05)) {
        const ext = (filename.split('.').pop() || '').toLowerCase();
        if (ext === 'docx') return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
        if (ext === 'xlsx') return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
        if (ext === 'pptx') return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
        return 'application/zip';
      }
      // Legacy OLE Office (DOC, XLS, PPT)
      if (
        b.length >= 8 &&
        b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0 &&
        b[4] === 0xa1 && b[5] === 0xb1 && b[6] === 0x1a && b[7] === 0xe1
      ) {
        const ext = (filename.split('.').pop() || '').toLowerCase();
        if (ext === 'xls') return 'application/vnd.ms-excel';
        if (ext === 'ppt') return 'application/vnd.ms-powerpoint';
        return 'application/msword';
      }
    } catch {
      // Fall back to filename extension below
    }

    const ext = (filename.split('.').pop() || '').toLowerCase();
    const extMap = {
      pdf: 'application/pdf',
      doc: 'application/msword',
      docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      xls: 'application/vnd.ms-excel',
      xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      ppt: 'application/vnd.ms-powerpoint',
      pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      txt: 'text/plain',
      csv: 'text/csv',
      json: 'application/json',
      zip: 'application/zip',
      mp4: 'video/mp4',
      webm: 'video/webm',
      mov: 'video/quicktime',
      ogg: 'audio/ogg',
      opus: 'audio/ogg',
      mp3: 'audio/mpeg',
      m4a: 'audio/mp4',
      wav: 'audio/wav',
      aac: 'audio/aac',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      png: 'image/png',
      webp: 'image/webp',
      gif: 'image/gif',
    };
    return extMap[ext] || blob.type || 'application/octet-stream';
  }

  function matchesExpectedKind(mime, expectedKind, fromAnchor) {
    if (!expectedKind || expectedKind === 'any') return true;
    const m = (mime || '').toLowerCase();
    if (expectedKind === 'audio') {
      return m.startsWith('audio/') || m === 'application/ogg' || m === 'video/webm';
    }
    if (expectedKind === 'video') {
      return m.startsWith('video/');
    }
    if (expectedKind === 'document') {
      if (fromAnchor) return true;
      return !m.startsWith('image/') && !m.startsWith('audio/') && !m.startsWith('video/');
    }
    if (expectedKind === 'image') {
      return m.startsWith('image/');
    }
    return true;
  }

  function blobToDataUrl(blob, mime) {
    return new Promise((resolve) => {
      try {
        const typedBlob = blob.type === mime ? blob : new Blob([blob], { type: mime });
        const reader = new FileReader();
        reader.onloadend = () => resolve(typeof reader.result === 'string' ? reader.result : null);
        reader.onerror = () => resolve(null);
        reader.readAsDataURL(typedBlob);
      } catch {
        resolve(null);
      }
    });
  }

  async function tryResolvePending(blob, url, filename = '', fromAnchor = false) {
    const pending = hookState.pendingCapture;
    if (!pending || !(blob instanceof Blob)) return;
    if (blob.size <= 0 || blob.size > MAX_ATTACHMENT_BYTES) return;

    const mime = await sniffMime(blob, filename);
    if (!matchesExpectedKind(mime, pending.expectedKind, fromAnchor)) return;

    // Claim the pending capture before async FileReader conversion
    if (hookState.pendingCapture !== pending) return;
    hookState.pendingCapture = null;
    if (url) capturedUrls.add(url);

    const dataUrl = await blobToDataUrl(blob, mime);
    pending.resolve({
      ok: Boolean(dataUrl),
      url,
      mime,
      size: blob.size,
      filename: filename || '',
      dataUrl,
    });
  }

  function captureOrFetchBlobUrl(url, filename = '') {
    const entry = blobStore.get(url);
    if (entry?.blob) {
      tryResolvePending(entry.blob, url, filename, true);
      return;
    }
    fetch(url)
      .then((r) => (r.ok ? r.blob() : null))
      .then((blob) => {
        if (blob) {
          storeBlob(url, blob);
          tryResolvePending(blob, url, filename, true);
        }
      })
      .catch(() => {});
  }

  function ensureOpenInNewTab(anchorEl) {
    if (!anchorEl) return;
    const href = anchorEl.getAttribute('href') || anchorEl.href || '';
    if (!href || href.startsWith('#') || href.startsWith('javascript:')) return;
    const target = (anchorEl.getAttribute('target') || anchorEl.target || '').toLowerCase();
    if (!target || target === '_self' || target === '_top' || target === '_parent') {
      anchorEl.target = '_blank';
      anchorEl.rel = 'noopener noreferrer';
    }
  }

  // ---------- Patched Browser APIs ----------

  URL.createObjectURL = function patchedCreateObjectURL(obj) {
    const url = nativeCreateObjectURL(obj);
    if (hookState.active && obj instanceof Blob) {
      storeBlob(url, obj);
      if (hookState.pendingCapture) {
        // Defer microtask so an immediate anchor.click() with real filename can win first
        queueMicrotask(() => {
          if (hookState.pendingCapture) {
            tryResolvePending(obj, url, '', false);
          }
        });
      }
    }
    return url;
  };

  URL.revokeObjectURL = function patchedRevokeObjectURL(url) {
    // Allow browser to free URL handle; blobStore retains the Blob until extraction ends
    return nativeRevokeObjectURL(url);
  };

  HTMLAnchorElement.prototype.click = function patchedAnchorClick() {
    const href = typeof this.href === 'string' ? this.href : '';

    if (hookState.active && href.startsWith('blob:')) {
      // Intercept already-captured blob URLs or any blob link while document capture is active
      if (isSuppressionActive() || capturedUrls.has(href)) {
        const filename = this.getAttribute('download') || this.download || '';
        if (hookState.pendingCapture) {
          captureOrFetchBlobUrl(href, filename);
        }
        return; // Never navigate WhatsApp Web or trigger duplicate stray download
      }
      // If a blob link is opened outside suppression without a download attribute, open in a new tab
      if (!this.hasAttribute('download') && !this.download) {
        ensureOpenInNewTab(this);
      }
    } else if (hookState.active && href) {
      // Never let any link click navigate away from the WhatsApp Web tab during extraction
      ensureOpenInNewTab(this);
    }

    return nativeAnchorClick.apply(this, arguments);
  };

  if (nativeWindowOpen) {
    window.open = function patchedWindowOpen(url, target, features) {
      const urlStr = typeof url === 'string' ? url : String(url || '');
      if (hookState.active) {
        if (urlStr.startsWith('blob:') && (isSuppressionActive() || capturedUrls.has(urlStr))) {
          if (hookState.pendingCapture) {
            captureOrFetchBlobUrl(urlStr, '');
          }
          return null;
        }
        const normalizedTarget = String(target || '').toLowerCase();
        if (!normalizedTarget || normalizedTarget === '_self' || normalizedTarget === '_top' || normalizedTarget === '_parent') {
          return nativeWindowOpen(url, '_blank', features || 'noopener,noreferrer');
        }
      }
      return nativeWindowOpen(url, target, features);
    };
  }

  // Capture-phase safeguard: any <a> click on WhatsApp Web while extracting opens in a new tab (or is intercepted)
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener(
      'click',
      (event) => {
        if (!hookState.active) return;
        const anchor = event.target?.closest?.('a[href]');
        if (!anchor) return;
        const href = typeof anchor.href === 'string' ? anchor.href : '';
        if (href.startsWith('blob:') && (isSuppressionActive() || capturedUrls.has(href))) {
          event.preventDefault();
          event.stopPropagation();
          if (hookState.pendingCapture) {
            captureOrFetchBlobUrl(href, anchor.getAttribute('download') || anchor.download || '');
          }
          return;
        }
        if (href && !anchor.hasAttribute('download')) {
          ensureOpenInNewTab(anchor);
        }
      },
      true
    );
  }

  HTMLMediaElement.prototype.play = function patchedMediaPlay() {
    if (hookState.active && hookState.muteAutoPlay) {
      try {
        this.muted = true;
        this.pause();
        const src = this.currentSrc || this.src || this.querySelector('source')?.src || '';
        if (src && src.startsWith('blob:') && hookState.pendingCapture) {
          const entry = blobStore.get(src);
          if (entry?.blob) {
            tryResolvePending(entry.blob, src, '', false);
          } else {
            fetch(src)
              .then((r) => (r.ok ? r.blob() : null))
              .then((blob) => {
                if (blob) {
                  storeBlob(src, blob);
                  tryResolvePending(blob, src, '', false);
                }
              })
              .catch(() => {});
          }
        }
      } catch {
        // Ignore media state errors
      }
      return Promise.resolve();
    }
    return nativeMediaPlay.apply(this, arguments);
  };

  // ---------- Bridge to ISOLATED-world content.js ----------

  function reply(requestId, payload) {
    window.dispatchEvent(
      new CustomEvent('chatvault:res', {
        detail: { requestId, ...payload },
      })
    );
  }

  window.addEventListener('chatvault:req', async (event) => {
    const detail = event?.detail;
    if (!detail || !detail.requestId) return;
    const { requestId, action } = detail;

    if (action === 'SET_ACTIVE') {
      hookState.active = Boolean(detail.active);
      if (!hookState.active) {
        hookState.suppressDownload = false;
        hookState.suppressUntil = 0;
        hookState.muteAutoPlay = false;
        if (hookState.pendingCapture) {
          hookState.pendingCapture.resolve({ ok: false });
          hookState.pendingCapture = null;
        }
        clearStore();
      }
      reply(requestId, { ok: true });
      return;
    }

    if (action === 'READ_BLOB') {
      const url = detail.url || '';
      const filename = detail.filename || '';
      let blob = blobStore.get(url)?.blob || null;
      if (!blob && url.startsWith('blob:')) {
        try {
          const r = await fetch(url);
          if (r.ok) blob = await r.blob();
        } catch {
          blob = null;
        }
      }
      if (!blob || blob.size <= 0 || blob.size > MAX_ATTACHMENT_BYTES) {
        reply(requestId, { ok: false, tooLarge: Boolean(blob && blob.size > MAX_ATTACHMENT_BYTES), size: blob?.size || 0 });
        return;
      }
      const mime = await sniffMime(blob, filename);
      const dataUrl = await blobToDataUrl(blob, mime);
      reply(requestId, {
        ok: Boolean(dataUrl),
        url,
        mime,
        size: blob.size,
        filename,
        dataUrl,
      });
      return;
    }

    if (action === 'ARM_CAPTURE') {
      if (hookState.pendingCapture) {
        hookState.pendingCapture.resolve({ ok: false });
        hookState.pendingCapture = null;
      }
      hookState.suppressDownload = Boolean(detail.suppressDownload);
      hookState.muteAutoPlay = Boolean(detail.muteAutoPlay);
      const timeoutMs = Math.min(Math.max(Number(detail.timeoutMs) || 4500, 500), 12000);

      const pending = {
        expectedKind: detail.expectedKind || 'any',
        startedAt: Date.now(),
        resolve: null,
      };

      const resultPromise = new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (hookState.pendingCapture === pending) {
            hookState.pendingCapture = null;
            resolve({ ok: false, timedOut: true });
          }
        }, timeoutMs);
        pending.resolve = (res) => {
          clearTimeout(timer);
          resolve(res);
        };
      });

      hookState.pendingCapture = pending;
      // Signal immediately that capture is armed so content.js can perform the click
      reply(requestId, { ok: true, armed: true });

      const result = await resultPromise;
      if (hookState.suppressDownload) {
        // Keep a short grace window so delayed WhatsApp anchor clicks right after createObjectURL never navigate the tab
        hookState.suppressUntil = Date.now() + 1800;
      }
      hookState.suppressDownload = false;
      hookState.muteAutoPlay = false;

      window.dispatchEvent(
        new CustomEvent('chatvault:capture', {
          detail: { captureId: detail.captureId, ...result },
        })
      );
      return;
    }

    if (action === 'DISARM_CAPTURE') {
      hookState.suppressDownload = false;
      hookState.muteAutoPlay = false;
      if (hookState.pendingCapture) {
        hookState.pendingCapture.resolve({ ok: false, cancelled: true });
        hookState.pendingCapture = null;
      }
      reply(requestId, { ok: true });
    }
  });
})();
