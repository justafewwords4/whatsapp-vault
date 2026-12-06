/**
 * ChatVault Side Panel Controller
 *
 * Orchestrates WhatsApp Web tab detection, live extraction controls,
 * chunked reception + local IndexedDB caching, and multi-format downloads.
 */

import { applyI18n, t } from '../lib/i18n.js';
import {
  buildExportFilename,
  exportToCsv,
  exportToHtml,
  exportToJson,
  exportToTxt,
  exportToZip,
} from '../lib/exporters.js';
import { clearAllExports, getExport, saveExport } from '../lib/storage-db.js';

const WHATSAPP_PREFIX = 'https://web.whatsapp.com';
const LATEST_CACHE_KEY = 'latest_extraction';

// UI elements
const els = {
  statusDot: document.getElementById('status-dot'),
  statusHeading: document.getElementById('status-heading'),
  chatName: document.getElementById('chat-name'),
  statusHint: document.getElementById('status-hint'),
  openWaWrap: document.getElementById('open-wa-wrap'),
  btnOpenWa: document.getElementById('btn-open-wa'),
  btnRefresh: document.getElementById('btn-refresh'),

  extractForm: document.getElementById('extract-form'),
  speed: document.getElementById('scroll-speed'),
  optMedia: document.getElementById('opt-media'),
  optFiles: document.getElementById('opt-files'),
  optSystem: document.getElementById('opt-system'),
  optOlder: document.getElementById('opt-older'),
  btnStart: document.getElementById('btn-start'),

  progressCard: document.getElementById('progress-card'),
  progressHeading: document.getElementById('progress-heading'),
  progressBar: document.getElementById('extract-progress'),
  statMessages: document.getElementById('stat-messages'),
  statMedia: document.getElementById('stat-media'),
  statOldest: document.getElementById('stat-oldest'),
  btnPause: document.getElementById('btn-pause'),
  btnStopKeep: document.getElementById('btn-stop-keep'),
  btnCancel: document.getElementById('btn-cancel'),

  optionsCard: document.getElementById('options-card'),

  panelBody: document.getElementById('panel-body'),

  exportCard: document.getElementById('export-card'),
  exportSummary: document.getElementById('export-summary'),
  formatBtns: Array.from(document.querySelectorAll('.format-btn')),
  btnClear: document.getElementById('btn-clear'),

  toast: document.getElementById('toast'),
};

const uiState = {
  activeTabId: null,
  hasOpenChat: false,
  chatName: null,
  isExtracting: false,
  isPaused: false,
  incomingSessionId: null,
  incomingMessages: [],
  currentDataset: null,
  toastTimer: null,
};

// ---------- Notifications ----------

function showToast(text, isError = false) {
  clearTimeout(uiState.toastTimer);
  els.toast.textContent = text;
  els.toast.classList.toggle('toast-error', isError);
  els.toast.hidden = false;
  uiState.toastTimer = setTimeout(() => {
    els.toast.hidden = true;
  }, 4500);
}

// ---------- Settings Persistence (chrome.storage.local only) ----------

async function loadSettings() {
  try {
    const { settings } = await chrome.storage.local.get('settings');
    if (!settings) return;
    if (settings.speed) els.speed.value = settings.speed;
    if (typeof settings.includeMedia === 'boolean') els.optMedia.checked = settings.includeMedia;
    if (typeof settings.downloadFiles === 'boolean') els.optFiles.checked = settings.downloadFiles;
    if (typeof settings.includeSystem === 'boolean') els.optSystem.checked = settings.includeSystem;
    if (typeof settings.autoClickOlder === 'boolean') els.optOlder.checked = settings.autoClickOlder;
  } catch (err) {
    console.warn('[ChatVault] Could not load settings:', err);
  }
}

async function saveSettings() {
  try {
    await chrome.storage.local.set({
      settings: {
        speed: els.speed.value,
        includeMedia: els.optMedia.checked,
        downloadFiles: els.optFiles.checked,
        includeSystem: els.optSystem.checked,
        autoClickOlder: els.optOlder.checked,
      },
    });
  } catch (err) {
    console.warn('[ChatVault] Could not save settings:', err);
  }
}

// ---------- Tab & Chat Detection ----------

