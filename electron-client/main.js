'use strict';

/**
 * Wire Desktop Client — Electron main process.
 *
 * This process contains NO backend/server logic. It is a thin, secure
 * shell that:
 *   1. Shows a "choose your server" screen on first launch.
 *   2. Remembers the chosen server address for next time.
 *   3. Loads the existing website straight from that remote server.
 *
 * The backend (server.js, Express, Socket.IO, the database, etc.) is
 * never bundled, imported, or started here.
 */

const { app, BrowserWindow, ipcMain, net, shell, Menu, safeStorage, Notification, session, protocol } = require('electron');
const path = require('path');
const fs = require('fs');
const {
  isAllowedExternalScheme,
  originKey,
  isAllowedAddress,
  normalizeServerAddress: normalizeAddressPolicy,
  buildRequestOptions,
  onRedirect,
  connectScreenPathname,
  isConnectScreenUrl,
  senderIsTrusted,
  isPermissionAllowed,
  isUnprotectedStorageBackend,
} = require('./security-policy');
const {
  createUnlockKeyHandlers,
} = require('./identity-unlock-keys');
const { buildCsp } = require('./csp');
const { validateServerEndpoint } = require('./server-endpoint');
const {
  partitionNameForServer,
  configureServerSession,
  getServerSession,
  clearSessionRegistry,
} = require('./server-session.js');

// ---------------------------------------------------------------------------
// Bundled mode (opt-in)
//
// Bundled mode is on ONLY when the app is started with the explicit switch
// --wire-bundled-client. Without it the app behaves exactly as the current
// server-loaded client. The endpoint is never taken from the page, the URL or
// storage: it is the connect screen's validated choice, re-validated here.
// ---------------------------------------------------------------------------
const BUNDLED_MODE = process.argv.includes('--wire-bundled-client');
const BUNDLED_APP_URL = 'wire-bundled://app/index.html';
const WIRE_HOST_ARG_PREFIX = '--wire-server-endpoint=';

// ---------------------------------------------------------------------------
// E2E diagnostics
//
// Off in production. Never available in a packaged build, and never logs a
// full URL: only the scheme and the normalized origin, which is all the
// harness needs to prove which URL reached a handler.
// ---------------------------------------------------------------------------

function e2eLoggingEnabled() {
  return process.env.WIRE_E2E === '1' && !app.isPackaged;
}

function describeUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return 'scheme=' + u.protocol.replace(':', '') + ' origin=' + originKey(rawUrl);
  } catch {
    return 'scheme=invalid origin=invalid';
  }
}

function describeOrigin(rawUrl) {
  try {
    return originKey(rawUrl);
  } catch {
    return 'invalid';
  }
}

function e2eLog(line) {
  if (e2eLoggingEnabled()) console.log('[e2e] ' + line);
}

// ---------------------------------------------------------------------------
// Persisted config (just the server address — nothing else)
// ---------------------------------------------------------------------------

const CONFIG_PATH = path.join(app.getPath('userData'), 'server-config.json');

function loadConfig() {
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    return typeof parsed.serverUrl === 'string' ? parsed : { serverUrl: null };
  } catch (e) {
    return { serverUrl: null };
  }
}

function saveConfig(serverUrl) {
  try {
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    fs.writeFileSync(CONFIG_PATH, JSON.stringify({ serverUrl }, null, 2), 'utf-8');
  } catch (e) {
    console.error('Failed to save server config:', e);
  }
}

function clearConfig() {
  try {
    fs.rmSync(CONFIG_PATH, { force: true });
  } catch (e) {
    // ignore
  }
}

// ---------------------------------------------------------------------------
// Persisted app settings (device-level, not tied to any server/account —
// currently just the Hardware Acceleration preference). Kept in a separate
// file from server-config.json since it's conceptually unrelated (a chosen
// server vs. a local rendering preference) and read very early, before
// `app.whenReady()`.
// ---------------------------------------------------------------------------

