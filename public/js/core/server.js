const SERVER_STORAGE_KEY = 'wire_server_endpoint';

const DEFAULT_SERVER_ENDPOINT = 'https://wireapp.ir';

let nativeDetected = null;

function isCapacitor() {
  if (nativeDetected !== null) {
    return nativeDetected;
  }

  const capacitor = window.Capacitor;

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
// Remote mode is decided by PRESENCE, not validity or readability: it is
// on if window.wireHost is defined (any value other than undefined) OR
// location.protocol is "wire-bundled:". Any non-object value, a throwing
// getter, or a missing/empty/invalid serverEndpoint on an object then
// means remote mode WITH an error: getServerEndpoint() and
// resolveServerUrl() throw (fail closed) and no request may be sent.
//
// In remote mode with a valid endpoint:
//   - Only https: is allowed, or http: on localhost/127.0.0.1/[::1]
//   - Bare origin only: no userinfo, no path other than "/", no query,
//     no hash.
//   - FAIL CLOSED: missing or invalid endpoint => error, no requests
//   - No fallback to DEFAULT_SERVER_ENDPOINT or location.origin
// ---------------------------------------------------------------------------

let remoteMode = false;
let remoteModeError = null;
let remoteEndpointOrigin = null; // stored validated origin, null when in error

function validateBareOrigin(endpoint) {
  // Must be a non-empty string; never coerce with String().
  if (typeof endpoint !== 'string' || !endpoint) {
    return { ok: false, error: 'missing or invalid server endpoint' };
  }

  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch {
    return { ok: false, error: 'invalid server endpoint URL' };
  }

  // Bare origin only: reject userinfo, path other than "/", query, hash.
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'server endpoint must not include userinfo' };
  }
  if (parsed.pathname && parsed.pathname !== '/') {
    return { ok: false, error: 'server endpoint must not include a path' };
  }
  if (parsed.search) {
    return { ok: false, error: 'server endpoint must not include a query' };
  }
  if (parsed.hash) {
    return { ok: false, error: 'server endpoint must not include a hash' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'unsupported protocol' };
  }

  // http: only allowed on loopback (D2)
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

function captureWireHost() {
  let whAccessible = false;
  let whValue;
  try {
    whAccessible = true;
    whValue = window.wireHost;
  } catch {
    // A throwing getter means remote mode is ON -- the host cannot be
    // read, so this cannot be treated as web mode. Fail closed.
    remoteMode = true;
    remoteModeError = 'wireHost is not readable';
    return;
  }

  // Presence of window.wireHost (any value other than undefined) means
  // remote mode is ON -- null, a string, a number, a boolean, an object
  // with no/invalid serverEndpoint, or a throwing getter all land here.
  if (whAccessible && whValue !== undefined) {
    remoteMode = true;
    const endpoint =
      whValue !== null && typeof whValue === 'object'
        ? whValue.serverEndpoint
        : undefined;
    const validation = validateBareOrigin(endpoint);
    if (validation.ok) {
      remoteEndpointOrigin = validation.origin;
    } else {
      remoteModeError = validation.error;
    }
    return;
  }

  // wire-bundled: protocol implies remote mode
  try {
    if (window.location.protocol === 'wire-bundled:') {
      remoteMode = true;
      remoteModeError = 'no server endpoint supplied';
    }
  } catch {
    // location.protocol may not be available; ignore.
  }
}

captureWireHost();

export function isRemoteServerMode() {
  return remoteMode;
}

export function getRemoteModeError() {
  return remoteModeError;
}

// Restored to exact 7715374 behaviour: no http:// rejection, still prepends
// http:// to bare input.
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

  if (!parsed.hostname) {
    throw new Error('Please include a host or IP address.');
  }

  return parsed.origin;
}

export function getServerEndpoint() {
  // Remote mode: use the stored validated origin, or throw (fail closed).
  if (remoteMode) {
    if (remoteModeError) {
      throw new Error(remoteModeError || 'no server endpoint supplied');
    }
    return remoteEndpointOrigin;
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

  // Remote mode: resolve against the stored validated origin, fail closed
  // on origin mismatch (token-leak protection). Never re-validate.
  if (remoteMode) {
    if (remoteModeError) {
      throw new Error(remoteModeError || 'no server endpoint supplied');
    }

    let resolved;
    try {
      resolved = new URL(url, remoteEndpointOrigin);
    } catch {
      throw new Error('invalid URL');
    }

    if (resolved.origin !== remoteEndpointOrigin) {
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
