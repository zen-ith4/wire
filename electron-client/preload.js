'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// ---------------------------------------------------------------------------
// Bundled mode: expose the server endpoint chosen on the connect screen.
//
// The value comes from main (process.argv additionalArguments set when the
// window is created), never from the page, the URL or storage. It is frozen
// and exposed through contextBridge, so the page cannot replace or mutate it.
// It exists before any page script runs (preload executes first).
// ---------------------------------------------------------------------------
const WIRE_HOST_ARG_PREFIX = '--wire-server-endpoint=';
const wireHostArg = (process.argv || []).find((a) => a.startsWith(WIRE_HOST_ARG_PREFIX));
if (wireHostArg && window.location.protocol === 'wire-bundled:') {
  const serverEndpoint = wireHostArg.slice(WIRE_HOST_ARG_PREFIX.length);
  const e2eEnabled = (process.argv || []).includes('--wire-e2e');
  contextBridge.exposeInMainWorld(
    'wireHost',
    Object.freeze({
      serverEndpoint,
      // E2E-only network diagnostic (roadmap 10.2 live suite). Never exposed
      // in a packaged build: main only passes --wire-e2e when WIRE_E2E=1 and
      // the app is unpackaged, and the IPC handler re-checks both.
      ...(e2eEnabled
        ? {
            e2eProbeUrl: (url, serverOrigin) =>
              ipcRenderer.invoke('e2e:probe-url', url, serverOrigin),
          }
        : {}),
    })
  );
}

// Only expose the connect-screen API when we're actually on the local
// connect.html page (file:// protocol). If this preload script ever
// runs alongside the remote website (it doesn't, by design — see
// main.js's per-window preload wiring — but this is a defense-in-depth
// check), the remote page gets no privileged API at all.
if (window.location.protocol === 'file:') {
const e2eEnabled = (process.argv || []).includes('--wire-e2e');
contextBridge.exposeInMainWorld('wireClient', Object.freeze({
getSavedServer: () => ipcRenderer.invoke('server:get-saved'),
getClientMode: () => ipcRenderer.invoke('server:client-mode'),
forgetServer: () => ipcRenderer.invoke('server:forget'),
eraseLocalData: (host) => ipcRenderer.invoke('server:erase-local-data', host),
connect: (address, fingerprint) => ipcRenderer.invoke('server:connect', address, fingerprint),
// Roadmap 10.3: client-side, strict parsing of the SINGLE connect input, for
// the summary/invite hint only - main.js parses again and is authoritative.
// Sandboxed preload: the parser/formatter live in main (one shared
// implementation, `electron-client/connection-string.js`) and are reached over
// synchronous IPC so the connect screen can keep rendering synchronously.
parseConnectionInput: (raw) => ipcRenderer.sendSync('connection:parse', raw),
formatReadableFingerprint: (pin) => ipcRenderer.sendSync('connection:format-fingerprint', pin),
// E2E-only network diagnostic (roadmap 10.2 live suite). The main process
// re-checks WIRE_E2E + bundled mode + the caller being the local connect
// screen; the bridge is only exposed when main passed --wire-e2e, which never
// happens in a packaged build.
...(e2eEnabled
  ? {
      e2eProbeUrl: (url, serverOrigin) =>
        ipcRenderer.invoke('e2e:probe-url', url, serverOrigin),
    }
  : {}),
}));
} else {
// The remote Wire server's own pages (loaded via loadURL in main.js).
// A narrow, origin-scoped API used only to cache the E2EE identity's
// derived unlock key (never the account password, never the raw
// private key - see the site's identity.js) so "Remember me on this
// device" can skip the password prompt on the next launch.
//
// Backed by Electron's OS-level safeStorage in the main process.
// main.js independently re-derives the caller's real origin from
// its own WebContents on every call, so this page can only ever
// read/write the cache entry for the server it is actually loaded
// from right now, regardless of what origin string it passes in.

let dmNotificationClickHandler = null;
let updateAvailableHandler = null;

contextBridge.exposeInMainWorld('electronAPI', {
isElectron: true,

storeIdentityUnlockKey: (origin, userId, unlockKey) =>
  ipcRenderer.invoke(
    'identity:store-unlock-key',
    origin,
    userId,
    unlockKey
  ),

getIdentityUnlockKey: (origin, userId) =>
  ipcRenderer.invoke(
    'identity:get-unlock-key',
    origin,
    userId
  ),

clearIdentityUnlockKey: (origin, userId) =>
  ipcRenderer.invoke(
    'identity:clear-unlock-key',
    origin,
    userId
  ),

// Secret Key storage (ROADMAP 13.3a, bundled mode only). main.js independently
// verifies the caller is the bundled app's top frame and that the origin
// matches the connected server; remote-server pages and the connect screen are
// refused there. Never reached by the web client in server-loaded mode.
storeSecretKey: (origin, username, secretKey) =>
  ipcRenderer.invoke(
    'identity:store-secret-key',
    origin,
    username,
    secretKey
  ),

getSecretKey: (origin, username) =>
  ipcRenderer.invoke(
    'identity:get-secret-key',
    origin,
    username
  ),

clearSecretKey: (origin, username) =>
  ipcRenderer.invoke(
    'identity:clear-secret-key',
    origin,
    username
  ),

// Local device rendering preference — see main.js. Not per-origin or
// per-account, so (unlike the identity-key methods above) there's no
// origin argument to verify.
getHardwareAcceleration: () =>
  ipcRenderer.invoke('app:hardware-acceleration:get'),

setHardwareAcceleration: (enabled) =>
  ipcRenderer.invoke('app:hardware-acceleration:set', enabled),

relaunchApp: () =>
  ipcRenderer.invoke('app:relaunch'),

// Sends the user back to the existing "Connect to Server" screen
// (renderer/connect.html) so they can change servers — the Login
// screen only shows the current one and delegates the actual
// change to that existing flow.
showConnectScreen: () =>
  ipcRenderer.invoke('server:show-connect-screen'),

// App update notifications.
//
// main.js checks /api/version after connecting to a server and emits
// 'app-update:available' when the server version is newer than the
// installed Electron client version.
//
// The callback is stored locally instead of exposing ipcRenderer
// directly to the remote website.
onUpdateAvailable: (handler) => {
  updateAvailableHandler =
    typeof handler === 'function' ? handler : null;
},

// DM + group notifications — see main.js's 'dm-notification:show'
// handler (the channel name predates group notifications; the payload's
// conversationType says which conversation it is) and
// notifications/notification-manager.js's dispatchToElectron().
// Fire-and-forget: the main process shows a real Notification and
// reports clicks back over the single 'dm-notification:clicked'
// channel below.
showDmNotification: (payload) =>
  ipcRenderer.send('dm-notification:show', payload),

// Registers the page's click handler. ipcRenderer.on() itself is
// only ever called once below, at preload module scope (preload
// re-runs once per page load, same as the rest of this file) — so
// calling this again just swaps which callback that one listener
// forwards to, and never accumulates listeners on a re-render.
onDmNotificationClicked: (handler) => {
  dmNotificationClickHandler =
    typeof handler === 'function' ? handler : null;
},

});

ipcRenderer.on('dm-notification:clicked', (event, payload) => {
if (dmNotificationClickHandler) {
dmNotificationClickHandler(payload);
}
});

ipcRenderer.on('app-update:available', (event, payload) => {
if (updateAvailableHandler) {
updateAvailableHandler(payload);
}
});
}