const APP_SETTINGS_PATH = path.join(app.getPath('userData'), 'app-settings.json');

const DEFAULT_APP_SETTINGS = { hardwareAccelerationEnabled: true };

function loadAppSettings() {
  try {
    const raw = fs.readFileSync(APP_SETTINGS_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    return {
      hardwareAccelerationEnabled:
        typeof parsed.hardwareAccelerationEnabled === 'boolean'
          ? parsed.hardwareAccelerationEnabled
          : DEFAULT_APP_SETTINGS.hardwareAccelerationEnabled,
    };
  } catch (e) {
    return { ...DEFAULT_APP_SETTINGS };
  }
}

function saveAppSettings(settings) {
  try {
    fs.mkdirSync(path.dirname(APP_SETTINGS_PATH), { recursive: true });
    fs.writeFileSync(APP_SETTINGS_PATH, JSON.stringify(settings, null, 2), 'utf-8');
  } catch (e) {
    console.error('Failed to save app settings:', e);
  }
}

// Hardware acceleration can only be toggled by calling
// app.disableHardwareAcceleration() before the app is ready — it cannot be
// changed at runtime on a window that's already open. So: read the saved
// preference now, at module load (well before app.whenReady() below), and
// apply it immediately. A change made later from the renderer (see the
// 'app:hardware-acceleration:set' handler further down) is written to disk
// right away but only takes effect the *next* time the app launches, which
// is why that handler also offers to relaunch the app immediately.
const initialAppSettings = loadAppSettings();
if (!initialAppSettings.hardwareAccelerationEnabled) {
  app.disableHardwareAcceleration();
}

// ---------------------------------------------------------------------------
// Address normalization / validation
// ---------------------------------------------------------------------------

/**
 * Accepts things like:
 *   192.168.1.100:3000
 *   http://192.168.1.100:3000
 *   https://example.com
 *   example.com
 * Returns a clean origin string, e.g. "http://192.168.1.100:3000".
 * Throws with a user-friendly message if the input is invalid.
 */
function normalizeServerAddress(rawInput) {
  return normalizeAddressPolicy(rawInput, app.isPackaged);
}

/**
 * Hand URLs to the OS browser only when the scheme is http: or https:,
 * with safe URL parsing. Every other scheme (file:, smb:, ms-*,
 * custom app protocols, javascript:, data:, blob:, ...) is denied.
 */
function openExternalSafely(rawUrl) {
  if (!isAllowedExternalScheme(rawUrl)) return;
  e2eLog('open-external ' + describeUrl(rawUrl));
  try {
    shell.openExternal(new URL(rawUrl).toString());
  } catch {
    // ignore: URL already validated by isAllowedExternalScheme
  }
}

/**
 * Confirms there is a live HTTP server at `serverUrl`. Resolves on any
 * HTTP response (even 401/403/404 — that still proves a server is
 * there); rejects on network failure or timeout.
 */
function testServerReachable(serverUrl, timeoutMs = 7000) {
  return new Promise((resolve, reject) => {
    let settled = false;

    const request = net.request(buildRequestOptions(serverUrl, '/'));

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      request.abort();
      reject(new Error('Connection timed out. Check the address and that the server is running.'));
    }, timeoutMs);

    // Electron 45 redirect event args: (statusCode, method, redirectUrl,
    // responseHeaders). Use request.followRedirect() / request.abort()
    // synchronously. During first connect currentServerOrigin is null, so
    // validate redirects against the serverUrl being requested.
    request.on('redirect', (statusCode, method, redirectUrl, responseHeaders) => {
      const decision = onRedirect(redirectUrl, serverUrl, app.isPackaged);
      if (decision.follow) {
        request.followRedirect();
      } else {
        request.abort();
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(
            new Error(
              `Server redirected to a disallowed address (${decision.reason}). Please enter the final address directly.`
            )
          );
        }
      }
    });

    request.on('response', (response) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Drain the response body; we don't need it.
      response.on('data', () => {});
      response.on('end', () => resolve(true));
      response.on('error', () => resolve(true)); // headers arrived, good enough
    });

    request.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error('Could not reach that server. Check the address and your network connection.'));
    });

    request.end();
  });
}

