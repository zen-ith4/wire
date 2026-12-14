'use strict';

/**
 * Server-side connection-string format (roadmap 10.3).
 *
 * One string works both as a normal https link in a browser and as the
 * Electron client's connection input:
 *
 *   https://<host>[:<port>]/#pin=<percent-encoded sha256/base64>[&invite=<code>]
 *
 * Both parameters live ONLY in the URL fragment, which browsers never send to
 * a server and never include in a Referer header. The pin is percent-encoded
 * because base64 contains '/', '+' and '='; the invite code is the exact
 * 43-character base64url value from roadmap 07.3.
 *
 * This module is the SERVER-side copy. The Electron client cannot import
 * ../utils at runtime, so electron-client/connection-string.js implements the
 * same rules; both are tested against tests/fixtures/connection-string-vectors
 * .json and tests/connection-string-crosscheck.test.mjs proves they agree.
 *
 * Security properties enforced here:
 *   - https is mandatory whenever a pin is present (a pin on plain http would
 *     be pointless and would invite a downgrade);
 *   - no userinfo, no path beyond "/", no query string;
 *   - unknown/duplicate fragment keys, control characters, whitespace,
 *     malformed percent-encoding and over-long input are rejected;
 *   - a pin is exactly sha256/<44 base64 chars>; an invite is exactly 43
 *     base64url chars;
 *   - invite without pin (domain mode) and pin without invite are both valid;
 *   - errors never echo the invite value, and messages name only the key.
 *
 * The string is NOT a secret, except the invite. It must travel over an
 * authentic channel (in person, QR on the admin's screen, or a channel the
 * user already trusts). A substituted string defeats the pin; the readable
 * fingerprint exists so two channels can be compared.
 */

const PIN_PREFIX = 'sha256/';
const PIN_BODY_LENGTH = 44;
const SPKI_PIN_RE = /^sha256\/[A-Za-z0-9+/]{43}=$/;
const INVITE_CODE_LENGTH = 43;
const INVITE_CODE_RE = new RegExp(`^[A-Za-z0-9_-]{${INVITE_CODE_LENGTH}}$`);

/** Small upper bound: a real string is ~200 chars; anything longer is abuse. */
const MAX_CONNECTION_STRING_LENGTH = 512;

/** Fragment parameter names, in canonical build order. */
const PARAM_PIN = 'pin';
const PARAM_INVITE = 'invite';

const ERROR_MESSAGES = {
  ERR_CONNECTION_STRING_LENGTH: 'Connection string is too long.',
  ERR_CONTROL_CHAR: 'Connection string contains control characters.',
  ERR_WHITESPACE: 'Connection string must not contain whitespace.',
  ERR_ORIGIN_INVALID: 'Connection string has an invalid server address.',
  ERR_ORIGIN_USERINFO: 'Connection string must not include a username or password.',
  ERR_ORIGIN_PATH: 'Connection string must not include a path.',
  ERR_ORIGIN_QUERY: 'Connection string must not include a query string.',
  ERR_ORIGIN_SCHEME: 'Connection string must use https.',
  ERR_ORIGIN_LOOPBACK_HTTP: 'Plain http is only allowed for loopback addresses.',
  ERR_FRAGMENT_EMPTY: 'Connection string has no pin or invite.',
  ERR_FRAGMENT_SEGMENT: 'Connection string has a malformed fragment parameter.',
  ERR_UNKNOWN_PARAM: 'Connection string has an unknown fragment parameter.',
  ERR_DUPLICATE_PARAM: 'Connection string has a duplicate fragment parameter.',
  ERR_PARAM_EMPTY: 'Connection string has an empty fragment parameter.',
  ERR_PIN_INVALID: 'Connection string pin is malformed.',
  ERR_PIN_ENCODING: 'Connection string pin must be percent-encoded.',
  ERR_PIN_REQUIRES_HTTPS: 'A server fingerprint is only supported for https addresses.',
  ERR_INVITE_INVALID: 'Connection string invite code is malformed.',
  ERR_ORIGIN_ENCODED: 'Connection string address must not be percent-encoded.',
  ERR_PIN_VALUE_HAS_FRAGMENT: 'Connection string pin contains a # character.',
};

class ConnectionStringError extends Error {
  constructor(code, message) {
    super(message || ERROR_MESSAGES[code] || 'Invalid connection string.');
    this.name = 'ConnectionStringError';
    this.code = code;
  }
}

function fail(code) {
  throw new ConnectionStringError(code, ERROR_MESSAGES[code]);
}

function isLoopbackHostname(hostname) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

/**
 * Validate/normalize a bare origin exactly like electron-client/
 * server-endpoint.js: scheme://host:port, lowercase, no userinfo/path/query/
 * hash, default port omitted by URL.origin. http is allowed only for loopback
 * (unpackaged development servers).
 *
 * @param {string} rawOrigin
 * @param {{isPackaged?: boolean}} [opts]
 * @returns {string}
 */