async function sendToTab(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch {
    // Content script may not be injected yet if tab was opened prior to install
    const injected = await chrome.runtime.sendMessage({
      type: 'ENSURE_CONTENT_SCRIPT',
      tabId,
    });
    if (!injected?.ok) return null;
    try {
      return await chrome.tabs.sendMessage(tabId, message);
    } catch {
      return null;
    }
  }
}

function renderStatus(mode, chatName = null) {
  els.statusDot.className = 'status-dot';
  els.openWaWrap.hidden = true;
  els.chatName.hidden = true;
  els.statusHint.hidden = true;

  if (mode === 'not-wa') {
    // Deactivation: keep status card visible, hide functional sections so the
    // app is unavailable off WhatsApp (no extraction controls, no export).
    els.optionsCard.hidden = true;
    els.progressCard.hidden = true;
    els.exportCard.hidden = true;
    els.statusDot.classList.add('dot-warn');
    els.statusHeading.textContent = t('statusNotWhatsApp');
    els.statusHint.textContent = t('statusNotWhatsAppHint');
    els.statusHint.hidden = false;
    els.btnStart.disabled = true;
    return;
  }

  els.optionsCard.hidden = false;
  // Progress card visibility is managed exclusively by showProgressUi() based on
  // whether an extraction is actually running — renderStatus must not force it open.
  // Export card visibility is managed exclusively by renderExportCard() based on
  // whether extracted data exists — renderStatus must not force it open either.

  if (mode === 'no-chat') {
    els.statusDot.classList.add('dot-idle');
    els.statusHeading.textContent = t('statusNoChatOpen');
    els.statusHint.textContent = t('statusNoChatOpenHint');
    els.statusHint.hidden = false;
    els.btnStart.disabled = true;
    return;
  }

  if (mode === 'ready') {
    els.statusDot.classList.add(uiState.isExtracting ? 'dot-active' : 'dot-ready');
    els.statusHeading.textContent = t('statusChatReady');
    els.chatName.textContent = chatName || '';
    els.chatName.hidden = false;
    els.btnStart.disabled = uiState.isExtracting;
  }
}

async function refreshActiveTabStatus() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.url || !tab.url.startsWith(WHATSAPP_PREFIX)) {
      uiState.activeTabId = null;
      uiState.hasOpenChat = false;
      uiState.chatName = null;
      renderStatus('not-wa');
      return;
    }

    uiState.activeTabId = tab.id;
    const info = await sendToTab(tab.id, { type: 'GET_CHAT_INFO' });

    if (!info || !info.ok || !info.hasOpenChat) {
      uiState.hasOpenChat = false;
      uiState.chatName = null;
      renderStatus('no-chat');
      return;
    }

    uiState.hasOpenChat = true;
    uiState.chatName = info.chatName;
    if (info.isRunning && !uiState.isExtracting) {
      uiState.isExtracting = true;
      uiState.isPaused = Boolean(info.isPaused);
    }
    // Progress card + start button are driven by the real extraction state, so the
    // "Extracting messages..." heading and the indeterminate bar only appear while
    // messages are actually being extracted; otherwise the card stays hidden.
    showProgressUi(uiState.isExtracting);
    // Export card is driven by the cached dataset, so download formats only appear
    // when extracted data exists; otherwise the card stays hidden.
    renderExportCard(uiState.currentDataset);
    renderStatus('ready', info.chatName);
  } catch (err) {
    console.warn('[ChatVault] Tab check failed:', err);
    renderStatus('not-wa');
  }
}

// ---------- Progress & Export UI ----------

function showProgressUi(active) {
  els.progressCard.hidden = !active;
  els.btnStart.disabled = active || !uiState.hasOpenChat;

  if (active) {
    els.progressBar.removeAttribute('value'); // Indeterminate while auto-scrolling
    els.progressHeading.textContent = uiState.isPaused ? t('progressPaused') : t('progressTitle');
    els.btnPause.textContent = uiState.isPaused ? t('resumeBtn') : t('pauseBtn');
  }
}

function renderExportCard(dataset) {
  if (!dataset || !dataset.meta || !Array.isArray(dataset.messages)) {
    els.exportCard.hidden = true;
    return;
  }

  uiState.currentDataset = dataset;
  const { chatName, messageCount, mediaCount } = dataset.meta;
  els.exportSummary.textContent = `${chatName} · ${messageCount} ${t('statMessages').toLowerCase()} · ${mediaCount} ${t('statMedia').toLowerCase()}`;
  els.exportCard.hidden = false;
}