/**
 * Checks whether the connected server has a newer Wire version.
 *
 * This is intentionally non-fatal: a failed version check must never
 * prevent the app from connecting to the server.
 */
function checkServerVersion(serverUrl) {
  return new Promise((resolve) => {
    let settled = false;

    const request = net.request(buildRequestOptions(serverUrl, '/api/version'));

    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const timer = setTimeout(() => {
      request.abort();
      finish(null);
    }, 5000);

    // Electron 45 redirect event args: (statusCode, method, redirectUrl,
    // responseHeaders). Use request.followRedirect() / request.abort()
    // synchronously. During first connect currentServerOrigin is null, so
    // validate redirects against the serverUrl being requested.
    request.on('redirect', (statusCode, method, redirectUrl, responseHeaders) => {
      const decision = onRedirect(redirectUrl, serverUrl, app.isPackaged);
      if (decision.follow) {
        request.followRedirect();
      } else {
        request.abort();
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          finish(null);
        }
      }
    });

    request.on('response', (response) => {
      let body = '';

      response.on('data', (chunk) => {
        body += chunk.toString();
      });

      response.on('end', () => {
        clearTimeout(timer);

        if (response.statusCode !== 200) {
          finish(null);
          return;
        }

        try {
          const data = JSON.parse(body);

          if (typeof data.version !== 'string' || !data.version) {
            finish(null);
            return;
          }

          finish(data.version);
        } catch {
          finish(null);
        }
      });

      response.on('error', () => {
        clearTimeout(timer);
        finish(null);
      });
    });

    request.on('error', () => {
      clearTimeout(timer);
      finish(null);
    });

    request.end();
  });
}

function isNewerVersion(serverVersion, clientVersion) {
  const parse = (version) => {
    const match = String(version).trim().match(/^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/);

    if (!match) return null;

    return [
      Number(match[1]),
      Number(match[2]),
      Number(match[3]),
    ];
  };

  const server = parse(serverVersion);
  const client = parse(clientVersion);

  if (!server || !client) return false;

  for (let i = 0; i < 3; i++) {
    if (server[i] > client[i]) return true;
    if (server[i] < client[i]) return false;
  }

  return false;
}

// ---------------------------------------------------------------------------
// Window management
// ---------------------------------------------------------------------------

let mainWindow = null;

// Explicit window icon so the app never falls back to the default
// Electron icon — matters most on Linux (taskbar/alt-tab) and in
// `npm start` dev mode on any platform, since packaged Windows/Linux
// builds also get their icon "baked in" separately via the
// build.win.icon / build.linux.icon settings in package.json.
const APP_ICON_PATH = path.join(__dirname, 'build', 'icon.png');