function normalizeConnectionOrigin(rawOrigin, { isPackaged = false } = {}) {
  if (typeof rawOrigin !== 'string' || !rawOrigin) fail('ERR_ORIGIN_INVALID');
  let parsed;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    fail('ERR_ORIGIN_INVALID');
  }
  if (parsed.username || parsed.password) fail('ERR_ORIGIN_USERINFO');
  if (parsed.pathname && parsed.pathname !== '/') fail('ERR_ORIGIN_PATH');
  if (parsed.search) fail('ERR_ORIGIN_QUERY');
  if (parsed.hash) fail('ERR_ORIGIN_PATH');
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') fail('ERR_ORIGIN_SCHEME');
  if (!parsed.hostname) fail('ERR_ORIGIN_INVALID');
  if (parsed.protocol === 'http:') {
    if (isPackaged) fail('ERR_ORIGIN_SCHEME');
    if (!isLoopbackHostname(parsed.hostname)) fail('ERR_ORIGIN_LOOPBACK_HTTP');
  }
  // Reject raw percent-encoding in the origin (URL would accept some).
  if (/%[0-9A-Fa-f]{2}/.test(rawOrigin)) fail('ERR_ORIGIN_ENCODED');
  return parsed.origin;
}

/** @param {unknown} pin */
function isValidSpkiPin(pin) {
  return typeof pin === 'string' && SPKI_PIN_RE.test(pin);
}

/** @param {unknown} invite */
function isValidInviteCode(invite) {
  return typeof invite === 'string' && INVITE_CODE_RE.test(invite);
}

/**
 * Build the canonical connection string.
 *
 * @param {{origin: string, pin?: string|null, invite?: string|null, isPackaged?: boolean}} opts
 * @returns {string}
 */
function buildConnectionString({ origin, pin = null, invite = null, isPackaged = false } = {}) {
  const normalized = normalizeConnectionOrigin(origin, { isPackaged });
  if (pin !== null && pin !== undefined) {
    if (!isValidSpkiPin(pin)) fail('ERR_PIN_INVALID');
    if (!normalized.startsWith('https://')) fail('ERR_PIN_REQUIRES_HTTPS');
  }
  if (invite !== null && invite !== undefined && !isValidInviteCode(invite)) {
    fail('ERR_INVITE_INVALID');
  }
  const parts = [];
  if (pin !== null && pin !== undefined) {
    parts.push(PARAM_PIN + '=' + encodeURIComponent(pin));
  }
  if (invite !== null && invite !== undefined) {
    parts.push(PARAM_INVITE + '=' + invite);
  }
  if (parts.length === 0) fail('ERR_FRAGMENT_EMPTY');
  const connectionString = normalized + '/#' + parts.join('&');
  if (connectionString.length > MAX_CONNECTION_STRING_LENGTH) {
    fail('ERR_CONNECTION_STRING_LENGTH');
  }
  return connectionString;
}

/**
 * Strict parser. Requires a pin and/or invite in the fragment.
 *
 * @param {string} rawInput
 * @param {{isPackaged?: boolean}} [opts]
 * @returns {{origin: string, pin: string|null, invite: string|null, connectionString: string}}
 */
