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
  bundledSecretKeySenderIsTrusted,
  isPermissionAllowed,
  isUnprotectedStorageBackend,
} = require('./security-policy');
const {
  createUnlockKeyHandlers,
  clearUnlockKeysForOrigin,
} = require('./identity-unlock-keys');
const {
  createSecretKeyHandlers,
  clearSecretKeysForOrigin,
} = require('./secret-keys');
const { buildCsp } = require('./csp');
const { validateServerEndpoint } = require('./server-endpoint');
const {
  partitionNameForServer,
  createPinProbeSession,
  configureServerSession,
  getServerSession,
  resetCertificateTrustForSession,
  clearSessionRegistry,
} = require('./server-session.js');
const { createPinStore } = require('./pin-store');
const {
  ACTION_ACCEPT,
  ACTION_REJECT,
  isValidSpkiPin,
  normalizeOrigin,
} = require('./pin-decision');
const {
  parseServerInput,
  isValidInviteCode,
} = require('./connection-string');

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

// Roadmap 10.3: an invite code that must survive the ONE restart performed
// when a connection string also carries a new pin. It is handed to the
// relaunched process through the inherited environment, read + deleted before
// any window loads, never written to disk, logged, or put in a window title.
const PENDING_INVITE_ENV = 'WIRE_PENDING_INVITE';

function takePendingInviteFromEnv() {
  const raw = process.env[PENDING_INVITE_ENV];
  delete process.env[PENDING_INVITE_ENV];
  return isValidInviteCode(raw) ? raw : null;
}

let pendingInviteCode = takePendingInviteFromEnv();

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
  if (e2eLoggingEnabled()) {
    // Roadmap 14.3c: only the new async-unavailable reason line reports how
    // long after app-ready it was observed; existing e2e lines are unchanged.
    if (line.includes('reason=async-unavailable')) {
      const elapsed = appReadyAtMs == null ? 'unknown' : String(Date.now() - appReadyAtMs);
      line += ' ms_since_app_ready=' + elapsed;
    }
    console.log('[e2e] ' + line);
  }
}

// Recorded when app.whenReady() resolves for the reason line above.
let appReadyAtMs = null;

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
// Certificate pinning state (roadmap 10.2)
//
// Pins are SPKI SHA-256 values (`sha256/<base64>`), public data, stored per
// normalized server origin in <userData>/pins.json. They are enforced ONLY in
// bundled mode, and only on each bundled per-server session; the default
// session (server-loaded mode, and the pre-connection connect screen) never
// gets a certificate verify proc.
// ---------------------------------------------------------------------------

const PINS_PATH = path.join(app.getPath('userData'), 'pins.json');
const PIN_STORE = createPinStore({ filePath: PINS_PATH });

