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

function mimeToExtension(mime) {
  const map = {
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/avif': 'avif',
  };
  return map[(mime || '').toLowerCase()] || 'bin';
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

function renderMessagesHtml(messages, mediaPathMap = null) {
  const parts = [];
  let lastDay = null;

  for (const msg of messages) {
    const day = formatDayHeading(msg);
    if (day && day !== lastDay) {
      parts.push(`<div class="day-divider"><span>${escapeHtml(day)}</span></div>`);
      lastDay = day;
    }

    if (msg.direction === 'system') {
      parts.push(`<div class="msg-system"><span>${escapeHtml(msg.text)}</span></div>`);
      continue;
    }

    const dirClass = msg.direction === 'out' ? 'msg-out' : 'msg-in';
    const quoteHtml = msg.quote?.text
      ? `<div class="msg-quote">${
          msg.quote.author ? `<div class="quote-author">${escapeHtml(msg.quote.author)}</div>` : ''
        }<div class="quote-text">${escapeHtml(msg.quote.text)}</div></div>`
      : '';

    const mediaHtml = (msg.media || [])
      .map((m, idx) => {
        const src = mediaPathMap?.get(`${msg.id}::${idx}`) || m.dataUrl;
        if (!src) return '';
        const cls = m.kind === 'sticker' ? 'msg-sticker' : 'msg-image';
        return `<figure class="msg-media"><img class="${cls}" src="${escapeHtml(src)}" alt="${escapeHtml(m.alt || m.kind)}"></figure>`;
      })
      .join('');

    const textHtml = msg.text
      ? `<div class="msg-text">${escapeHtml(msg.text).replace(/\n/g, '<br>')}</div>`
      : '';

    const timeLabel = msg.timestampRaw || (msg.isoDate ? new Date(msg.isoDate).toLocaleTimeString() : '');

    parts.push(`
      <article class="msg-row ${dirClass}">
        <div class="bubble">
          <div class="msg-sender">${escapeHtml(msg.sender)}</div>
          ${quoteHtml}
          ${mediaHtml}
          ${textHtml}
          <footer class="msg-time">${escapeHtml(timeLabel)}</footer>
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
      --surface: #ffffff;
      --header-bg: #0f766e;
      --header-text: #ffffff;
      --text: #111b21;
      --muted: #54656f;
      --bubble-in: #ffffff;
      --bubble-out: #d9fdd3;
      --quote-bg: rgba(0, 0, 0, 0.05);
      --quote-border: #0f766e;
      --divider-bg: rgba(255, 255, 255, 0.9);
      --shadow: 0 1px 2px rgba(11, 20, 26, 0.13);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0b141a;
        --surface: #111b21;
        --header-bg: #134e4a;
        --header-text: #e9edef;
        --text: #e9edef;
        --muted: #8696a0;
        --bubble-in: #202c33;
        --bubble-out: #005c4b;
        --quote-bg: rgba(255, 255, 255, 0.07);
        --quote-border: #2dd4bf;
        --divider-bg: #182229;
        --shadow: 0 1px 2px rgba(0, 0, 0, 0.4);
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.45;
    }
    .chat-header {
      position: sticky;
      top: 0;
      z-index: 10;
      background: var(--header-bg);
      color: var(--header-text);
      padding: 16px 24px;
      box-shadow: 0 2px 6px rgba(0, 0, 0, 0.16);
    }
    .chat-header h1 {
      margin: 0 0 4px;
      font-size: 1.25rem;
    }
    .chat-meta {
      font-size: 0.85rem;
      opacity: 0.9;
    }
    .chat-container {
      max-width: 860px;
      margin: 0 auto;
      padding: 20px 16px 48px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .day-divider, .msg-system {
      text-align: center;
      margin: 10px 0;
    }
    .day-divider span, .msg-system span {
      display: inline-block;
      background: var(--divider-bg);
      color: var(--muted);
      font-size: 0.78rem;
      padding: 4px 12px;
      border-radius: 999px;
      box-shadow: var(--shadow);
    }
    .msg-row {
      display: flex;
      break-inside: avoid;
      page-break-inside: avoid;
    }
    .msg-in { justify-content: flex-start; }
    .msg-out { justify-content: flex-end; }
    .bubble {
      max-width: min(76%, 600px);
      padding: 8px 12px 6px;
      border-radius: 10px;
      box-shadow: var(--shadow);
      word-wrap: break-word;
      overflow-wrap: anywhere;
    }
    .msg-in .bubble {
      background: var(--bubble-in);
      border-top-left-radius: 2px;
    }
    .msg-out .bubble {
      background: var(--bubble-out);
      border-top-right-radius: 2px;
    }
    .msg-sender {
      font-size: 0.78rem;
      font-weight: 600;
      color: var(--quote-border);
      margin-bottom: 3px;
    }
    .msg-quote {
      background: var(--quote-bg);
      border-left: 3px solid var(--quote-border);
      padding: 4px 8px;
      border-radius: 4px;
      margin-bottom: 6px;
      font-size: 0.82rem;
    }
    .quote-author { font-weight: 600; margin-bottom: 2px; }
    .quote-text { color: var(--muted); }
    .msg-media { margin: 4px 0 6px; }
    .msg-image {
      display: block;
      max-width: 100%;
      max-height: 360px;
      border-radius: 8px;
      object-fit: contain;
    }
    .msg-sticker {
      display: block;
      max-width: 148px;
      max-height: 148px;
    }
    .msg-text {
      font-size: 0.94rem;
      white-space: pre-wrap;
    }
    .msg-time {
      margin-top: 4px;
      font-size: 0.72rem;
      color: var(--muted);
      text-align: right;
    }
    @media print {
      body {
        background: #ffffff;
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
        padding: 12px 0;
      }
      .bubble {
        box-shadow: none;
        border: 1px solid #d1d5db;
      }
    }
  </style>
</head>
<body>
  <header class="chat-header">
    <h1>${escapeHtml(meta.chatName)}</h1>
    <div class="chat-meta">${escapeHtml(exportedOnLabel)} ${escapeHtml(formattedExportDate)} · ${messages.length} ${escapeHtml(totalMessagesLabel)}</div>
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
      const ext = mimeToExtension(decoded.mime || item.mime);
      const relPath = `media/media_${String(mediaCounter).padStart(4, '0')}.${ext}`;
      mediaPathMap.set(`${msg.id}::${idx}`, relPath);
      entries.push({
        name: relPath,
        data: decoded.bytes,
        compress: false, // Images are already compressed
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
