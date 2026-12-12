// utils/credentials.js
//
// Server side of the "the server never sees the password" scheme (F12).
//
// The browser (public/js/crypto/credentials.js) runs
//     master  = PBKDF2-SHA256(password, kdf_salt, 600000)
//     authKey = HKDF-SHA256(master, info "Wire-Auth-v1")          -> sent to the server
//     wrapKey = HKDF-SHA256(master, info "Wire-Identity-Wrap-v1") -> never leaves the browser
// The server only ever receives `authKey` (43 base64url chars), treats it exactly
// like a password (bcrypt, see utils/password.js) and cannot compute wrapKey from
// it: HKDF outputs under different info labels are independent.
//
// This file validates what the browser sends, serves the per-account salt, and
// contains a Node implementation of the same derivation for the two places where
// the SERVER HOST itself is handed a plaintext password by its operator (the
// first-run setup wizard and the DEFAULT_ADMIN_PASS seed). It must stay
// byte-identical to the browser module (tests/groups/group-hardening-f12 checks).

const crypto = require('crypto');
const constants = require('../config/constants');

const KDF_ITERATIONS = 600000;
const KDF_SALT_BYTES = 16;
const AUTH_INFO = 'Wire-Auth-v1';
const WRAP_INFO = 'Wire-Identity-Wrap-v1';
const IDENTITY_KDF_NAME = 'PBKDF2-SHA-256+HKDF-SHA-256';
const IDENTITY_VERSION = 2;

const AUTH_KEY_RE = /^[A-Za-z0-9_-]{43}$/;

function isValidAuthKey(v) {
  return typeof v === 'string' && AUTH_KEY_RE.test(v);
}

function isValidKdfSalt(v) {
  if (typeof v !== 'string' || !/^[A-Za-z0-9+/]{22}==$/.test(v)) return false;
  return Buffer.from(v, 'base64').length === KDF_SALT_BYTES;
}

function isValidIterations(n) {
  return Number.isInteger(n) && n >= KDF_ITERATIONS && n <= 10_000_000;
}

// Served before login for names that do not exist, so "unknown user" looks like
// "known user": a deterministic salt only the server can compute. Keyed ONLY
// by the independent KDF_FAKE_SALT_SECRET (never JWT_SECRET — rotating the
// JWT secret must not change fake salts, or the change itself becomes a
// real-vs-fake oracle). HMAC-SHA256 under that secret with a fixed domain
// label; first KDF_SALT_BYTES bytes, standard base64 — same output shape as
// a real salt. See docs/FAKE_SALT_SECRET_DESIGN.md.
const FAKE_KDF_SALT_LABEL = 'wire-fake-kdf-salt-v1|';

function fakeKdfSalt(username) {
  const mac = crypto.createHmac('sha256', constants.KDF_FAKE_SALT_SECRET)
    .update(FAKE_KDF_SALT_LABEL + String(username).toLowerCase())
    .digest();
  return mac.subarray(0, KDF_SALT_BYTES).toString('base64');
}

function toB64Url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Node twin of public/js/crypto/credentials.js deriveCredentials().
function deriveCredentialsNode(password, saltB64, iterations = KDF_ITERATIONS) {
  const master = crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), Buffer.from(saltB64, 'base64'), iterations, 32, 'sha256');
  const zeroSalt = Buffer.alloc(32);
  const authKey = Buffer.from(crypto.hkdfSync('sha256', master, zeroSalt, Buffer.from(AUTH_INFO), 32));
  const wrapKey = Buffer.from(crypto.hkdfSync('sha256', master, zeroSalt, Buffer.from(WRAP_INFO), 32));
  master.fill(0);
  return { authKey: toB64Url(authKey), wrapKey };
}

// Validates a v2 identity wrapper sent by the browser. It must be wrapped with
// the account's own KDF parameters (identity.salt === users.kdf_salt).
function validateIdentityV2(identity, accountSalt, accountIterations) {
  if (!identity || typeof identity !== 'object' || Array.isArray(identity)) {
    return { ok: false, error: 'Invalid identity data' };
  }
  const { encryptedPrivateKey, kdf, kdfParams, salt, iv, version } = identity;
  if (
    typeof encryptedPrivateKey !== 'string' ||
    !encryptedPrivateKey.trim() ||
    kdf !== IDENTITY_KDF_NAME ||
    !kdfParams ||
    typeof kdfParams !== 'object' ||
    Array.isArray(kdfParams) ||
    !isValidIterations(kdfParams.iterations) ||
    kdfParams.hash !== 'SHA-256' ||
    typeof iv !== 'string' ||
    !iv.trim() ||
    version !== IDENTITY_VERSION
  ) {
    return { ok: false, error: 'Invalid encrypted identity data' };
  }
  if (salt !== accountSalt || kdfParams.iterations !== accountIterations) {
    return { ok: false, error: 'Identity must be wrapped with the account KDF parameters' };
  }
  return {
    ok: true,
    value: {
      encryptedPrivateKey: encryptedPrivateKey.trim(),
      kdf,
      kdfParams: { iterations: kdfParams.iterations, hash: kdfParams.hash },
      salt,
      iv: iv.trim(),
      version
    }
  };
}

function newKdfSalt() {
  return crypto.randomBytes(KDF_SALT_BYTES).toString('base64');
}

module.exports = {
  KDF_ITERATIONS,
  IDENTITY_KDF_NAME,
  IDENTITY_VERSION,
  isValidAuthKey,
  isValidKdfSalt,
  isValidIterations,
  fakeKdfSalt,
  FAKE_KDF_SALT_LABEL,
  newKdfSalt,
  validateIdentityV2,
  deriveCredentialsNode,
};