// ---------- Download Helpers ----------

async function downloadBlob(blob, filename) {
  const blobUrl = URL.createObjectURL(blob);
  try {
    await chrome.downloads.download({
      url: blobUrl,
      filename,
      saveAs: false,
    });
    showToast(t('toastExportSuccess', [filename]));
  } finally {
    // Allow Chrome's download manager to read the object URL before revoking
    setTimeout(() => URL.revokeObjectURL(blobUrl), 30_000);
  }
}

async function handleExportFormat(format) {
  const dataset = uiState.currentDataset;
  if (!dataset || dataset.messages.length === 0) {
    showToast(t('errorNoMessages'), true);
    return;
  }

  for (const btn of els.formatBtns) btn.disabled = true;

  try {
    const labels = {
      exportedAt: t('printExportedAt'),
      totalMessages: t('printTotalMessages'),
    };

    switch (format) {
      case 'html': {
        const html = exportToHtml(dataset, { labels });
        const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
        await downloadBlob(blob, buildExportFilename(dataset.meta.chatName, 'html'));
        break;
      }
      case 'pdf': {
        const printKey = `print_${Date.now()}`;
        await saveExport(printKey, dataset);
        const viewerUrl = chrome.runtime.getURL(`viewer/print.html?id=${encodeURIComponent(printKey)}`);
        await chrome.tabs.create({ url: viewerUrl });
        showToast(t('toastPdfOpened'));
        break;
      }
      case 'txt': {
        const txt = exportToTxt(dataset);
        const blob = new Blob([txt], { type: 'text/plain;charset=utf-8' });
        await downloadBlob(blob, buildExportFilename(dataset.meta.chatName, 'txt'));
        break;
      }
      case 'csv': {
        const csv = exportToCsv(dataset);
        const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
        await downloadBlob(blob, buildExportFilename(dataset.meta.chatName, 'csv'));
        break;
      }
      case 'json': {
        const json = exportToJson(dataset);
        const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
        await downloadBlob(blob, buildExportFilename(dataset.meta.chatName, 'json'));
        break;
      }
      case 'zip': {
        const zipBytes = await exportToZip(dataset, { labels });
        const blob = new Blob([zipBytes], { type: 'application/zip' });
        await downloadBlob(blob, buildExportFilename(dataset.meta.chatName, 'zip'));
        break;
      }
    }
  } catch (err) {
    showToast(t('errorGeneric', [err?.message || String(err)]), true);
  } finally {
    for (const btn of els.formatBtns) btn.disabled = false;
  }
}

// ---------- Event Handlers ----------

els.btnOpenWa.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'OPEN_WHATSAPP_TAB' });
});

els.btnRefresh.addEventListener('click', async () => {
  await refreshActiveTabStatus();
});

for (const input of [els.speed, els.optMedia, els.optFiles, els.optSystem, els.optOlder]) {
  input.addEventListener('change', saveSettings);
}

els.extractForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!uiState.activeTabId || !uiState.hasOpenChat) {
    await refreshActiveTabStatus();
    if (!uiState.hasOpenChat) return;
  }

  await saveSettings();

  uiState.isExtracting = true;
  uiState.isPaused = false;
  uiState.incomingSessionId = null;
  uiState.incomingMessages = [];

  els.statMessages.textContent = '0';
  els.statMedia.textContent = '0';
  els.statOldest.textContent = '—';
  showProgressUi(true);
  renderStatus('ready', uiState.chatName);

  const response = await sendToTab(uiState.activeTabId, {
    type: 'START_EXTRACTION',
    options: {
      dateFrom: null,
      dateTo: null,
      speed: els.speed.value,
      includeMedia: els.optMedia.checked,
      downloadFiles: els.optFiles.checked,
      includeSystem: els.optSystem.checked,
      autoClickOlder: els.optOlder.checked,
    },
  });

  if (!response?.ok) {
    uiState.isExtracting = false;
    showProgressUi(false);
    showToast(t('errorGeneric', [response?.error || 'Could not connect to WhatsApp Web']), true);
  }
});

els.btnPause.addEventListener('click', async () => {
  if (!uiState.activeTabId || !uiState.isExtracting) return;
  uiState.isPaused = !uiState.isPaused;
  await sendToTab(uiState.activeTabId, {
    type: uiState.isPaused ? 'PAUSE_EXTRACTION' : 'RESUME_EXTRACTION',
  });
  showProgressUi(true);
});

