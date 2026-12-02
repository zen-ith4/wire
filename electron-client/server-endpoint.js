'use strict';

/**
 * Server endpoint validation for the main process (design §5.5, §6, D2).
 *
 * Pure module: no Electron imports. The bundled client only ever receives an
 * endpoint that the connect screen already validated; this is the same rule
 * applied again in main before the endpoint is handed to the preload and used
 * to build the CSP:
 *
 *   - a bare origin string (scheme://host[:port]), never userinfo/path/query/hash
 *   - https: always
 *   - http: only on localhost / 127.0.0.1 / [::1], and only when the build is
 *     unpackaged (app.isPackaged === false)
 *
 * The rule mirrors `validateBareOrigin()` in public/js/core/server.js; the
 * case table in tests/server-endpoint.test.mjs is the same one used there.
 */

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

function isLoopbackHost(hostname) {
  return LOOPBACK_HOSTS.has(String(hostname).replace(/[\[\]]/g, ''));
}

/**
 * @param {string} rawInput
 * @param {{isPackaged?: boolean}} [opts]
 * @returns {string} normalized bare origin
 * @throws {Error} with a user-facing message
 */
function validateServerEndpoint(rawInput, { isPackaged = false } = {}) {
  if (typeof rawInput !== 'string' || !rawInput) {
    throw new Error('missing or invalid server endpoint');
  }

  let parsed;
  try {
    parsed = new URL(rawInput);
  } catch {
    throw new Error('invalid server endpoint URL');
  }

  if (parsed.username || parsed.password) {
    throw new Error('server endpoint must not include userinfo');
  }
  if (parsed.pathname && parsed.pathname !== '/') {
    throw new Error('server endpoint must not include a path');
  }
  if (parsed.search) {
    throw new Error('server endpoint must not include a query');
  }
  if (parsed.hash) {
    throw new Error('server endpoint must not include a hash');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('unsupported protocol');
  }
  if (!parsed.hostname) {
    throw new Error('no hostname');
  }
  if (parsed.protocol === 'http:') {
    if (isPackaged) {
      throw new Error('http only allowed on loopback in unpackaged builds');
    }
    if (!isLoopbackHost(parsed.hostname)) {
      throw new Error('http only allowed on loopback');
    }
  }

  return parsed.origin;
}

module.exports = { validateServerEndpoint, isLoopbackHost };