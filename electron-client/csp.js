'use strict';

/**
 * App-enforced Content-Security-Policy for the bundled client (design §8).
 *
 * Pure module: no Electron imports, so it is unit-testable in plain Node.
 *
 * `'self'` in the bundled page resolves to `wire-bundled://app`, NOT to the
 * server. The server origin must therefore be listed explicitly in
 * connect-src / img-src / media-src. `https://host` does not authorize
 * `wss://host`, so the WebSocket origin is derived separately.
 *
 * No directive uses a wildcard. HTTP is only ever emitted for a loopback
 * host in an unpackaged build (D2).
 */

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

function isLoopbackHost(hostname) {
  return LOOPBACK_HOSTS.has(String(hostname).replace(/[\[\]]/g, ''));
}

/** The HTTP(S) origin of the server (same scheme, same host:port). */
function httpOriginOf(serverOrigin) {
  const u = new URL(serverOrigin);
  return u.protocol + '//' + u.host;
}

/** The WS(S) origin of the server: https→wss, http→ws. */
function wsOriginOf(serverOrigin) {
  const u = new URL(serverOrigin);
  return (u.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + u.host;
}

/**
 * Validate the server origin and build the CSP header value.
 *
 * @param {string} serverOrigin - bare origin, e.g. "https://wire.example.com"
 * @param {{isPackaged?: boolean}} [opts]
 * @returns {string} CSP header value
 * @throws if the origin is not a bare http(s) origin allowed by D2
 */
function buildCsp(serverOrigin, { isPackaged = false } = {}) {
  if (typeof serverOrigin !== 'string' || !serverOrigin) {
    throw new Error('server origin is required');
  }

  let u;
  try {
    u = new URL(serverOrigin);
  } catch {
    throw new Error('invalid server origin');
  }

  if (u.username || u.password) throw new Error('server origin must not include userinfo');
  if (u.pathname && u.pathname !== '/') throw new Error('server origin must not include a path');
  if (u.search) throw new Error('server origin must not include a query');
  if (u.hash) throw new Error('server origin must not include a hash');
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new Error('unsupported protocol');
  }
  if (u.protocol === 'http:' && (isPackaged || !isLoopbackHost(u.hostname))) {
    throw new Error('http only allowed on loopback in unpackaged builds');
  }

  const httpOrigin = httpOriginOf(serverOrigin);
  const wsOrigin = wsOriginOf(serverOrigin);

  const directives = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "font-src 'self'",
    `img-src 'self' data: blob: ${httpOrigin}`,
    `media-src 'self' blob: ${httpOrigin}`,
    `connect-src 'self' ${httpOrigin} ${wsOrigin}`,
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "manifest-src 'self'",
  ];

  return directives.join('; ');
}

module.exports = { buildCsp, isLoopbackHost, httpOriginOf, wsOriginOf };