els.btnStopKeep.addEventListener('click', async () => {
  if (!uiState.activeTabId || !uiState.isExtracting) return;
  await sendToTab(uiState.activeTabId, { type: 'STOP_EXTRACTION', keep: true });
});

els.btnCancel.addEventListener('click', async () => {
  if (!uiState.activeTabId || !uiState.isExtracting) return;
  await sendToTab(uiState.activeTabId, { type: 'STOP_EXTRACTION', keep: false });
});

for (const btn of els.formatBtns) {
  btn.addEventListener('click', async () => {
    const format = btn.getAttribute('data-format');
    if (format) await handleExportFormat(format);
  });
}

els.btnClear.addEventListener('click', async () => {
  try {
    await clearAllExports();
    uiState.currentDataset = null;
    els.exportCard.hidden = true;
    showToast(t('toastCleared'));
  } catch (err) {
    showToast(t('errorGeneric', [err?.message || String(err)]), true);
  }
});

// ---------- Runtime Message Listener ----------

chrome.runtime.onMessage.addListener((message) => {
  if (!message || typeof message.type !== 'string') return;

  if (message.type === 'ACTIVE_TAB_CHANGED') {
    refreshActiveTabStatus();
    return;
  }

  if (message.type === 'EXTRACTION_PROGRESS') {
    els.statMessages.textContent = String(message.count ?? 0);
    els.statMedia.textContent = String(message.mediaCount ?? 0);
    els.statOldest.textContent = message.oldestDate || '—';
    uiState.isPaused = message.status === 'paused';
    els.progressHeading.textContent = uiState.isPaused ? t('progressPaused') : t('progressTitle');
    els.btnPause.textContent = uiState.isPaused ? t('resumeBtn') : t('pauseBtn');
    return;
  }

  if (message.type === 'EXTRACTION_CHUNK') {
    if (uiState.incomingSessionId !== message.sessionId) {
      uiState.incomingSessionId = message.sessionId;
      uiState.incomingMessages = [];
    }
    if (Array.isArray(message.messages)) {
      uiState.incomingMessages.push(...message.messages);
    }
    return;
  }

  if (message.type === 'EXTRACTION_COMPLETE') {
    (async () => {
      uiState.isExtracting = false;
      uiState.isPaused = false;
      showProgressUi(false);
      renderStatus('ready', uiState.chatName);

      const messages =
        uiState.incomingSessionId === message.meta?.sessionId ? uiState.incomingMessages : [];

      if (messages.length === 0) {
        showToast(t('errorNoMessages'), true);
        return;
      }

      const dataset = { meta: message.meta, messages };
      try {
        await saveExport(LATEST_CACHE_KEY, dataset);
      } catch (err) {
        console.warn('[ChatVault] Could not cache dataset in IndexedDB:', err);
      }
      
      // Actualizar contadores finales
      els.statMessages.textContent = String(messages.length);
      els.statMedia.textContent = String(message.meta.mediaCount ?? 0);
      els.statOldest.textContent = message.meta.oldestDate || '—';
      
      renderExportCard(dataset);
      showToast(`${t('progressDone')} (${messages.length})`);
    })();
    return;
  }

  if (message.type === 'EXTRACTION_CANCELLED') {
    uiState.isExtracting = false;
    uiState.isPaused = false;
    uiState.incomingMessages = [];
    showProgressUi(false);
    renderStatus('ready', uiState.chatName);
    return;
  }

  if (message.type === 'EXTRACTION_ERROR') {
    uiState.isExtracting = false;
    uiState.isPaused = false;
    showProgressUi(false);
    renderStatus('ready', uiState.chatName);
    showToast(t('errorGeneric', [message.error || 'Unknown error']), true);
  }
});

// ---------- Init ----------

async function init() {
  applyI18n(document);
  await loadSettings();
  await refreshActiveTabStatus();

  try {
    const cached = await getExport(LATEST_CACHE_KEY);
    if (cached && cached.meta && Array.isArray(cached.messages) && cached.messages.length > 0) {
      renderExportCard(cached);
    }
  } catch (err) {
    console.warn('[ChatVault] Failed to read cached export:', err);
  }
}

init();
