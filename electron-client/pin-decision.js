'use strict';

/**
 * Signed-certificate pinning decision logic for the bundled Electron client
 * (roadmap 10.2).
 *
 * Pure module: no Electron import, so the whole decision matrix is
 * unit-testable in plain Node. `main.js` / `server-session.js` only turn a
 * decision into Electron's verify-proc callback value; they contain no
 * security-relevant branching of their own.
 *
 * What is pinned: the SPKI (Subject Public Key Info) SHA-256 of the leaf
 * certificate, expressed as the same `sha256/<base64>` string the server-side
 * helper (utils/tlsSetup.js `spkiFingerprint`) and `npm run admin -- tls
 * fingerprint` print. Pinning the SPKI rather than the whole certificate means
 * renewing a certificate for the SAME key does not change the pin.
 *
 * Decision matrix (see decidePin):
 *   no pin stored for the session's server origin .... default verification
 *   request host != the session's server origin host . default verification
 *   presented SPKI == stored pin ..................... accept (result 0)
 *   presented SPKI != stored pin ..................... reject (-2), no fallback
 *
 * "default verification" is Electron's `callback(-3)` — use Chromium's own
 * verification result. That is how a public-CA server keeps working exactly
 * as it does today while nothing is pinned for it.
 */

const crypto = require('crypto');

/** Pin prefix. Kept identical to utils/tlsSetup.js `spkiFingerprint`. */
const SPKI_PIN_PREFIX = 'sha256/';
/** Length of the base64 body of a SHA-256 digest (32 bytes + padding). */
const SPKI_BASE64_LENGTH = 44;
/**
 * Strict pin format: "sha256/" + exactly 44 base64 characters ending in
 * "=" (a 32-byte digest). No whitespace, no other hash names, no hex form.
 * Anything else is treated as "no pin" by the store and rejected at input.
 */
const SPKI_PIN_RE = /^sha256\/[A-Za-z0-9+/]{43}=$/;

/** Only pins that came from a human pasting the admin-provided value. */
const PIN_SOURCE_MANUAL = 'manual';

const ACTION_ACCEPT = 'accept';
const ACTION_REJECT = 'reject';
const ACTION_DEFAULT = 'default';

const REASON_NO_PIN = 'no-pin';
const REASON_OTHER_HOST = 'other-host';
const REASON_PIN_MATCH = 'pin-match';
const REASON_PIN_MISMATCH = 'pin-mismatch';
const REASON_INVALID_PIN = 'invalid-pin';
const REASON_PRESENTED_PIN_UNAVAILABLE = 'presented-pin-unavailable';
const REASON_INVALID_ORIGIN = 'invalid-origin';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

/**
 * Is `pin` a syntactically valid SPKI pin?
 *
 * @param {unknown} pin
 * @returns {boolean}
 */
function isValidSpkiPin(pin) {
  return typeof pin === 'string' && SPKI_PIN_RE.test(pin);
}

/**
 * Normalize a hostname for comparison: lowercase, no IPv6 brackets.
 *
 * @param {unknown} hostname
 * @returns {string}
 */
function normalizeHostname(hostname) {
  if (typeof hostname !== 'string') return '';
  return hostname.replace(/^\[|\]$/g, '').toLowerCase();
}

/**
 * Validate and normalize a bare server origin.
 *
 * The value is the same one server-endpoint.js / security-policy.js produce:
 * scheme://host:port, lowercase, no userinfo/path/query/hash, default port
 * omitted by URL.origin.
 *
 * @param {unknown} rawOrigin
 * @returns {string} normalized origin
 * @throws {Error} if it is not a bare http(s) origin
 */
function normalizeOrigin(rawOrigin) {
  if (typeof rawOrigin !== 'string' || rawOrigin.length === 0) {
    throw new Error('server origin is required');
  }
  let url;
  try {
    url = new URL(rawOrigin);
  } catch {
    throw new Error('invalid server origin');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('server origin must be http(s)');
  }
  if (url.username || url.password) {
    throw new Error('server origin must not include userinfo');
  }
  if ((url.pathname && url.pathname !== '/') || url.search || url.hash) {
    throw new Error('server origin must not include a path, query or hash');
  }
  // URL normalizes the host to lowercase and drops the default port.
  return url.origin;
}

/**
 * The hostname part of a normalized server origin, lowercase, IPv6 brackets
 * stripped (Electron's verify-proc `request.hostname` is bracket-free too).
 *
 * @param {string} origin
 * @returns {string}
 */
function hostnameOfOrigin(origin) {
  return normalizeHostname(new URL(normalizeOrigin(origin)).hostname);
}