// A saved/changed fingerprint is applied by restarting the process once: the
// session partition is stable per server (storage must never move), and
// Chromium caches certificate-verification results per session with no API to
// clear them, so only a fresh process guarantees the cache is gone. Delay long
// enough for the renderer to paint its "Wire will restart" notice.
const PIN_RELAUNCH_DELAY_MS = (() => {
  const raw = Number(process.env.WIRE_PIN_RELAUNCH_DELAY_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 1200;
})();

// Preserve this process's exact command line (app entry + switches such as
// --wire-bundled-client and --user-data-dir) across the one-time restart that
// applies a fingerprint change.
const RELAUNCH_ARGS = process.argv.slice(1);

/**
 * Roadmap 10.3: relaunch the SAME binary that is running.
 *
 * In an AppImage, process.execPath points at Electron's inner binary inside the
 * read-only mount, which is gone once we exit; `app.relaunch({ args })` then
 * never comes back. appimage runtime exports the outer .AppImage path as
 * $APPIMAGE, so a PACKAGED app relaunches through that when it is set.
 *
 * Roadmap 10.5: the $APPIMAGE override applies only when packaged. An
 * unpackaged dev run (`electron .`) that happens to inherit APPIMAGE from a
 * parent AppImage session must relaunch its own Electron binary, never the
 * parent's AppImage. `isPackaged` is injectable for unit tests.
 * Tested in electron-client/tests/connection-string-client.test.mjs.
 */
function relaunchOptions(isPackaged = app.isPackaged) {
  const options = { args: RELAUNCH_ARGS };
  if (isPackaged && process.env.APPIMAGE) options.execPath = process.env.APPIMAGE;
  return options;
}

/**
 * Command line for a plain menu/relaunch-banner restart. Unlike the pin flow
 * this does not need to preserve a pending invite (there is none).
 */
function plainRelaunchOptions(isPackaged = app.isPackaged) {
  return relaunchOptions(isPackaged);
}

// Last certificate verification seen per origin during the current process
// run: the presented pin is what lets the UI explain a refusal and lets the
// user paste the new pin. Never used to accept anything by itself.
const lastVerificationByOrigin = new Map();

// Electron reports Chromium's verification result as a net error string
// ("net::OK" when the default verification system trusts the certificate).
// Older/certain builds have been observed to pass "OK"; both mean the public
// CA chain validated, which is exactly what PIN_NOT_NEEDED keys off.
function verificationSucceeded(value) {
  return value === 'net::OK' || value === 'OK' || value === 0;
}

function recordCertificateVerification(info) {
  try {
    lastVerificationByOrigin.set(info.serverOrigin, {
      hostname: info.hostname,
      presentedPin: info.presentedPin || '',
      pinnedPin: info.pinnedPin || null,
      decision: info.decision,
      verificationResult: info.verificationResult,
      errorCode: info.errorCode,
    });
    e2eLog(
      'pin-decision origin=' + describeOrigin(info.serverOrigin) +
        ' host=' + (info.hostname || '') +
        ' action=' + (info.decision && info.decision.action) +
        ' reason=' + (info.decision && info.decision.reason) +
        ' chromium=' + (info.verificationResult || '')
    );
  } catch (e) {
    // Observability must never change the security decision.
  }
}

function pinningOptions() {
  return { pinStore: PIN_STORE, onVerification: recordCertificateVerification };
}

/**
 * The session bundled-mode probes and windows use for one server origin.
 *
 * The partition is ALWAYS the stable per-origin partition, never derived from
 * the pin: a pin change must not move the origin's localStorage/IndexedDB.
 */
function bundledSessionFor(serverOrigin) {
  const partition = partitionNameForServer(serverOrigin);
  const ses = getServerSession(serverOrigin, true);
  configureServerSession(ses, serverOrigin, app.isPackaged, {
    ...pinningOptions(),
    partition,
  });
  return ses;
}

/** The partition the bundled app window for this origin must use (stable). */
function bundledPartitionFor(serverOrigin) {
  return partitionNameForServer(serverOrigin);
}

/** The session a probe for `serverOrigin` must run on (null = default). */
function probeSessionFor(serverOrigin) {
  return BUNDLED_MODE ? bundledSessionFor(serverOrigin) : null;
}

let pinRelaunchScheduled = false;

/**
 * Restart the app once so a saved/removed fingerprint takes effect.
 *
 * Chromium caches certificate-verification decisions in the network service
 * for the lifetime of the session/session process and Electron has no API to
 * clear that cache. Restarting is the only way to guarantee that neither an
 * old accepted key nor a cached rejection can influence the next connection,
 * while the STABLE partition keeps every byte of origin storage intact.
 *
 * The relaunch keeps the current command line (app entry + switches such as
 * --wire-bundled-client and --user-data-dir) via app.relaunch()'s default.
 */
function scheduleRelaunchToApplyPin(message) {
  if (!pinRelaunchScheduled) {
    pinRelaunchScheduled = true;
    setTimeout(() => {
      try {
        app.relaunch(relaunchOptions());
      } catch {
        // If relaunch fails the user can simply start the app again; the pin
        // is already safely persisted.
      }
      app.exit(0);
    }, PIN_RELAUNCH_DELAY_MS);
  }
  return { restarting: true, message };
}

function clearVerificationRecord(origin) {
  lastVerificationByOrigin.delete(origin);
}

// net::ERR_CERT_* live in the -200..-299 range; Electron also reports string
// codes like "net::ERR_CERT_AUTHORITY_INVALID". Both shapes are recognized.
const CERT_ERROR_MESSAGE_RE = /CERT|SSL|certificate/i;

function isCertificateClassError(err) {
  if (!err) return false;
  const raw = String(err.netError || err.code || '') + ' ' + String(err.message || '');
  if (CERT_ERROR_MESSAGE_RE.test(raw)) return true;
  return typeof err.netErrorCode === 'number' && err.netErrorCode <= -200 && err.netErrorCode >= -299;
}

/**
 * Map a failed connect probe to the user-facing state, using the last
 * certificate verification seen on that origin. Certificate refusals are
 * always a hard stop in bundled mode (there is no "accept anyway" path);
 * network failures keep the old generic message.
 */
function classifyConnectFailure(origin, err) {
  const observed = lastVerificationByOrigin.get(origin) || null;
  const stored = PIN_STORE.get(origin);
  const storedPin = stored ? stored.spki : null;
  const presentedPin = observed && observed.presentedPin ? observed.presentedPin : null;
  const certClass = isCertificateClassError(err);
  const netError = err ? String((err.netError || err.code || '') + '') : '';

  if (observed && observed.decision && observed.decision.action === ACTION_REJECT) {
    return {
      certificate: true,
      code: 'PIN_MISMATCH',
      netError,
      error:
        'Server identity changed — do not enter your password. The server presented ' +
        'a different key than the fingerprint saved for it. Ask your administrator ' +
        'for the new server fingerprint and paste it in the fingerprint field.',
      storedPin,
      presentedPin,
    };
  }

  if (certClass) {
    if (!BUNDLED_MODE) {
      // Server-loaded mode: no pinning at all, stored pins are ignored. This
      // is the strict, normal-CA-validation behaviour the default client had
      // before pinning existed.
      return {
        certificate: true,
        code: 'CERT_UNTRUSTED',
        netError,
        error:
          'The server\u2019s certificate could not be verified. Self-signed servers are ' +
          'only supported by the bundled desktop client with a pinned fingerprint; the ' +
          'standard client requires a certificate from a public CA.',
        storedPin: null,
        presentedPin: null,
      };
    }
    if (!storedPin) {
      return {
        certificate: true,
        code: 'CERT_UNTRUSTED_NO_PIN',
        netError,
        error:
          'This server\u2019s certificate is not trusted. Ask your administrator for ' +
          'the server fingerprint (SPKI pin) and paste it in the fingerprint field to connect.',
        storedPin: null,
        presentedPin,
      };
    }
    return {
      certificate: true,
      code: 'CERT_UNTRUSTED',
      netError,
      error:
        'The server\u2019s certificate could not be verified. Check the server address ' +
        'and the pinned fingerprint with your administrator.',
      storedPin,
      presentedPin,
    };
  }

  return {
    certificate: false,
    code: 'UNREACHABLE',
    netError,
    error: err && err.message
      ? err.message
      : 'Could not reach that server. Check the address and your network connection.',
    storedPin,
    presentedPin,
  };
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
 *
 * In bundled mode the probe runs on the SAME per-server session the window
 * will use, so it goes through the same certificate-pinning verify proc.
 * `opts.session` is that session; omitted (server-loaded mode) keeps the
 * default session exactly as before.
 */
function testServerReachable(serverUrl, timeoutMs = 7000, opts = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;

    const requestOptions = buildRequestOptions(serverUrl, '/');
    if (opts.session) requestOptions.session = opts.session;
    const request = net.request(requestOptions);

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
      const failure = new Error(
        'Could not reach that server. Check the address and your network connection.'
      );
      // Keep the low-level reason available so the caller can classify a
      // certificate failure (never shown raw to the user).
      failure.netError = err && (err.code || err.message) ? String(err.code || err.message) : '';
      failure.netErrorCode = err && typeof err.errno === 'number' ? err.errno : undefined;
      reject(failure);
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
function checkServerVersion(serverUrl, opts = {}) {
  return new Promise((resolve) => {
    let settled = false;

    const versionRequestOptions = buildRequestOptions(serverUrl, '/api/version');
    if (opts.session) versionRequestOptions.session = opts.session;
    const request = net.request(versionRequestOptions);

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

    request.on('error', (err) => {
      clearTimeout(timer);
      if (typeof opts.onError === 'function') {
        try {
          opts.onError(err);
        } catch {
          // classification only; never affects the (non-fatal) version check
        }
      }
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
  if (e2eLoggingEnabled()) {
    // E2E-only: lets preload expose the network diagnostic bridge used by the
    // live certificate-pinning suite (see e2e:probe-url in main.js). Never set
    // in a packaged build.
    webPreferences.additionalArguments = [
      ...(webPreferences.additionalArguments || []),
      '--wire-e2e',
    ];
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

    // Certificate-class failures (net::ERR_CERT_* are -200..-299) in the
    // default (server-loaded) mode are a hard stop: there is no pin there and
    // no "continue anyway" path. Say plainly that self-signed servers need the
    // bundled client plus a pinned fingerprint.
    if (errorCode <= -200 && errorCode >= -299) {
      showConnectScreen({
        autoAttempt: false,
        errorMessage:
          'The server\u2019s certificate could not be verified. Self-signed servers are ' +
          'only supported by the bundled desktop client with a pinned fingerprint; the ' +
          'standard client requires a certificate from a public CA.',
        code: 'CERT_UNTRUSTED',
      });
      return;
    }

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

function showConnectScreen({ autoAttempt, errorMessage, code, storedPin, presentedPin } = {}) {
  const query = {};
  if (autoAttempt) query.auto = '1';
  if (errorMessage) query.error = errorMessage;
  if (code) query.code = code;
  if (storedPin) query.storedPin = storedPin;
  if (presentedPin) query.presentedPin = presentedPin;

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'connect.html'), { query });
}

async function loadRemoteServer(serverUrl, invite) {
  // currentServerOrigin must never carry the invite fragment: it is the origin
  // other IPC trust checks compare against.
  currentServerOrigin = serverUrl;
  mainWindow.loadURL(invite ? `${serverUrl}/#invite=${invite}` : serverUrl);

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

  // The partition is STABLE per server origin, never derived from the pin:
  // saving a new fingerprint must not move or abandon the origin's storage
  // (peer-trust pins, KDF parameters, sender keys, tokens). Cache flushing
  // after a pin change is done by restarting the process once.
  const partition = bundledPartitionFor(endpoint);
  const ses = session.fromPartition(partition);

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.close();
  }
  mainWindow = null;

  // Configure the session (protocol handler, CSP, permissions, and the
  // certificate pin verify proc) BEFORE the window loads anything, so no
  // server request can ever bypass the pin decision.
  try {
    configureServerSession(ses, endpoint, app.isPackaged, {
      ...pinningOptions(),
      partition,
    });
  } catch (err) {
    createMainWindow({ autoConnect: false });
    showBundledError('Could not configure server session: ' + err.message);
    return;
  }

  createMainWindow({
    additionalArguments: [WIRE_HOST_ARG_PREFIX + endpoint],
    autoConnect: false,
    partition,
  });

  // Roadmap 10.3: an invite typed/pasted as part of a connection string is
  // loaded ONCE through the web app's existing fragment mechanism
  // (public/js/core/auth.js readAndStripInviteFragment), which strips it from
  // the URL immediately. Never logged, never persisted, never kept after use.
  const initialUrl = pendingInviteCode
    ? BUNDLED_APP_URL + '#invite=' + pendingInviteCode
    : BUNDLED_APP_URL;
  pendingInviteCode = null;
  mainWindow.loadURL(initialUrl);

  // Non-fatal version notice, same as server-loaded mode. The probe runs on
  // the server's own session (and therefore through the pin verify proc); a
  // certificate-class failure is different: the bundled app can never talk to
  // that server, so surface the blocking connect screen instead of a broken
  // app shell.
  clearVerificationRecord(endpoint);
  let versionProbeError = null;
  const serverVersion = await checkServerVersion(endpoint, {
    session: ses,
    onError: (err) => { versionProbeError = err; },
  });
  if (!serverVersion && versionProbeError) {
    const failure = classifyConnectFailure(endpoint, versionProbeError);
    if (failure.certificate) {
      showConnectScreen({
        autoAttempt: false,
        errorMessage: failure.error,
        code: failure.code,
        storedPin: failure.storedPin,
        presentedPin: failure.presentedPin,
      });
      return;
    }
  }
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
const SECRET_KEYS_PATH = path.join(app.getPath('userData'), 'identity-secret-keys.json');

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

function loadSecretKeyStore() {
  try {
    const raw = fs.readFileSync(SECRET_KEYS_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (e) {
    return {};
  }
}

function saveSecretKeyStore(store) {
  fs.mkdirSync(path.dirname(SECRET_KEYS_PATH), { recursive: true });
  fs.writeFileSync(SECRET_KEYS_PATH, JSON.stringify(store), 'utf-8');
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
  debugLog: e2eLoggingEnabled() ? e2eLog : undefined,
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

// Secret Key storage (ROADMAP 13.3a). The store is protected-backend only,
// scoped per (server origin, lowercased username), and reachable ONLY from the
// bundled app's top frame while bundled mode is active: the connect screen and
// remote-server pages (server-supplied JS) are refused. The origin argument
// must also exactly match the server main is currently connected to.
const secretKeyHandlers = createSecretKeyHandlers({
  safeStorage,
  platform: process.platform,
  loadStore: loadSecretKeyStore,
  saveStore: saveSecretKeyStore,
  getStoreOrigin: () => currentServerOrigin,
  isTrustedSender: (event) =>
    bundledSecretKeySenderIsTrusted(event, BUNDLED_MODE ? BUNDLED_APP_ORIGIN : null),
  hasUnprotectedStorage,
  debugLog: e2eLoggingEnabled() ? e2eLog : undefined,
});

ipcMain.handle('identity:store-secret-key', async (event, origin, username, secretKey) => {
  return secretKeyHandlers.storeSecretKey(event, origin, username, secretKey);
});

ipcMain.handle('identity:get-secret-key', async (event, origin, username) => {
  return secretKeyHandlers.getSecretKey(event, origin, username);
});

ipcMain.handle('identity:clear-secret-key', async (event, origin, username) => {
  return secretKeyHandlers.clearSecretKey(event, origin, username);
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
  app.relaunch(plainRelaunchOptions());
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
// IPC — DM + group notifications
//
// Renderer → main: 'dm-notification:show' (the channel keeps its 'dm'
// name for compatibility with installed builds; the payload itself
// says which conversation it is). The renderer (the Wire site's own
// notifications/notification-manager.js) has already decided this
// message should notify — see shouldNotifyDM()/shouldNotifyGroup() —
// this handler only ever displays what it's told and reports a click
// back. Registered once here at module load, not per-window/per-load,
// so a renderer reload can never register a second listener.
//
// Main → renderer: 'dm-notification:clicked', delivered only to the
// window whose notification was actually clicked. The payload echoes
// conversationType back (defaulting to 'dm' for renderers built
// before group notifications existed), so the renderer's click router
// opens a DM or a group accordingly.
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
  // 'group' marks an R2.1 group notification; anything else (including
  // renderers from before groups had notifications) stays a DM.
  const conversationType =
    payload.conversationType === 'group' ? 'group' : 'dm';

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

    // Only enough to route the click — see notifications/notification-
    // manager.js's routeNotificationClick() for the same shape on the
    // web side (conversationType picks DM vs group routing).
    mainWindow.webContents.send('dm-notification:clicked', {
      conversationId,
      conversationType,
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

// Which client mode is running, so the connect screen can hide the fingerprint
// field (and explain why) in server-loaded mode, where pinning does not exist.
ipcMain.handle('server:client-mode', (event) => {
  if (!senderIsTrusted(event, [], CONNECT_SCREEN_PATHNAME, bundledAppOrigin())) {
    return null;
  }
  return { bundled: BUNDLED_MODE, pinningSupported: BUNDLED_MODE };
});

ipcMain.handle('server:forget', async (event) => {
  if (!senderIsTrusted(event, [], CONNECT_SCREEN_PATHNAME, bundledAppOrigin())) {
    return false;
  }
  const { serverUrl } = loadConfig();
  const origins = [...new Set([serverUrl, currentServerOrigin].filter(Boolean))];
  clearConfig();
  // Forgetting a server also forgets its pin: the next connection to it must
  // be verified from scratch (normal CA validation, or a freshly pasted pin).
  // The origin's storage is deliberately NOT wiped: the partition is stable
  // and only becomes reachable again by connecting to the same origin, so it
  // is not orphaned; see docs/TLS_PINNING_DESIGN.md "Data on forget".
  for (const origin of origins) {
    try {
      clearVerificationRecord(origin);
      PIN_STORE.remove(origin);
      if (BUNDLED_MODE) await resetCertificateTrustForSession(origin);
    } catch (e) {
      // forgetting must still succeed if the pin file cannot be written
    }
  }
  if (!BUNDLED_MODE) return { forgotten: true, restarting: false };
  // A cached accepted/rejected certificate decision must not outlive the
  // removed pin either: restart once (storage stays in place).
  return {
    forgotten: true,
    ...scheduleRelaunchToApplyPin(
      'Server forgotten. Wire will restart once to apply the change.'
    ),
  };
});

ipcMain.handle('server:erase-local-data', async (event, typedHost) => {
  if (!senderIsTrusted(event, [], CONNECT_SCREEN_PATHNAME, bundledAppOrigin())) {
    return { success: false, error: 'Origin mismatch' };
  }

  const { serverUrl } = loadConfig();
  const origins = [...new Set([serverUrl, currentServerOrigin].filter(Boolean))];
  if (origins.length === 0) {
    return { success: false, error: 'No saved server to erase data for.' };
  }

  // Typed confirmation: the user must type the server's host (not just click
  // through a dialog), because this is unrecoverable.
  const expectedHosts = new Set();
  const hostLabels = new Set();
  for (const origin of origins) {
    try {
      const u = new URL(origin);
      const bare = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
      // Accept the hostname, the host:port form and (for IPv6) the bare
      // address without brackets.
      expectedHosts.add(u.hostname.toLowerCase());
      expectedHosts.add(u.host.toLowerCase());
      expectedHosts.add(bare);
      hostLabels.add(bare);
    } catch {
      // ignore malformed persisted value; it cannot match user input
    }
  }
  const typed = String(typedHost == null ? '' : typedHost).trim().toLowerCase();
  if (!typed || !expectedHosts.has(typed)) {
    return {
      success: false,
      code: 'CONFIRMATION_MISMATCH',
      error: `Type the server host to confirm: ${[...hostLabels].join(' or ')}`,
    };
  }

  const erased = [];
  let removedPins = 0;
  let removedUnlockKeys = 0;
  let removedSecretKeys = 0;

  for (const origin of origins) {
    try {
      clearVerificationRecord(origin);
      if (PIN_STORE.remove(origin)) removedPins += 1;

      // The stable per-server partition is where device keys, trust pins,
      // group keys, tokens and any local message history live. Clearing it is
      // what makes this an ERASE; "forget" above deliberately keeps it.
      const ses = session.fromPartition(partitionNameForServer(origin));
      // clearStorageData() covers localStorage, IndexedDB, cookies, cache
      // storage and service workers; clearCache() also drops the HTTP cache.
      if (typeof ses.clearStorageData === 'function') await ses.clearStorageData();
      if (typeof ses.clearCache === 'function') await ses.clearCache();
      if (typeof ses.closeAllConnections === 'function') await ses.closeAllConnections();
      erased.push(origin);
    } catch (err) {
      return {
        success: false,
        code: 'ERASE_FAILED',
        error: `Could not erase data for ${origin}: ${err.message}`,
        erased,
      };
    }
  }

  // Drop this origin's cached E2EE unlock keys (safeStorage ciphertext keyed
  // `<origin>::<userId>`). Other origins' entries are left byte-for-byte
  // intact; a missing store simply means there was nothing to delete.
  try {
    const keyStore = loadUnlockKeyStore();
    for (const origin of erased) {
      removedUnlockKeys += clearUnlockKeysForOrigin(keyStore, origin);
    }
    if (removedUnlockKeys > 0) saveUnlockKeyStore(keyStore);
  } catch (err) {
    return {
      success: false,
      code: 'ERASE_FAILED',
      error: `Could not erase remembered unlock keys: ${err.message}`,
      erased,
    };
  }

  // Drop this origin's stored Secret Keys (`<origin>::<username>`), keeping
  // other origins' records intact. A missing store means nothing to delete.
  try {
    const secretKeyStore = loadSecretKeyStore();
    for (const origin of erased) {
      removedSecretKeys += clearSecretKeysForOrigin(secretKeyStore, origin);
    }
    if (removedSecretKeys > 0) saveSecretKeyStore(secretKeyStore);
  } catch (err) {
    return {
      success: false,
      code: 'ERASE_FAILED',
      error: `Could not erase remembered Secret Keys: ${err.message}`,
      erased,
    };
  }

  clearConfig();
  delete process.env[PENDING_INVITE_ENV];
  pendingInviteCode = null;

  const restart = scheduleRelaunchToApplyPin(
    'Local data erased. Wire will restart once. This cannot be undone.'
  );
  return {
    success: true,
    erased: true,
    origins: erased,
    removed_pins: removedPins,
    removed_unlock_keys: removedUnlockKeys,
    removed_secret_keys: removedSecretKeys,
    // Wording the UI can show BEFORE the user confirms; also returned so tests
    // can prove the erase is not just a pin/config removal.
    data_destroyed: [
      'device identity keys',
      'saved server trust fingerprints (pins)',
      'group encryption keys',
      'session tokens and server config',
      'local message history and cached media for this server',
      'remembered unlock keys for this server',
      'remembered Secret Keys for this server',
    ],
    ...restart,
  };
});

// The connect screen's preload is sandboxed (webPreferences.sandbox = true), so
// it cannot `require` the shared connection-string module. Parsing/formatting
// stay in ONE implementation on the main side and are exposed synchronously
// (tiny, local, no I/O) so the renderer's summary/TOFU rendering stays sync.
ipcMain.on('connection:parse', (event, rawInput) => {
  if (!senderIsTrusted(event, [], CONNECT_SCREEN_PATHNAME, bundledAppOrigin())) {
    event.returnValue = { ok: false, code: 'ORIGIN_MISMATCH', message: 'Origin mismatch' };
    return;
  }
  try {
    event.returnValue = {
      ok: true,
      value: parseServerInput(String(rawInput == null ? '' : rawInput), { isPackaged: app.isPackaged }),
    };
  } catch (err) {
    event.returnValue = { ok: false, code: err.code || 'INVALID_INPUT', message: err.message };
  }
});

ipcMain.on('connection:format-fingerprint', (event, pin) => {
  if (!senderIsTrusted(event, [], CONNECT_SCREEN_PATHNAME, bundledAppOrigin())) {
    event.returnValue = null;
    return;
  }
  try {
    event.returnValue = require('./connection-string').formatReadableSpkiPin(pin).lines;
  } catch {
    event.returnValue = null;
  }
});

ipcMain.handle('server:connect', async (event, rawInput, legacyPin) => {
  if (!senderIsTrusted(event, [], CONNECT_SCREEN_PATHNAME, bundledAppOrigin())) {
    return { success: false, error: 'Origin mismatch' };
  }

  // Roadmap 10.3: ONE input accepts either a plain server address or a full
  // connection string (address + pin + optional invite). Parsing is strict and
  // shared with utils/connectionString.js (tests/connection-string-crosscheck).
  let parsed;
  try {
    parsed = parseServerInput(String(rawInput == null ? '' : rawInput), {
      isPackaged: app.isPackaged,
    });
  } catch (err) {
    return { success: false, code: err.code || 'INVALID_INPUT', error: err.message };
  }

  const normalized = parsed.origin;
  let suppliedPin = parsed.pin;
  const invite = parsed.invite;

  // Backwards-compatible second argument (the old separate fingerprint field,
  // still used by a couple of e2e helpers): treated exactly like a pin read
  // from a connection string.
  if (legacyPin !== undefined && legacyPin !== null && String(legacyPin).trim() !== '') {
    const candidate = String(legacyPin).trim();
    if (suppliedPin && suppliedPin !== candidate) {
      return {
        success: false,
        code: 'PIN_CONFLICT',
        error: 'Please provide the server fingerprint only once.',
      };
    }
    suppliedPin = candidate;
  }

  // Optional SPKI pin (from the connection string). Validated before any
  // network I/O.
  if (suppliedPin) {
    if (!BUNDLED_MODE) {
      return {
        success: false,
        code: 'PIN_UNSUPPORTED',
        error:
          'Server fingerprint pinning is only available in the bundled desktop ' +
          'client. This client requires a certificate from a public CA.',
      };
    }
    if (!isValidSpkiPin(suppliedPin)) {
      return {
        success: false,
        code: 'PIN_INVALID',
        error:
          'The server fingerprint must look like sha256/<44 base64 characters> ' +
          '(exactly what `npm run admin -- tls fingerprint` prints).',
      };
    }
    if (!normalized.startsWith('https://')) {
      return {
        success: false,
        code: 'PIN_REQUIRES_HTTPS',
        error: 'Server fingerprints are only supported for https:// servers.',
      };
    }
  }

  let origin;
  try {
    origin = normalizeOrigin(normalized);
  } catch (err) {
    return { success: false, error: err.message };
  }

  // A pasted fingerprint is only a CANDIDATE. It is checked on a throwaway,
  // non-persistent session (createPinProbeSession), never on the server's real
  // session: a wrong candidate must leave the stored pin, the real session's
  // verification cache and the origin's storage completely untouched.
  const storedBefore = PIN_STORE.has(origin) ? PIN_STORE.get(origin).spki : null;
  const pinChanged = !!suppliedPin && suppliedPin !== storedBefore;

  clearVerificationRecord(origin);
  let probe = null;
  let probeSession = null;
  try {
    if (suppliedPin) {
      probe = createPinProbeSession(origin, suppliedPin, {
        onVerification: recordCertificateVerification,
      });
      probeSession = probe.session;
    } else {
      // No candidate: probe on the real session, which enforces the saved pin
      // (or Chromium's normal verification when nothing is pinned).
      probeSession = probeSessionFor(origin);
    }

    let failure = null;
    try {
      await testServerReachable(
        normalized,
        undefined,
        probeSession ? { session: probeSession } : {}
      );
    } catch (err) {
      failure = classifyConnectFailure(origin, err);
    }
    const observed = lastVerificationByOrigin.get(origin) || null;

    if (suppliedPin) {
      if (!observed || !observed.presentedPin) {
        if (failure && failure.code === 'UNREACHABLE') {
          return { success: false, ...failure };
        }
        return {
          success: false,
          code: 'PIN_VERIFICATION_UNAVAILABLE',
          error:
            'The server fingerprint could not be checked for this server. ' +
            'Use an https:// address and try again.',
          storedPin: storedBefore,
          presentedPin: null,
        };
      }
      // Roadmap 10.3: never pin a certificate that Chromium already trusts
      // through the public CA chain. Renewing such a certificate changes its
      // key; a saved pin would then lock this user out of their own server.
      if (pinChanged && verificationSucceeded(observed.verificationResult)) {
        return {
          success: false,
          code: 'PIN_NOT_NEEDED',
          error:
            'This server\u2019s certificate is already trusted by a public CA, so a ' +
            'fingerprint is not needed. Saving one would lock you out if the server ' +
            'operator renews the certificate with a new key. Connect without the ' +
            'fingerprint (or ask the administrator for a plain server address).',
          storedPin: storedBefore,
          presentedPin: observed.presentedPin,
        };
      }
      // The pasted pin must be exactly the key the server presented, and the
      // candidate probe must actually have accepted it. A typo never becomes
      // a saved pin.
      if (observed.presentedPin !== suppliedPin) {
        return {
          success: false,
          code: 'PIN_MISMATCH',
          error:
            'The fingerprint in this connection string does not match the key ' +
            'this server presented. Ask your administrator for the current ' +
            'connection string and try again.',
          storedPin: storedBefore,
          presentedPin: observed.presentedPin,
        };
      }
      if (!observed.decision || observed.decision.action !== ACTION_ACCEPT) {
        return {
          success: false,
          code: 'PIN_MISMATCH',
          error:
            'The server fingerprint could not be verified. Check it with your ' +
            'administrator and try again.',
          storedPin: storedBefore,
          presentedPin: observed.presentedPin,
        };
      }
      if (failure) {
        // The key matched but the probe still failed (e.g. server down).
        return { success: false, ...failure };
      }
    } else if (failure) {
      return { success: false, ...failure };
    }
  } finally {
    if (probe) await probe.destroy();
  }

  if (pinChanged) {
    try {
      PIN_STORE.set(origin, suppliedPin);
    } catch (err) {
      return {
        success: false,
        code: 'PIN_SAVE_FAILED',
        error: err.message || 'Could not save the server fingerprint.',
      };
    }
    saveConfig(normalized);
    // The invite must survive the one restart WITHOUT being written anywhere.
    // app.relaunch() inherits this process's environment; the next process
    // reads and deletes WIRE_PENDING_INVITE before any window loads.
    if (invite) process.env[PENDING_INVITE_ENV] = invite;
    // Do NOT load the app in this process: restart once so Chromium's cached
    // verification decisions (old key / cached rejection) cannot survive the
    // pin change. Storage stays in place because the partition is stable.
    return {
      success: true,
      pinned: true,
      url: normalized,
      ...scheduleRelaunchToApplyPin(
        'Fingerprint saved. Wire will restart once to apply it.' +
          (invite ? ' The invite will be filled in automatically after the restart.' : '')
      ),
    };
  }

  saveConfig(normalized);

  // No pin change: load the app now. An invite from the connection string is
  // handed to the web app through the existing #invite= fragment once; the web
  // client strips it before routing and never sends it to the server.
  if (BUNDLED_MODE) {
    pendingInviteCode = invite || null;
    // Recreate the bundled window for the new server: new endpoint, new CSP,
    // no trace of the previous server.
    await startBundledMode({ endpoint: normalized });
  } else {
    loadRemoteServer(normalized, invite);
  }
  return { success: true, url: normalized, pinned: false, restarting: false };
});

// ---------------------------------------------------------------------------
// E2E-only network diagnostic (never available in a packaged build; requires
// WIRE_E2E=1 and the --wire-e2e window argument, and only accepts calls from
// the local connect screen). The live certificate-pinning suite uses it to
// prove that a request on a specific server's session gets Chromium's default
// verification when the host is not the pinned one.
// ---------------------------------------------------------------------------

ipcMain.handle('e2e:probe-url', async (event, rawUrl, rawOrigin) => {
  if (!e2eLoggingEnabled() || !BUNDLED_MODE) return { disabled: true };
  if (!senderIsTrusted(event, [], CONNECT_SCREEN_PATHNAME, bundledAppOrigin())) {
    return { disabled: true };
  }
  let target;
  let origin;
  try {
    target = new URL(String(rawUrl));
    if (target.protocol !== 'https:' && target.protocol !== 'http:') {
      return { error: 'invalid url' };
    }
    origin = normalizeOrigin(String(rawOrigin));
  } catch {
    return { error: 'invalid url' };
  }

  let ses;
  try {
    ses = bundledSessionFor(origin);
  } catch (err) {
    return { error: 'session unavailable' };
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let request;
    try {
      const options = buildRequestOptions(target.origin, target.pathname + target.search);
      options.session = ses;
      request = net.request(options);
    } catch {
      finish({ error: 'request failed' });
      return;
    }
    const timer = setTimeout(() => {
      try { request.abort(); } catch { /* ignore */ }
      finish({ error: 'timeout', errorCode: 'ETIMEDOUT' });
    }, 8000);
    request.on('response', (response) => {
      clearTimeout(timer);
      response.on('data', () => {});
      response.on('end', () => finish({ ok: true, statusCode: response.statusCode }));
      response.on('error', () => finish({ ok: true, statusCode: response.statusCode }));
    });
    request.on('error', (err) => {
      clearTimeout(timer);
      finish({
        ok: false,
        errorCode: String((err && (err.code || err.message)) || 'request-failed'),
        netErrorCode: err && typeof err.errno === 'number' ? err.errno : undefined,
        presentedPin: (lastVerificationByOrigin.get(origin) || {}).presentedPin || null,
      });
    });
    request.end();
  });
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
    appReadyAtMs = Date.now();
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