function createMainWindow({ additionalArguments, autoConnect = true, partition } = {}) {
  const webPreferences = {
    // --- Secure Electron settings ---
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    webviewTag: false,
    preload: path.join(__dirname, 'preload.js'),
  };
  if (additionalArguments) {
    // Bundled mode: the endpoint reaches the preload through argv, set by
    // main when the window is created (never from the page/URL/storage).
    webPreferences.additionalArguments = additionalArguments;
  }
  if (partition) {
    webPreferences.partition = partition;
  }

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 760,
    minHeight: 560,
    show: false,
    backgroundColor: '#060608',
    autoHideMenuBar: true,
    icon: APP_ICON_PATH,
    webPreferences,
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());

  // Any content trying to open a new window/tab (target=_blank, window.open,
  // OAuth-style popups, etc.) is always denied in-app. Only http:/https:
  // URLs are handed to the user's OS browser via openExternalSafely.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    e2eLog('window-open ' + describeUrl(url));
    openExternalSafely(url);
    return { action: 'deny' };
  });

  // Block in-app navigation to anywhere except the current server origin
  // and the exact connect screen. Invalid URLs are blocked. Redirects are
  // handled separately by will-redirect (see below).
  // For custom schemes (wire-bundled://) URL.origin is the string "null",
  // so compare protocol + host instead.

  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isAllowedNavigationUrl(targetUrl, currentServerOrigin)) {
      event.preventDefault();
    }
  });

  // Block server-driven HTTP redirects to any origin other than the
  // configured server, and any redirect that violates the HTTPS rule.
  mainWindow.webContents.on('will-redirect', (event, targetUrl) => {
    try {
      const target = new URL(targetUrl);
      const isCurrentServer = currentServerOrigin && target.origin === currentServerOrigin;
      if (!isCurrentServer || !isAllowedAddress(target, app.isPackaged)) {
        event.preventDefault();
      }
    } catch {
      event.preventDefault();
    }
  });

  // If the remote site fails to load (server went down, wrong address,
  // network dropped, etc.) bounce back to the connect screen with an
  // explanation instead of showing Chromium's raw error page.
  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame) return;
    if (errorCode === -3) return; // ERR_ABORTED — usually just a cancelled/redirected nav, ignore
    if (validatedURL.startsWith('file://')) return; // failure loading the connect screen itself

    showConnectScreen({
      autoAttempt: false,
      errorMessage: 'Lost connection to the server. Please check the address and try again.',
    });
  });

  if (autoConnect) {
    showConnectScreen({ autoAttempt: true });
  }

  buildAppMenu();
}

// Register wire-bundled:// as a privileged scheme (must be before app.ready).
try {
  protocol.registerSchemesAsPrivileged([
    { scheme: 'wire-bundled', privileges: { secure: true, standard: true, supportFetchAPI: true, corsEnabled: true } },
  ]);
} catch (e) {
  // Already registered or not available in test environment
}

let currentServerOrigin = null;

// Determine whether a URL is allowed to be navigated to in-process.
// For custom schemes (wire-bundled://) URL.origin is the string "null",
// so compare protocol + host instead.
function isAllowedNavigationUrl(targetUrl, serverOrigin) {
  try {
    const target = new URL(targetUrl);
    const isConnectScreen = isConnectScreenUrl(targetUrl, CONNECT_SCREEN_PATHNAME);
    const targetOriginKey = target.origin === 'null'
      ? target.protocol + '//' + target.host
      : target.origin;
    const isCurrentServer = serverOrigin && targetOriginKey === serverOrigin;
    const isBundledApp = target.protocol === 'wire-bundled:' && target.host === 'app';
    return isConnectScreen || isCurrentServer || isBundledApp;
  } catch {
    return false;
  }
}

const CONNECT_SCREEN_PATHNAME = connectScreenPathname(
  path.join(__dirname, 'renderer', 'connect.html')
);

function showConnectScreen({ autoAttempt, errorMessage } = {}) {
  const query = {};
  if (autoAttempt) query.auto = '1';
  if (errorMessage) query.error = errorMessage;

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'connect.html'), { query });
}