/**
 * True for a loopback host (http is only allowed there in unpackaged builds).
 *
 * @param {string} hostname
 * @returns {boolean}
 */
function isLoopbackHostname(hostname) {
  return LOOPBACK_HOSTS.has(normalizeHostname(hostname));
}

/**
 * Compute the SPKI pin of a PEM leaf certificate.
 *
 * Uses Node's built-in X509 parser and exports the SubjectPublicKeyInfo DER
 * exactly like utils/tlsSetup.js does, so the two implementations are
 * interchangeable (there is a repo-level cross-check test for that).
 *
 * @param {unknown} pem - PEM encoded certificate
 * @returns {string} "sha256/<base64>"
 * @throws {Error} if the PEM cannot be parsed
 */
function spkiPinFromCertificatePem(pem) {
  if (typeof pem !== 'string' || !pem.includes('BEGIN CERTIFICATE')) {
    throw new Error('certificate PEM is required');
  }
  let cert;
  try {
    cert = new crypto.X509Certificate(pem);
  } catch (err) {
    throw new Error('certificate could not be parsed: ' + err.message);
  }
  const spkiDer = cert.publicKey.export({ type: 'spki', format: 'der' });
  const digest = crypto.createHash('sha256').update(spkiDer).digest();
  return SPKI_PIN_PREFIX + digest.toString('base64');
}

/**
 * The pin decision for one certificate verification.
 *
 * @param {object} input
 * @param {string} input.hostname - request hostname from Electron's verify proc
 * @param {string} input.presentedPin - SPKI pin of the presented leaf cert
 *   ('' when the certificate could not be parsed)
 * @param {string|null|undefined} input.pinnedPin - stored pin for the
 *   session's server origin, if any
 * @param {string} input.serverOrigin - the origin this session serves
 * @returns {{action: string, reason: string}}
 */
function decidePin({ hostname, presentedPin, pinnedPin, serverOrigin }) {
  let origin;
  try {
    origin = normalizeOrigin(serverOrigin);
  } catch {
    return { action: ACTION_DEFAULT, reason: REASON_INVALID_ORIGIN };
  }

  // Nothing pinned for this session's server: behave exactly like a normal
  // browser (Chromium's own result), so public-CA servers are unaffected.
  if (!pinnedPin) {
    return { action: ACTION_DEFAULT, reason: REASON_NO_PIN };
  }

  // A pin that fails strict validation is treated as no pin at all; the pin
  // store already refuses to persist such values, this is defense in depth.
  if (!isValidSpkiPin(pinnedPin)) {
    return { action: ACTION_DEFAULT, reason: REASON_INVALID_PIN };
  }

  // Only the host this session was created for is pinned. The session itself
  // is per-origin (persist:wire-server:<hash>); anything else that happens to
  // traverse it gets Chromium's normal verification. Note: Electron's verify
  // proc request only exposes the hostname, not the port — port granularity
  // comes from the per-origin session partition, which is the only session
  // bundled-mode page content is ever loaded in.
  const pinnedHost = normalizeHostname(new URL(origin).hostname);
  if (normalizeHostname(hostname) !== pinnedHost) {
    return { action: ACTION_DEFAULT, reason: REASON_OTHER_HOST };
  }

  if (!isValidSpkiPin(presentedPin)) {
    // We could not derive the presented key; never accept on this branch.
    return { action: ACTION_REJECT, reason: REASON_PRESENTED_PIN_UNAVAILABLE };
  }

  if (presentedPin === pinnedPin) {
    // Deliberately ignores expiry, not-yet-valid, hostname mismatch and
    // unknown issuer: identity is proven by the key itself.
    return { action: ACTION_ACCEPT, reason: REASON_PIN_MATCH };
  }

  // Hard reject, no CA fallback and no "accept anyway" path in the client.
  return { action: ACTION_REJECT, reason: REASON_PIN_MISMATCH };
}

module.exports = {
  SPKI_PIN_PREFIX,
  SPKI_BASE64_LENGTH,
  SPKI_PIN_RE,
  PIN_SOURCE_MANUAL,
  ACTION_ACCEPT,
  ACTION_REJECT,
  ACTION_DEFAULT,
  REASON_NO_PIN,
  REASON_OTHER_HOST,
  REASON_PIN_MATCH,
  REASON_PIN_MISMATCH,
  REASON_INVALID_PIN,
  REASON_PRESENTED_PIN_UNAVAILABLE,
  REASON_INVALID_ORIGIN,
  isValidSpkiPin,
  normalizeHostname,
  normalizeOrigin,
  hostnameOfOrigin,
  isLoopbackHostname,
  spkiPinFromCertificatePem,
  decidePin,
};
