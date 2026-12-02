/**
 * ChatVault Export Engines
 *
 * Generates standalone HTML, plain TXT, Excel-compatible CSV (RFC 4180 + UTF-8 BOM),
 * structured JSON, and complete ZIP bundles (with decoded media files).
 */

import { buildZip } from './zip-builder.js';

export function sanitizeFilename(name) {
  const cleaned = String(name || 'chat')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 80);
  return cleaned || 'chat';
}

export function buildExportFilename(chatName, ext) {
  const safe = sanitizeFilename(chatName);
  const stamp = new Date().toISOString().slice(0, 10);
  return `ChatVault_${safe}_${stamp}.${ext}`;
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeCsvCell(value) {
  const str = String(value ?? '');
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function mimeToExtension(mime, filename = '') {
  const fromName = String(filename || '').match(/\.([a-z0-9]{2,6})$/i);
  if (fromName) return fromName[1].toLowerCase();

  const cleanMime = String(mime || '').split(';')[0].trim().toLowerCase();
  const map = {
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/avif': 'avif',
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'video/quicktime': 'mov',
    'video/3gpp': '3gp',
    'audio/ogg': 'ogg',
    'audio/opus': 'opus',
    'audio/mpeg': 'mp3',
    'audio/mp4': 'm4a',
    'audio/aac': 'aac',
    'audio/wav': 'wav',
    'audio/webm': 'weba',
    'application/pdf': 'pdf',
    'application/msword': 'doc',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    'application/vnd.ms-excel': 'xls',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
    'application/vnd.ms-powerpoint': 'ppt',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
    'text/plain': 'txt',
    'text/csv': 'csv',
    'application/json': 'json',
    'application/zip': 'zip',
  };
  return map[cleanMime] || 'bin';
}

function formatFileSize(bytes) {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function dataUrlToBytes(dataUrl) {
  const match = String(dataUrl || '').match(/^data:([^;]+);base64,(.+)$/);
  if (!match) return null;
  const mime = match[1];
  const base64 = match[2];
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return { mime, bytes };
}

function formatDayHeading(msg) {
  if (msg.isoDate) {
    const d = new Date(msg.isoDate);
    if (!Number.isNaN(d.getTime())) {
      return d.toLocaleDateString(undefined, {
        year: 'numeric',
        month: 'long',
        day: 'numeric',
      });
    }
  }
  return null;
}

// ---------- TXT Exporter ----------

export function exportToTxt(dataset) {
  const { meta, messages } = dataset;
  const lines = [
    `=== ${meta.chatName} ===`,
    `Exported: ${meta.exportedAt}`,
    `Messages: ${messages.length}`,
    '',
  ];

  for (const msg of messages) {
    if (msg.direction === 'system') {
      lines.push(`--- ${msg.text} ---`);
      continue;
    }
    const ts = msg.timestampRaw || (msg.isoDate ? new Date(msg.isoDate).toLocaleString() : '');
    const prefix = ts ? `[${ts}] ` : '';
    lines.push(`${prefix}${msg.sender}: ${msg.text}`);
    if (msg.quote?.text) {
      const qAuthor = msg.quote.author ? `${msg.quote.author}: ` : '';
      lines.push(`  > ${qAuthor}${msg.quote.text.replace(/\n/g, ' ')}`);
    }
    if (msg.media?.length) {
      lines.push(`  [Media attached: ${msg.media.length}]`);
    }
  }

  return lines.join('\n');
}

// ---------- CSV Exporter (RFC 4180 + UTF-8 BOM) ----------

export function exportToCsv(dataset) {
  const headers = [
    'Index',
    'DateISO',
    'Timestamp',
    'Sender',
    'Direction',
    'Type',
    'Message',
    'QuotedAuthor',
    'QuotedText',
    'MediaCount',
  ];

  const rows = [headers.join(',')];

  for (let i = 0; i < dataset.messages.length; i++) {
    const msg = dataset.messages[i];
    const cols = [
      msg.index ?? i + 1,
      msg.isoDate || '',
      msg.timestampRaw || '',
      msg.sender || '',
      msg.direction || '',
      msg.type || 'text',
      msg.text || '',
      msg.quote?.author || '',
      msg.quote?.text || '',
      msg.media?.length || 0,
    ];
    rows.push(cols.map(escapeCsvCell).join(','));
  }

  // UTF-8 BOM ensures Microsoft Excel opens accented characters and emojis cleanly
  return `\uFEFF${rows.join('\r\n')}`;
}

// ---------- JSON Exporter ----------

export function exportToJson(dataset, options = {}) {
  const { mediaPathMap = null } = options;

  const cleanMessages = dataset.messages.map((msg, i) => ({
    index: msg.index ?? i + 1,
    id: msg.id,
    direction: msg.direction,
    sender: msg.sender,
    timestampRaw: msg.timestampRaw || null,
    isoDate: msg.isoDate || null,
    type: msg.type || 'text',
    text: msg.text || '',
    quote: msg.quote || null,
    media: (msg.media || []).map((m, mIdx) => {
      const key = `${msg.id}::${mIdx}`;
      return {
        kind: m.kind,
        mime: m.mime,
        filename: m.filename || null,
        size: m.size || null,
        alt: m.alt || '',
        file: mediaPathMap?.get(key) || null,
      };
    }),
  }));

  return JSON.stringify(
    {
      generator: 'ChatVault',
      meta: dataset.meta,
      messages: cleanMessages,
    },
    null,
    2
  );
}

// ---------- HTML Exporter (Standalone Visual Chat + Print-Ready CSS) ----------

function getChatInitials(chatName) {
  const words = String(chatName || 'Chat')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return 'C';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
}

const DOUBLE_CHECK_SVG =
  '<svg class="msg-check" viewBox="0 0 16 11" width="16" height="11" aria-hidden="true"><path fill="currentColor" d="M11.071.653a.457.457 0 0 0-.304-.102.493.493 0 0 0-.381.178l-6.19 7.636-2.405-2.272a.463.463 0 0 0-.336-.146.47.47 0 0 0-.343.146l-.311.31a.445.445 0 0 0-.14.337c0 .136.047.25.14.343l2.996 2.996a.724.724 0 0 0 .501.203.697.697 0 0 0 .546-.266l6.646-8.417a.497.497 0 0 0 .108-.299.441.441 0 0 0-.19-.374l-.337-.273zm3.62 0a.457.457 0 0 0-.304-.102.493.493 0 0 0-.381.178l-6.19 7.636-1.2-1.134-.635.784 1.564 1.564a.724.724 0 0 0 .501.203.697.697 0 0 0 .546-.266l6.646-8.417a.497.497 0 0 0 .108-.299.441.441 0 0 0-.19-.374l-.337-.273z"/></svg>';

function renderMessagesHtml(messages, mediaPathMap = null) {
  const parts = [];
  let lastDay = null;
  let lastTurnKey = null;

  for (const msg of messages) {
    const day = formatDayHeading(msg);
    if (day && day !== lastDay) {
      parts.push(`<div class="day-divider"><span>${escapeHtml(day)}</span></div>`);
      lastDay = day;
      lastTurnKey = null;
    }

    if (msg.direction === 'system') {
      parts.push(`<div class="msg-system"><span>${escapeHtml(msg.text)}</span></div>`);
      lastTurnKey = null;
      continue;
    }

    const isOut = msg.direction === 'out';
    const dirClass = isOut ? 'msg-out' : 'msg-in';
    const turnKey = `${dirClass}::${msg.sender || ''}`;
    const isGroupStart = turnKey !== lastTurnKey;
    lastTurnKey = turnKey;

    const senderHtml = isGroupStart
      ? `<div class="msg-sender">${escapeHtml(msg.sender)}</div>`
      : '';

    const quoteHtml = msg.quote?.text
      ? `<div class="msg-quote">${
          msg.quote.author ? `<div class="quote-author">${escapeHtml(msg.quote.author)}</div>` : ''
        }<div class="quote-text">${escapeHtml(msg.quote.text)}</div></div>`
      : '';

    const items = msg.media || [];
    const hasVideoItem = items.some((m) => m.kind === 'video');
    let videoPosterSrc = '';
    if (hasVideoItem) {
      const posterIdx = items.findIndex((m) => m.kind === 'image');
      if (posterIdx !== -1) {
        videoPosterSrc = mediaPathMap?.get(`${msg.id}::${posterIdx}`) || items[posterIdx].dataUrl || '';
      }
    }

    const mediaHtml = items
      .map((m, idx) => {
        const src = mediaPathMap?.get(`${msg.id}::${idx}`) || m.dataUrl;
        if (!src) return '';
        if (m.kind === 'video') {
          const posterAttr = videoPosterSrc ? ` poster="${escapeHtml(videoPosterSrc)}"` : '';
          return `<figure class="msg-media"><video class="msg-video" controls preload="metadata"${posterAttr} src="${escapeHtml(src)}"></video></figure>`;
        }
        if (m.kind === 'audio') {
          return `<figure class="msg-media"><audio class="msg-audio" controls preload="metadata" src="${escapeHtml(src)}"></audio></figure>`;
        }
        if (m.kind === 'document') {
          const ext = mimeToExtension(m.mime, m.filename).toUpperCase();
          const docName = m.filename || m.alt || `document.${ext.toLowerCase()}`;
          const sizeLabel = formatFileSize(m.size);
          const metaLabel = [ext, sizeLabel].filter(Boolean).join(' · ');
          const targetAttrs = src.startsWith('data:') ? '' : ' target="_blank" rel="noopener"';
          return `<a class="msg-doc" href="${escapeHtml(src)}" download="${escapeHtml(docName)}"${targetAttrs}><span class="doc-badge">${escapeHtml(ext.slice(0, 4))}</span><span class="doc-info"><span class="doc-name">${escapeHtml(docName)}</span>${metaLabel ? `<span class="doc-meta">${escapeHtml(metaLabel)}</span>` : ''}</span></a>`;
        }
        // Skip poster image if it is already attached to the <video> player
        if (hasVideoItem && m.kind === 'image' && videoPosterSrc) {
          return '';
        }
        const cls = m.kind === 'sticker' ? 'msg-sticker' : 'msg-image';
        return `<figure class="msg-media"><img class="${cls}" src="${escapeHtml(src)}" alt="${escapeHtml(m.alt || m.kind)}"></figure>`;
      })
      .join('');

    const hasEmbeddedRichMedia = items.some(
      (m) => m.kind === 'video' || m.kind === 'audio' || m.kind === 'document'
    );
    const isRedundantPlaceholder =
      hasEmbeddedRichMedia && /^\[(Video|Audio[^\]]*|Document:[^\]]*)\]$/i.test(String(msg.text || '').trim());

    const textHtml =
      msg.text && !isRedundantPlaceholder
        ? `<div class="msg-text">${escapeHtml(msg.text).replace(/\n/g, '<br>')}</div>`
        : '';

    const timeLabel = msg.timestampRaw || (msg.isoDate ? new Date(msg.isoDate).toLocaleTimeString() : '');
    const checkHtml = isOut ? DOUBLE_CHECK_SVG : '';

    parts.push(`
      <article class="msg-row ${dirClass}${isGroupStart ? ' group-start' : ''}">
        <div class="bubble">
          ${senderHtml}
          ${quoteHtml}
          ${mediaHtml}
          ${textHtml}
          <footer class="msg-time"><span>${escapeHtml(timeLabel)}</span>${checkHtml}</footer>
        </div>
      </article>
    `);
  }

  return parts.join('\n');
}

export function exportToHtml(dataset, options = {}) {
  const { mediaPathMap = null, labels = {} } = options;
  const { meta, messages } = dataset;
  const exportedOnLabel = labels.exportedAt || 'Exported on';
  const totalMessagesLabel = labels.totalMessages || 'messages';
  const formattedExportDate = new Date(meta.exportedAt).toLocaleString();
  const initials = getChatInitials(meta.chatName);

  const bodyHtml = renderMessagesHtml(messages, mediaPathMap);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="color-scheme" content="light dark">
  <title>${escapeHtml(meta.chatName)} — ChatVault</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #efeae2;
      --bg-pattern: rgba(11, 20, 26, 0.045);
      --header-bg: #008069;
      --header-text: #ffffff;
      --avatar-bg: #25d366;
      --avatar-text: #ffffff;
      --text: #111b21;
      --muted: #667781;
      --bubble-in: #ffffff;
      --bubble-out: #d9fdd3;
      --sender-in: #027eb5;
      --sender-out: #007a5a;
      --check-color: #53bdeb;
      --quote-bg: rgba(11, 20, 26, 0.05);
      --quote-border: #00a884;
      --divider-bg: rgba(255, 255, 255, 0.94);
      --shadow: 0 1px 0.5px rgba(11, 20, 26, 0.13);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0b141a;
        --bg-pattern: rgba(255, 255, 255, 0.035);
        --header-bg: #202c33;
        --header-text: #e9edef;
        --avatar-bg: #00a884;
        --avatar-text: #111b21;
        --text: #e9edef;
        --muted: #8696a0;
        --bubble-in: #202c33;
        --bubble-out: #005c4b;
        --sender-in: #53bdeb;
        --sender-out: #7ef2d4;
        --check-color: #53bdeb;
        --quote-bg: rgba(0, 0, 0, 0.22);
        --quote-border: #00a884;
        --divider-bg: #182229;
        --shadow: 0 1px 0.5px rgba(0, 0, 0, 0.35);
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background-color: var(--bg);
      background-image:
        radial-gradient(var(--bg-pattern) 1px, transparent 1px),
        radial-gradient(var(--bg-pattern) 1px, transparent 1px);
      background-size: 26px 26px;
      background-position: 0 0, 13px 13px;
      color: var(--text);
      line-height: 1.42;
    }
    .chat-header {
      position: sticky;
      top: 0;
      z-index: 10;
      background: var(--header-bg);
      color: var(--header-text);
      padding: 12px 20px;
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.2);
    }
    .chat-header-inner {
      max-width: 900px;
      margin: 0 auto;
      display: flex;
      align-items: center;
      gap: 12px;
    }
    .chat-avatar {
      flex: 0 0 40px;
      width: 40px;
      height: 40px;
      border-radius: 50%;
      background: var(--avatar-bg);
      color: var(--avatar-text);
      font-weight: 700;
      font-size: 0.95rem;
      display: flex;
      align-items: center;
      justify-content: center;
      letter-spacing: 0.02em;
    }
    .chat-header-text {
      min-width: 0;
    }
    .chat-header h1 {
      margin: 0;
      font-size: 1.08rem;
      font-weight: 600;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .chat-meta {
      margin-top: 2px;
      font-size: 0.78rem;
      opacity: 0.85;
    }
    .chat-container {
      max-width: 900px;
      margin: 0 auto;
      padding: 16px 24px 48px;
      display: flex;
      flex-direction: column;
    }
    .day-divider, .msg-system {
      display: flex;
      justify-content: center;
      margin: 14px 0 8px;
    }
    .day-divider span, .msg-system span {
      display: inline-block;
      background: var(--divider-bg);
      color: var(--muted);
      font-size: 0.75rem;
      font-weight: 500;
      padding: 5px 12px;
      border-radius: 8px;
      box-shadow: var(--shadow);
      max-width: 85%;
      text-align: center;
    }
    .msg-row {
      display: flex;
      width: 100%;
      margin-top: 2px;
      break-inside: avoid;
      page-break-inside: avoid;
    }
    .msg-row.group-start {
      margin-top: 10px;
    }
    .msg-row.msg-in {
      justify-content: flex-start;
      padding-right: 16%;
    }
    .msg-row.msg-out {
      justify-content: flex-end;
      padding-left: 16%;
    }
    .bubble {
      position: relative;
      min-width: 96px;
      max-width: min(100%, 560px);
      padding: 6px 10px 6px;
      border-radius: 8px;
      box-shadow: var(--shadow);
      word-wrap: break-word;
      overflow-wrap: anywhere;
    }
    .msg-in .bubble {
      background: var(--bubble-in);
    }
    .msg-out .bubble {
      background: var(--bubble-out);
    }
    .msg-in.group-start .bubble {
      border-top-left-radius: 0;
    }
    .msg-out.group-start .bubble {
      border-top-right-radius: 0;
    }
    .msg-in.group-start .bubble::before {
      content: "";
      position: absolute;
      top: 0;
      left: -8px;
      width: 8px;
      height: 13px;
      background: var(--bubble-in);
      clip-path: polygon(100% 0, 0 0, 100% 100%);
    }
    .msg-out.group-start .bubble::before {
      content: "";
      position: absolute;
      top: 0;
      right: -8px;
      width: 8px;
      height: 13px;
      background: var(--bubble-out);
      clip-path: polygon(0 0, 100% 0, 0 100%);
    }
    .msg-sender {
      font-size: 0.78rem;
      font-weight: 600;
      margin-bottom: 2px;
    }
    .msg-in .msg-sender {
      color: var(--sender-in);
    }
    .msg-out .msg-sender {
      color: var(--sender-out);
    }
    .msg-quote {
      background: var(--quote-bg);
      border-left: 4px solid var(--quote-border);
      padding: 5px 8px;
      border-radius: 6px;
      margin: 2px 0 6px;
      font-size: 0.82rem;
    }
    .quote-author {
      font-weight: 600;
      color: var(--quote-border);
      margin-bottom: 2px;
    }
    .quote-text {
      color: var(--muted);
      display: -webkit-box;
      -webkit-line-clamp: 3;
      -webkit-box-orient: vertical;
      overflow: hidden;
    }
    .msg-media { margin: 2px 0 6px; }
    .msg-image {
      display: block;
      max-width: 100%;
      max-height: 360px;
      border-radius: 6px;
      object-fit: contain;
    }
    .msg-sticker {
      display: block;
      max-width: 148px;
      max-height: 148px;
    }
    .msg-video {
      display: block;
      width: 100%;
      max-width: 420px;
      max-height: 360px;
      border-radius: 6px;
      background: #000000;
    }
    .msg-audio {
      display: block;
      width: min(100%, 320px);
      height: 38px;
    }
    .msg-doc {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 8px 10px;
      margin: 2px 0 6px;
      border-radius: 8px;
      background: var(--quote-bg);
      color: var(--text);
      text-decoration: none;
      border: 1px solid rgba(128, 128, 128, 0.18);
    }
    .msg-doc:hover {
      filter: brightness(0.97);
    }
    .doc-badge {
      flex: 0 0 auto;
      min-width: 40px;
      padding: 6px 6px;
      border-radius: 6px;
      background: var(--quote-border);
      color: #ffffff;
      font-size: 0.7rem;
      font-weight: 700;
      text-align: center;
      letter-spacing: 0.03em;
    }
    .doc-info {
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .doc-name {
      font-size: 0.86rem;
      font-weight: 600;
      word-break: break-word;
    }
    .doc-meta {
      font-size: 0.72rem;
      color: var(--muted);
    }
    .msg-text {
      font-size: 0.93rem;
      white-space: pre-wrap;
    }
    .msg-time {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 4px;
      margin-top: 3px;
      font-size: 0.69rem;
      color: var(--muted);
      line-height: 1;
    }
    .msg-check {
      color: var(--check-color);
      flex-shrink: 0;
    }
    @media (max-width: 640px) {
      .chat-container {
        padding: 12px 14px 36px;
      }
      .msg-row.msg-in {
        padding-right: 8%;
      }
      .msg-row.msg-out {
        padding-left: 8%;
      }
    }
    @media print {
      body {
        background: #ffffff;
        background-image: none;
        color: #111b21;
        -webkit-print-color-adjust: exact;
        print-color-adjust: exact;
      }
      .chat-header {
        position: static;
        box-shadow: none;
      }
      .chat-container {
        max-width: 100%;
        padding: 12px 4px;
      }
      .bubble {
        box-shadow: none;
        border: 1px solid #d1d5db;
      }
      .msg-in.group-start .bubble::before,
      .msg-out.group-start .bubble::before {
        display: none;
      }
    }
  </style>
</head>
<body>
  <header class="chat-header">
    <div class="chat-header-inner">
      <div class="chat-avatar" aria-hidden="true">${escapeHtml(initials)}</div>
      <div class="chat-header-text">
        <h1>${escapeHtml(meta.chatName)}</h1>
        <div class="chat-meta">${escapeHtml(exportedOnLabel)} ${escapeHtml(formattedExportDate)} · ${messages.length} ${escapeHtml(totalMessagesLabel)}</div>
      </div>
    </div>
  </header>
  <main class="chat-container">
    ${bodyHtml}
  </main>
</body>
</html>`;
}

// ---------- ZIP Bundle Exporter ----------

export async function exportToZip(dataset, options = {}) {
  const entries = [];
  const mediaPathMap = new Map();
  let mediaCounter = 0;

  for (const msg of dataset.messages) {
    if (!msg.media || msg.media.length === 0) continue;
    for (let idx = 0; idx < msg.media.length; idx++) {
      const item = msg.media[idx];
      const decoded = dataUrlToBytes(item.dataUrl);
      if (!decoded) continue;

      mediaCounter++;
      const ext = mimeToExtension(decoded.mime || item.mime, item.filename);
      const seq = String(mediaCounter).padStart(4, '0');
      let relPath;
      if (item.filename) {
        const baseNoExt = sanitizeFilename(String(item.filename).replace(/\.[^.]+$/, ''));
        relPath = `media/${seq}_${baseNoExt}.${ext}`;
      } else {
        relPath = `media/media_${seq}.${ext}`;
      }
      mediaPathMap.set(`${msg.id}::${idx}`, relPath);
      const isAlreadyCompressed = /^(jpg|jpeg|png|webp|gif|avif|mp4|webm|mov|3gp|ogg|opus|mp3|m4a|aac|zip|docx|xlsx|pptx)$/i.test(ext);
      entries.push({
        name: relPath,
        data: decoded.bytes,
        compress: !isAlreadyCompressed,
      });
    }
  }

  const html = exportToHtml(dataset, { mediaPathMap, labels: options.labels });
  const txt = exportToTxt(dataset);
  const csv = exportToCsv(dataset);
  const json = exportToJson(dataset, { mediaPathMap });

  entries.unshift(
    { name: 'chat.html', data: html, compress: true },
    { name: 'chat.txt', data: txt, compress: true },
    { name: 'chat.csv', data: csv, compress: true },
    { name: 'chat.json', data: json, compress: true }
  );

  return await buildZip(entries);
}