function parseConnectionString(rawInput, { isPackaged = false } = {}) {
  if (typeof rawInput !== 'string') fail('ERR_ORIGIN_INVALID');
  if (rawInput.length > MAX_CONNECTION_STRING_LENGTH) fail('ERR_CONNECTION_STRING_LENGTH');
  if (/[\u0000-\u001f\u007f]/.test(rawInput)) fail('ERR_CONTROL_CHAR');
  if (/\s/.test(rawInput)) fail('ERR_WHITESPACE');

  const hashIndex = rawInput.indexOf('#');
  if (hashIndex < 0) fail('ERR_FRAGMENT_EMPTY');
  if (rawInput.indexOf('#', hashIndex + 1) !== -1) fail('ERR_FRAGMENT_SEGMENT');

  const rawOriginPart = rawInput.slice(0, hashIndex);
  const fragment = rawInput.slice(hashIndex + 1);
  if (!fragment) fail('ERR_FRAGMENT_EMPTY');

  // A trailing "/" is the canonical separator; URL accepts both.
  const origin = normalizeConnectionOrigin(
    rawOriginPart.replace(/\/$/, ''),
    { isPackaged }
  );

  const seen = new Set();
  let pin = null;
  let invite = null;

  for (const part of fragment.split('&')) {
    if (!part) fail('ERR_FRAGMENT_SEGMENT');
    const eq = part.indexOf('=');
    if (eq <= 0) fail('ERR_FRAGMENT_SEGMENT');
    const key = part.slice(0, eq);
    const value = part.slice(eq + 1);
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(key)) fail('ERR_UNKNOWN_PARAM');
    if (seen.has(key)) fail('ERR_DUPLICATE_PARAM');
    if (!value) fail('ERR_PARAM_EMPTY');
    seen.add(key);

    if (key === PARAM_PIN) {
      // Canonical percent-encoding only: decode once, then require that
      // re-encoding reproduces the exact input. This rejects a raw '/', a raw
      // '+', double-encoding and lowercase escape spelling.
      let decoded;
      try {
        decoded = decodeURIComponent(value);
      } catch {
        fail('ERR_PIN_ENCODING');
      }
      if (decoded.includes('#')) fail('ERR_PIN_VALUE_HAS_FRAGMENT');
      if (encodeURIComponent(decoded) !== value) fail('ERR_PIN_ENCODING');
      if (!isValidSpkiPin(decoded)) fail('ERR_PIN_INVALID');
      pin = decoded;
    } else if (key === PARAM_INVITE) {
      if (!isValidInviteCode(value)) fail('ERR_INVITE_INVALID');
      invite = value;
    } else {
      fail('ERR_UNKNOWN_PARAM');
    }
  }

  if (!pin && !invite) fail('ERR_FRAGMENT_EMPTY');
  if (pin && !origin.startsWith('https://')) fail('ERR_PIN_REQUIRES_HTTPS');

  return {
    origin,
    pin,
    invite,
    connectionString: buildConnectionString({ origin, pin, invite, isPackaged }),
  };
}

/**
 * Accept either a plain server address (no '#') or a full connection string.
 * Used by the Electron connect screen's single input.
 *
 * @param {string} rawInput
 * @param {{isPackaged?: boolean}} [opts]
 * @returns {{origin: string, pin: string|null, invite: string|null, connectionString: string|null}}
 */
function parseServerInput(rawInput, opts = {}) {
  if (typeof rawInput !== 'string' || !rawInput.trim()) fail('ERR_ORIGIN_INVALID');
  let trimmed = rawInput.trim();
  if (trimmed.includes('#')) return parseConnectionString(trimmed, opts);
  // A plain address may omit the scheme (192.168.1.100:3000); https is the
  // default, exactly like electron-client/security-policy.js
  // normalizeServerAddress().
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) trimmed = 'https://' + trimmed;
  return {
    origin: normalizeConnectionOrigin(trimmed, opts),
    pin: null,
    invite: null,
    connectionString: null,
  };
}

/**
 * Readable SPKI fingerprint: uppercase hex of the 32-byte SHA-256 digest,
 * grouped in 8 groups of 8 characters across two lines (what the admin panel,
 * CLI and connect screen show). It is the SAME bytes as the `sha256/<base64>`
 * pin, just a transcription-friendly rendering; compare it through a second
 * channel.
 *
 * @param {string} pin
 * @returns {{hex: string, grouped: string, lines: string[]}}
 */
function formatReadableSpkiPin(pin) {
  if (!isValidSpkiPin(pin)) fail('ERR_PIN_INVALID');
  const body = pin.slice(PIN_PREFIX.length);
  const bytes = Buffer.from(body, 'base64');
  if (bytes.length !== 32) fail('ERR_PIN_INVALID');
  const hex = bytes.toString('hex').toUpperCase();
  const groups = hex.match(/.{8}/g) || [];
  const lines = [groups.slice(0, 4).join(' '), groups.slice(4).join(' ')];
  return { hex, grouped: lines.join('\n'), lines };
}

/** Inverse of formatReadableSpkiPin (any case/spacing of the 64 hex chars). */
function spkiPinFromReadableHex(input) {
  const hex = String(input || '').replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
  if (hex.length !== 64) throw new ConnectionStringError('ERR_PIN_INVALID');
  const bytes = Buffer.from(hex, 'hex');
  if (bytes.length !== 32) throw new ConnectionStringError('ERR_PIN_INVALID');
  return PIN_PREFIX + bytes.toString('base64');
}

module.exports = {
  PIN_PREFIX,
  PIN_BODY_LENGTH,
  SPKI_PIN_RE,
  INVITE_CODE_LENGTH,
  INVITE_CODE_RE,
  MAX_CONNECTION_STRING_LENGTH,
  PARAM_PIN,
  PARAM_INVITE,
  ERROR_MESSAGES,
  ConnectionStringError,
  isLoopbackHostname,
  normalizeConnectionOrigin,
  isValidSpkiPin,
  isValidInviteCode,
  buildConnectionString,
  parseConnectionString,
  parseServerInput,
  formatReadableSpkiPin,
  spkiPinFromReadableHex,
};
