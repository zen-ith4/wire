const SERVER_STORAGE_KEY = 'wire_server_endpoint';

const DEFAULT_SERVER_ENDPOINT = 'https://wireapp.ir';

let nativeDetected = null;

function isCapacitor() {
  if (nativeDetected !== null) {
    return nativeDetected;
  }

  const capacitor = window.Capacitor;

  // window.Capacitor may not exist yet the first time this runs: answer
  // "not native" but do not remember it. Once it exists, the answer is
  // fixed for the life of the page, so it is computed (and logged) once
  // instead of on every API request.
  if (!capacitor) {
    return false;
  }

  const native =
    typeof capacitor.isNativePlatform === 'function' &&
    capacitor.isNativePlatform();

  nativeDetected = native;

  console.log('[Server] Native app:', native);

  return native;
}

export function isNativeApp() {
  return isCapacitor();
}

// ---------------------------------------------------------------------------
// Remote server mode (Phase 3, Step 1)
//
// Host contract: window.wireHost.serverEndpoint is a string supplied before
// any app module runs (Phase 4 preload supplies it; tests inject it). It is
// read and validated ONCE at module evaluation. It must never come from the
// URL, localStorage, user content or a server response.
//
// Remote mode is on when:
//   - window.wireHost.serverEndpoint is present and valid, OR
//   - location.protocol is "wire-bundled:"
//
// In remote mode:
//   - Only https: is allowed, or http: on localhost/127.0.0.1/[::1]
//   - FAIL CLOSED: missing or invalid endpoint => error, no requests
//   - No fallback to DEFAULT_SERVER_ENDPOINT or location.origin
// ---------------------------------------------------------------------------

let wireHostEndpoint = null;
let remoteMode = false;
let remoteModeError = null;

function captureWireHost() {
  try {
    const wh = window.wireHost;
    if (wh && typeof wh === 'object' && wh.serverEndpoint) {
      wireHostEndpoint = String(wh.serverEndpoint);
    }
  } catch {
    // window.wireHost may not be accessible in some contexts; ignore.
  }
}

function validateEndpoint(endpoint) {
  if (!endpoint || typeof endpoint !== 'string') {
    return { ok: false, error: 'missing endpoint' };
  }

  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch {
    return { ok: false, error: 'invalid endpoint URL' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'unsupported protocol' };
  }

  if (parsed.protocol === 'http:') {
    const host = parsed.hostname.replace(/[\[\]]/g, '');
    if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1') {
      return { ok: false, error: 'http only allowed on loopback' };
    }
  }

  if (!parsed.hostname) {
    return { ok: false, error: 'no hostname' };
  }

  return { ok: true, origin: parsed.origin };
}

function initRemoteMode() {
  captureWireHost();

  if (wireHostEndpoint) {
    const validation = validateEndpoint(wireHostEndpoint);
    if (validation.ok) {
      remoteMode = true;
      return;
    }
    remoteModeError = validation.error;
    return;
  }

  // wire-bundled:// protocol implies remote mode
  try {
    if (window.location.protocol === 'wire-bundled:') {
      remoteMode = true;
      // No endpoint supplied: fail closed.
      remoteModeError = 'no server endpoint supplied';
      return;
    }
  } catch {
    // location.protocol may not be available; ignore.
  }
}

initRemoteMode();

export function isRemoteServerMode() {
  return remoteMode;
}

export function getRemoteModeError() {
  return remoteModeError;
}

export function normalizeServerAddress(rawInput) {
  if (!rawInput || typeof rawInput !== 'string') {
    throw new Error('Please enter a server address.');
  }

  let input = rawInput.trim();

  if (!input) {
    throw new Error('Please enter a server address.');
  }

  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(input)) {
    input = 'http://' + input;
  }

  let parsed;
  try {
    parsed = new URL(input);
  } catch (error) {
    throw new Error(
      "That doesn't look like a valid address. Try formats like 192.168.1.100:3000 or https://example.com"
    );
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// servers are supported.');
  }

  if (parsed.protocol === 'http:') {
    const host = parsed.hostname.replace(/[\[\]]/g, '');
    if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1') {
      throw new Error('Plain http:// is only allowed for localhost, 127.0.0.1 or [::1].');
    }
  }

  if (!parsed.hostname) {
    throw new Error('Please include a host or IP address.');
  }

  return parsed.origin;
}

export function getServerEndpoint() {
  // Remote mode: validated endpoint from wireHost. Fail closed.
  if (remoteMode) {
    if (!wireHostEndpoint) {
      throw new Error(getRemoteModeError() || 'no server endpoint supplied');
    }
    const validation = validateEndpoint(wireHostEndpoint);
    if (!validation.ok) {
      throw new Error(validation.error || 'invalid server endpoint');
    }
    return validation.origin;
  }

  // Capacitor native app
  if (isCapacitor()) {
    const saved = localStorage.getItem(SERVER_STORAGE_KEY);

    if (!saved) {
      return DEFAULT_SERVER_ENDPOINT;
    }

    try {
      return normalizeServerAddress(saved);
    } catch {
      localStorage.removeItem(SERVER_STORAGE_KEY);
      return DEFAULT_SERVER_ENDPOINT;
    }
  }

  // Web / server-loaded Electron: same origin
  return window.location.origin;
}

export function setServerEndpoint(rawInput) {
  const normalized = normalizeServerAddress(rawInput);

  localStorage.setItem(SERVER_STORAGE_KEY, normalized);

  return normalized;
}

export function clearServerEndpoint() {
  localStorage.removeItem(SERVER_STORAGE_KEY);
}

export function resolveServerUrl(url) {
  if (!url || typeof url !== 'string') {
    return url;
  }

  // Remote mode: resolve against validated endpoint, fail closed on
  // origin mismatch (token-leak protection).
  if (remoteMode) {
    if (!wireHostEndpoint) {
      throw new Error(getRemoteModeError() || 'no server endpoint supplied');
    }
    const validation = validateEndpoint(wireHostEndpoint);
    if (!validation.ok) {
      throw new Error(validation.error || 'invalid server endpoint');
    }
    const endpointOrigin = validation.origin;

    let resolved;
    try {
      resolved = new URL(url, wireHostEndpoint);
    } catch {
      throw new Error('invalid URL');
    }

    if (resolved.origin !== endpointOrigin) {
      throw new Error(
        'refusing to send request to origin other than the server endpoint'
      );
    }

    return resolved.toString();
  }

  // Capacitor native app
  if (isCapacitor()) {
    try {
      const endpoint = getServerEndpoint();
      return new URL(url, endpoint).toString();
    } catch {
      return url;
    }
  }

  // Web / server-loaded Electron: return URL unchanged
  return url;
}
