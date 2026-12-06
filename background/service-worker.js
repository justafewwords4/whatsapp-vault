/**
 * ChatVault — Manifest V3 Service Worker
 *
 * Stateless event-driven background worker:
 * - Configures side panel to open when clicking the toolbar action icon
 * - Ensures content script is injected on already-open WhatsApp Web tabs
 * - Handles safe local downloads when requested by extension pages
 */

const WHATSAPP_ORIGIN = 'https://web.whatsapp.com';

async function isOnWhatsAppWeb(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    return Boolean(tab?.url?.startsWith(WHATSAPP_ORIGIN));
  } catch {
    return false;
  }
}

async function configureSidePanelBehavior(tabId) {
  const onWa = await isOnWhatsAppWeb(tabId);
  try {
    // Global behavior: clicking the toolbar icon opens the panel only on WhatsApp.
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: onWa });

    if (!onWa && tabId != null) {
      // Off WhatsApp: close the global panel for the window containing this tab.
      // close({ tabId }) rejects when the panel is global, so use windowId instead.
      try {
        const tab = await chrome.tabs.get(tabId);
        if (tab?.windowId != null) {
          await chrome.sidePanel.close({ windowId: tab.windowId });
        }
      } catch (err) {
        console.warn('[ChatVault SW] Failed to close side panel:', err);
      }
    }
  } catch (err) {
    console.error('[ChatVault SW] Failed to set side panel behavior/options:', err);
  }
}

// Configure immediately on worker startup using the current active tab
(async () => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    await configureSidePanelBehavior(tab?.id ?? null);
  } catch {
    // No active tab yet; ignore cleanly
  }
})();

chrome.runtime.onInstalled.addListener(async (details) => {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    await configureSidePanelBehavior(tab?.id ?? null);
  } catch {
    // No active tab yet; ignore cleanly
  }

  if (details.reason === 'install') {
    await chrome.storage.local.set({
      settings: {
        speed: 'normal',
        includeMedia: true,
        downloadFiles: true,
        includeSystem: false,
        autoClickOlder: true,
      },
    });
  }
});

// Keep panel behavior aligned with the active tab; notify the open panel
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    await configureSidePanelBehavior(tabId);
    await chrome.runtime.sendMessage({ type: 'ACTIVE_TAB_CHANGED', tabId });
  } catch {
    // Side panel is not open; ignore cleanly
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete' && !changeInfo.url) return;
  if (!tab.active) return;

  try {
    await configureSidePanelBehavior(tabId);
    await chrome.runtime.sendMessage({
      type: 'ACTIVE_TAB_CHANGED',
      tabId,
      url: tab.url || '',
    });
  } catch {
    // Side panel is not open; ignore cleanly
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return;

  if (message.type === 'ENSURE_CONTENT_SCRIPT') {
    (async () => {
      try {
        const { tabId } = message;
        if (!tabId) {
          sendResponse({ ok: false, error: 'Missing tabId' });
          return;
        }
        const tab = await chrome.tabs.get(tabId);
        if (!tab?.url?.startsWith(WHATSAPP_ORIGIN)) {
          sendResponse({ ok: false, error: 'Tab is not WhatsApp Web' });
          return;
        }
        await chrome.scripting.executeScript({
          target: { tabId },
          files: ['content/media-hook.js'],
          world: 'MAIN',
        });
        await chrome.scripting.executeScript({
          target: { tabId },
          files: ['content/content.js'],
        });
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }

  if (message.type === 'OPEN_WHATSAPP_TAB') {
    (async () => {
      try {
        const existing = await chrome.tabs.query({ url: `${WHATSAPP_ORIGIN}/*` });
        if (existing.length > 0) {
          const target = existing[0];
          await chrome.tabs.update(target.id, { active: true });
          if (target.windowId !== undefined) {
            await chrome.windows.update(target.windowId, { focused: true });
          }
          sendResponse({ ok: true, tabId: target.id });
        } else {
          const created = await chrome.tabs.create({ url: WHATSAPP_ORIGIN });
          sendResponse({ ok: true, tabId: created.id });
        }
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }
});