async function loadRemoteServer(serverUrl) {
  currentServerOrigin = serverUrl;
  mainWindow.loadURL(serverUrl);

  const serverVersion = await checkServerVersion(serverUrl);
  if (!serverVersion) return;

  const clientVersion = app.getVersion();

  if (isNewerVersion(serverVersion, clientVersion)) {
    console.log(
      `New Wire version available: ${serverVersion} (current: ${clientVersion})`
    );

    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('app-update:available', {
        currentVersion: clientVersion,
        serverVersion,
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Bundled mode (opt-in, --wire-bundled-client)
// ---------------------------------------------------------------------------

/** Visible, blocking error: never load the bundled app after a failure. */
function showBundledError(message) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.loadFile(path.join(__dirname, 'renderer', 'connect.html'), {
      query: { error: message },
    });
  }
}

/** The app origin trusted in bundled mode (design §10.1). */
const BUNDLED_APP_ORIGIN = 'wire-bundled://app';

/** The bundled origin to pass to trust/permission helpers (bundled mode only). */
function bundledAppOrigin() {
  return BUNDLED_MODE ? BUNDLED_APP_ORIGIN : undefined;
}

/**
 * (Re)create the bundled window for `endpoint`: new partition, new CSP,
 * no trace of the previous server.
 */
async function startBundledWindow(endpoint) {
  currentServerOrigin = endpoint;

  // Create the partition for this server.
  const partition = partitionNameForServer(endpoint);
  const ses = session.fromPartition(partition);

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.close();
  }
  mainWindow = null;

  createMainWindow({
    additionalArguments: [WIRE_HOST_ARG_PREFIX + endpoint],
    autoConnect: false,
    partition,
  });

  // Configure the session for this server (protocol handler, CSP, permissions).
  try {
    configureServerSession(ses, endpoint, app.isPackaged);
  } catch (err) {
    showBundledError('Could not configure server session: ' + err.message);
    return;
  }

  mainWindow.loadURL(BUNDLED_APP_URL);

  // Non-fatal version notice, same as server-loaded mode.
  const serverVersion = await checkServerVersion(endpoint);
  if (!serverVersion) return;
  const clientVersion = app.getVersion();
  if (isNewerVersion(serverVersion, clientVersion) && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('app-update:available', {
      currentVersion: clientVersion,
      serverVersion,
    });
  }
}

async function startBundledMode({ endpoint: explicitEndpoint } = {}) {
  let endpoint = explicitEndpoint;

  if (!endpoint) {
    const { serverUrl } = loadConfig();
    try {
      endpoint = validateServerEndpoint(serverUrl, { isPackaged: app.isPackaged });
    } catch (err) {
      // No/invalid saved endpoint: show the connect screen with the reason.
      createMainWindow({ autoConnect: false });
      showConnectScreen({ autoAttempt: false, errorMessage: err.message });
      return;
    }
  }

  await startBundledWindow(endpoint);
}

function buildAppMenu() {
  const template = [
    {
      label: 'Server',
      submenu: [
        {
          label: 'Change Server…',
          accelerator: 'CmdOrCtrl+Shift+S',
          click: () => showConnectScreen({ autoAttempt: false }),
        },
        {
          label: 'Reload',
          accelerator: 'CmdOrCtrl+R',
          click: () => mainWindow && mainWindow.reload(),
        },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'toggleDevTools' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { role: 'togglefullscreen' },
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------------------------------------------------------------------------
// E2EE "Remember me on this device" — cached unlock key
//
// Stores only the PBKDF2-derived AES unlock key (base64), never the
// account password and never the raw private key (see the website's
// identity.js). Encrypted at rest with Electron's safeStorage, which
// defers to the OS's own secret storage (Keychain on macOS, DPAPI on
// Windows, libsecret/kwallet on Linux). Scoped per (origin, userId)
// so multiple accounts/servers on this install never collide.
//
// Every handler independently re-derives the calling page's real
// origin from the WebContents that sent the IPC message (never trusts
// a caller-supplied origin string alone), so a compromised or
// malicious page can only ever read/write the cache entry for the
// server it is actually currently loaded from.
// ---------------------------------------------------------------------------

const UNLOCK_KEYS_PATH = path.join(app.getPath('userData'), 'identity-unlock-keys.json');

function loadUnlockKeyStore() {
  try {
    const raw = fs.readFileSync(UNLOCK_KEYS_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (e) {
    return {};
  }
}

function saveUnlockKeyStore(store) {
  fs.mkdirSync(path.dirname(UNLOCK_KEYS_PATH), { recursive: true });
  fs.writeFileSync(UNLOCK_KEYS_PATH, JSON.stringify(store), 'utf-8');
}

// Linux only: safeStorage.getSelectedStorageBackend() reports which secret
// store Electron picked. `basic_text` means Chromium's public hardcoded
// password, and `unknown` means it could not tell — both are "no keyring".
function selectedStorageBackend() {
  if (process.platform !== 'linux') return null;
  try {
    return safeStorage.getSelectedStorageBackend();
  } catch {
    return 'unknown';
  }
}

function hasUnprotectedStorage() {
  return isUnprotectedStorageBackend(process.platform, selectedStorageBackend());
}

// The real handler logic lives in identity-unlock-keys.js, which takes every
// piece of Electron/filesystem state as an argument so it can be exercised by
// unit tests. main.js wires in the real values here.
const unlockKeyHandlers = createUnlockKeyHandlers({
  safeStorage,
  platform: process.platform,
  loadStore: loadUnlockKeyStore,
  saveStore: saveUnlockKeyStore,
  getStoreOrigin: () => currentServerOrigin,
  isTrustedSender: (event) => senderIsTrusted(event, [currentServerOrigin].filter(Boolean), CONNECT_SCREEN_PATHNAME, bundledAppOrigin()),
  hasUnprotectedStorage,
});

ipcMain.handle('identity:store-unlock-key', async (event, claimedOrigin, userId, unlockKey) => {
  return unlockKeyHandlers.storeUnlockKey(event, claimedOrigin, userId, unlockKey);
});

ipcMain.handle('identity:get-unlock-key', async (event, claimedOrigin, userId) => {
  return unlockKeyHandlers.getUnlockKey(event, claimedOrigin, userId);
});

ipcMain.handle('identity:clear-unlock-key', async (event, claimedOrigin, userId) => {
  return unlockKeyHandlers.clearUnlockKey(event, claimedOrigin, userId);
});


// ---------------------------------------------------------------------------
// IPC — Hardware Acceleration setting
//
// Exposed to the remote site's Settings page (see preload.js's
// `electronAPI` branch), same as the identity-unlock-key handlers above.
// Only the connected server's frame may read/write this local preference.
ipcMain.handle('app:hardware-acceleration:get', (event) => {
  if (!senderIsTrusted(event, [currentServerOrigin].filter(Boolean), CONNECT_SCREEN_PATHNAME, bundledAppOrigin())) {
    return undefined;
  }
  return loadAppSettings().hardwareAccelerationEnabled;
});

ipcMain.handle('app:hardware-acceleration:set', (event, enabled) => {
  if (!senderIsTrusted(event, [currentServerOrigin].filter(Boolean), CONNECT_SCREEN_PATHNAME, bundledAppOrigin())) {
    return { success: false, error: 'Origin mismatch' };
  }
  const value = enabled !== false;
  saveAppSettings({ hardwareAccelerationEnabled: value });
  // Takes effect on next launch (see the disableHardwareAcceleration() call
  // above) — the renderer prompts the user to relaunch now.
  return { success: true, enabled: value };
});

ipcMain.handle('app:relaunch', (event) => {
  if (!senderIsTrusted(event, [currentServerOrigin].filter(Boolean), CONNECT_SCREEN_PATHNAME, bundledAppOrigin())) {
    return false;
  }
  app.relaunch();
  app.exit(0);
});

// ---------------------------------------------------------------------------
// IPC — "Change server" from the remote site's Login screen
//
// Hands off to the existing connect screen/flow (address entry,
// validation, persistence, auto-reconnect) rather than duplicating any
// of that here. Exposed to the remote site (see preload.js's
// `electronAPI` branch) alongside the other non-sensitive app controls
// above.
// ---------------------------------------------------------------------------

ipcMain.handle('server:show-connect-screen', (event) => {
  if (!senderIsTrusted(event, [currentServerOrigin].filter(Boolean), CONNECT_SCREEN_PATHNAME, bundledAppOrigin())) {
    return false;
  }
  showConnectScreen({ autoAttempt: false });
  return true;
});

// ---------------------------------------------------------------------------
// IPC — DM notifications
//
// Renderer → main: 'dm-notification:show'. The renderer (the remote
// Wire site's own notifications/notification-manager.js) has already
// decided this DM should notify — see that file's shouldNotifyDM() —
// this handler only ever displays what it's told and reports a click
// back. Registered once here at module load, not per-window/per-load,
// so a renderer reload can never register a second listener.
//
// Main → renderer: 'dm-notification:clicked', delivered only to the
// window whose notification was actually clicked.
// ---------------------------------------------------------------------------

function isPlainString(value) {
  return typeof value === 'string' && value.length > 0;
}

ipcMain.on('dm-notification:show', (event, payload) => {
  // Only the connected server's frame may trigger a desktop notification.
  // Notifications are created in the main process via Electron's native
  // Notification API; the renderer's Web Notification path is denied by
  // the permission handler (§6 D6) and is not used by Electron.
  if (
    !senderIsTrusted(event, [currentServerOrigin].filter(Boolean), CONNECT_SCREEN_PATHNAME, bundledAppOrigin())
  ) return;
  if (!payload || typeof payload !== 'object') return;

  const { conversationId, senderName, preview } = payload;

  if (!Number.isInteger(conversationId)) return;

  // The trusted sender and a valid payload passed validation. Record that
  // separately from whether this machine can actually display a notification,
  // so the E2E can prove the IPC trust decision even without a daemon.
  e2eLog('dm-notification-accepted');

  if (!Notification.isSupported()) {
    e2eLog('dm-notification-unsupported');
    return;
  }

  let notification;
  try {
    notification = new Notification({
      title: isPlainString(senderName) ? senderName : 'New message',
      body: isPlainString(preview) ? preview : '',
      icon: APP_ICON_PATH,
      silent: false,
    });
  } catch (err) {
    e2eLog('dm-notification-failed ' + (err && err.message ? err.message : 'constructor error'));
    return;
  }

  e2eLog('dm-notification-created');

  notification.on('failed', (event, error) => {
    e2eLog('dm-notification-failed ' + (error || 'notification failed'));
  });

  notification.on('click', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();

    // Only enough to route the click — see notifications/web-
    // notifications.js's navigate('messages', { id, username }) for
    // the same shape on the web side.
    mainWindow.webContents.send('dm-notification:clicked', {
      conversationId,
      senderName: isPlainString(senderName) ? senderName : undefined,
    });
  });

  try {
    notification.show();
  } catch (err) {
    e2eLog('dm-notification-failed ' + (err && err.message ? err.message : 'show failed'));
  }
});

// ---------------------------------------------------------------------------
// IPC — only reachable from the local connect.html screen (see preload.js)
// ---------------------------------------------------------------------------

ipcMain.handle('server:get-saved', (event) => {
  if (!senderIsTrusted(event, [], CONNECT_SCREEN_PATHNAME, bundledAppOrigin())) {
    return null;
  }
  const { serverUrl } = loadConfig();
  return serverUrl;
});

ipcMain.handle('server:forget', (event) => {
  if (!senderIsTrusted(event, [], CONNECT_SCREEN_PATHNAME, bundledAppOrigin())) {
    return false;
  }
  clearConfig();
  return true;
});

ipcMain.handle('server:connect', async (event, rawAddress) => {
  if (!senderIsTrusted(event, [], CONNECT_SCREEN_PATHNAME, bundledAppOrigin())) {
    return { success: false, error: 'Origin mismatch' };
  }
  let normalized;
  try {
    normalized = normalizeServerAddress(rawAddress);
  } catch (err) {
    return { success: false, error: err.message };
  }

  try {
    await testServerReachable(normalized);
  } catch (err) {
    return { success: false, error: err.message };
  }

  saveConfig(normalized);
  if (BUNDLED_MODE) {
    // Recreate the bundled window for the new server: new endpoint, new CSP,
    // no trace of the previous server.
    await startBundledMode({ endpoint: normalized });
  } else {
    loadRemoteServer(normalized);
  }
  return { success: true, url: normalized };
});

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------

const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    e2eLog('app-name=' + app.getName());
    e2eLog('packaged=' + app.isPackaged);
    if (process.platform === 'linux') {
      e2eLog('safe-storage-backend=' + selectedStorageBackend());
    }

    if (BUNDLED_MODE) {
      startBundledMode();
    } else {
      // Server-loaded mode (default): exactly the current behaviour.
      createMainWindow();
    }

    // Permission handlers (Phase 2, D6): allow only microphone for the
    // current server origin's main frame; deny camera, screen sharing
    // (display-capture), notifications in the renderer, and everything
    // else. Allow clipboard-write and fullscreen narrowly for the current
    // server origin main frame, since both worked before Phase 2 and are
    // used by the web UI. Both request and check handlers implement the
    // same rule so a request handler alone cannot be bypassed.
    if (BUNDLED_MODE) {
      // In bundled mode, permission handlers are configured per-session
      // in server-session.js for each server's partition.
      // The default session is not used for bundled content.
    } else {
      // Server-loaded mode: use the default session.
      const ses = session.defaultSession;
      ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
        const allowed =
          currentServerOrigin &&
          isPermissionAllowed(permission, details, currentServerOrigin, bundledAppOrigin());
        if (e2eLoggingEnabled()) {
          console.log(
            '[e2e] permission-request ' + permission +
            ' allowed=' + !!allowed +
            ' mainFrame=' + (details && details.isMainFrame) +
            ' mediaTypes=' + JSON.stringify((details && details.mediaTypes) || []) +
            ' origin=' + (details && details.requestingUrl ? describeOrigin(details.requestingUrl) : 'none')
          );
        }
        callback(!!allowed);
      });
      ses.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
        if (!currentServerOrigin) return false;
        try {
          const origin = originKey(requestingOrigin);
          const decide = () => {
            const isBundledApp = !!bundledAppOrigin() && origin === bundledAppOrigin();
            if (bundledAppOrigin()) {
              if (!isBundledApp) return false;
            } else if (origin !== currentServerOrigin) {
              return false;
            }
            if (details && details.isMainFrame === false) return false;

            // The check handler receives details.mediaType ('audio' | 'video' |
            // 'unknown'), so media can be decided here consistently with the
            // request handler: microphone only, never camera.
            if (permission === 'media') {
              return !!details && details.mediaType === 'audio';
            }
            // Same narrow list as isPermissionAllowed(): clipboard write only
            // (clipboard-read is intentionally NOT granted), and fullscreen.
            if (
              permission === 'clipboard-write' ||
              permission === 'clipboard-sanitized-write' ||
              permission === 'fullscreen'
            ) {
              return true;
            }
            return false;
          };
          const allowed = decide();
          if (e2eLoggingEnabled()) {
            console.log(
              '[e2e] permission-check ' + permission +
              ' allowed=' + allowed +
              ' mediaType=' + (details && details.mediaType) +
              ' mainFrame=' + (details && details.isMainFrame) +
              ' origin=' + origin
            );
          }
          return allowed;
        } catch {
          return false;
        }
      });
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}

// ---------------------------------------------------------------------------
// Test hook: set the current server origin for unit tests.
// Only used by tests that exercise IPC handlers with a mocked electron.
// ---------------------------------------------------------------------------

function setCurrentServerOriginForTest(origin) {
  currentServerOrigin = origin;
}

module.exports.setCurrentServerOriginForTest = setCurrentServerOriginForTest;
module.exports.isAllowedNavigationUrl = isAllowedNavigationUrl;
module.exports.isBundledMode = () => BUNDLED_MODE;
module.exports.BUNDLED_APP_URL = BUNDLED_APP_URL;
module.exports.WIRE_HOST_ARG_PREFIX = WIRE_HOST_ARG_PREFIX;
module.exports.partitionNameForServer = partitionNameForServer;
module.exports.getServerSession = getServerSession;
module.exports.clearSessionRegistry = clearSessionRegistry;
