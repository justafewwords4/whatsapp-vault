# Agent Instructions — ChatVault

## Context
ChatVault is a Chrome (MV3) extension that exports WhatsApp Web chats locally.
The deactivation feature protects the user from using the extension on tabs where it makes no sense.

## Expensive decisions
- The toolbar icon action is the only entry point of the extension; if deactivated outside WhatsApp Web, the icon stops being a viable entry and the extension becomes effectively non-viable on other sites.
- The side panel is the only control surface; if hidden outside WhatsApp Web, the only interaction surface is lost.

## Backlog (clarified behavior: the application must not open and must automatically close when on a URL different from WhatsApp)
1. [DONE] As a user, I want the application to not be available when my tab is outside https://web.whatsapp.com, so that it only works on WhatsApp.
2. [DONE] As a user, I want the application to automatically close when my tab is outside https://web.whatsapp.com, so that it doesn't linger on other sites.

## Stack
- Platform: Chrome MV3 extension.
- Control surface: side panel (`chrome.sidePanel` API).
- Permissions used: `sidePanel`, `tabs`, `storage`, `scripting`, `downloads`.
- Host permission: `https://web.whatsapp.com/*`.
- Files: `manifest.json`, `background/service-worker.js`, `sidepanel/sidepanel.js`, `sidepanel/sidepanel.html`, `_locales/en/messages.json`, `_locales/es/messages.json`.