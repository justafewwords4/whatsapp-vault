/**
 * ChatVault — Manifest V3 Service Worker
 *
 * Stateless event-driven background worker:
 * - Configures side panel to open when clicking the toolbar action icon
 * - Ensures content script is injected on already-open WhatsApp Web tabs
 * - Handles safe local downloads when requested by extension pages
 */

const WHATSAPP_ORIGIN = 'https://web.whatsapp.com';

async function configureSidePanelBehavior() {
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  } catch (err) {
    console.error('[ChatVault SW] Failed to set side panel behavior:', err);
  }
}

// Configure immediately on worker startup and on install/update
configureSidePanelBehavior();

chrome.runtime.onInstalled.addListener(async (details) => {
  await configureSidePanelBehavior();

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

// Notify open side panel when the user switches or updates tabs
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    await chrome.runtime.sendMessage({ type: 'ACTIVE_TAB_CHANGED', tabId });
  } catch {
    // Side panel is not open; ignore cleanly
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete' && !changeInfo.url) return;
  if (!tab.active) return;

  try {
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
