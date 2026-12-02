/**
 * ChatVault Dedicated Print / Save-as-PDF Viewer
 *
 * Reads the staged local extraction from IndexedDB and builds the DOM safely
 * using textContent/DOM nodes (zero innerHTML injection risk).
 */

import { applyI18n, t } from '../lib/i18n.js';
import { deleteExport, getExport } from '../lib/storage-db.js';

const docTitleEl = document.getElementById('doc-title');
const docMetaEl = document.getElementById('doc-meta');
const containerEl = document.getElementById('chat-container');
const btnPrint = document.getElementById('btn-print');
const btnTheme = document.getElementById('btn-theme');

function createEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined && text !== null) el.textContent = text;
  return el;
}

function formatDay(isoDate) {
  if (!isoDate) return null;
  const d = new Date(isoDate);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}

function renderDataset(dataset) {
  const { meta, messages } = dataset;
  document.title = `${meta.chatName} — ChatVault`;
  docTitleEl.textContent = meta.chatName;
  docMetaEl.textContent = `${t('printExportedAt')} ${new Date(meta.exportedAt).toLocaleString()} · ${messages.length} ${t('printTotalMessages')}`;

  const frag = document.createDocumentFragment();
  let lastDay = null;

  for (const msg of messages) {
    const day = formatDay(msg.isoDate);
    if (day && day !== lastDay) {
      const div = createEl('div', 'day-divider');
      div.appendChild(createEl('span', '', day));
      frag.appendChild(div);
      lastDay = day;
    }

    if (msg.direction === 'system') {
      const sys = createEl('div', 'msg-system');
      sys.appendChild(createEl('span', '', msg.text));
      frag.appendChild(sys);
      continue;
    }

    const row = createEl('article', `msg-row ${msg.direction === 'out' ? 'msg-out' : 'msg-in'}`);
    const bubble = createEl('div', 'bubble');
    bubble.appendChild(createEl('div', 'msg-sender', msg.sender));

    if (msg.quote?.text) {
      const quoteBox = createEl('div', 'msg-quote');
      if (msg.quote.author) {
        quoteBox.appendChild(createEl('div', 'quote-author', msg.quote.author));
      }
      quoteBox.appendChild(createEl('div', 'quote-text', msg.quote.text));
      bubble.appendChild(quoteBox);
    }

    if (Array.isArray(msg.media) && msg.media.length > 0) {
      for (const item of msg.media) {
        if (item.kind === 'video') {
          bubble.appendChild(createEl('div', 'msg-attachment-badge', `🎬 ${item.filename || 'Video'}`));
          continue;
        }
        if (item.kind === 'audio') {
          bubble.appendChild(createEl('div', 'msg-attachment-badge', `🎤 ${item.filename || 'Audio'}`));
          continue;
        }
        if (item.kind === 'document') {
          bubble.appendChild(createEl('div', 'msg-attachment-badge', `📄 ${item.filename || item.alt || 'Document'}`));
          continue;
        }
        if (!item.dataUrl || !item.dataUrl.startsWith('data:image/')) continue;
        const fig = createEl('figure', 'msg-media');
        const img = document.createElement('img');
        img.className = item.kind === 'sticker' ? 'msg-sticker' : 'msg-image';
        img.src = item.dataUrl;
        img.alt = item.alt || item.kind || 'media';
        fig.appendChild(img);
        bubble.appendChild(fig);
      }
    }

    if (msg.text) {
      bubble.appendChild(createEl('div', 'msg-text', msg.text));
    }

    const timeLabel =
      msg.timestampRaw || (msg.isoDate ? new Date(msg.isoDate).toLocaleTimeString() : '');
    bubble.appendChild(createEl('footer', 'msg-time', timeLabel));

    row.appendChild(bubble);
    frag.appendChild(row);
  }

  containerEl.replaceChildren(frag);
}

btnPrint.addEventListener('click', () => {
  window.print();
});

btnTheme.addEventListener('click', () => {
  const root = document.documentElement;
  const current = root.getAttribute('data-theme');
  if (current === 'dark') {
    root.setAttribute('data-theme', 'light');
  } else if (current === 'light') {
    root.setAttribute('data-theme', 'dark');
  } else {
    const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    root.setAttribute('data-theme', prefersDark ? 'light' : 'dark');
  }
});

async function init() {
  applyI18n(document);
  const params = new URLSearchParams(window.location.search);
  const id = params.get('id') || 'latest_extraction';

  try {
    const dataset = await getExport(id);
    if (!dataset) {
      docTitleEl.textContent = t('errorNoMessages');
      return;
    }
    renderDataset(dataset);

    // Clean up temporary print snapshot after loading (keep latest_extraction intact)
    if (id.startsWith('print_')) {
      try {
        await deleteExport(id);
      } catch {
        // Non-critical cleanup error
      }
    }
  } catch (err) {
    docTitleEl.textContent = t('errorGeneric', [err?.message || String(err)]);
  }
}

init();
