// utils/credentials.js
//
// Server side of the "the server never sees the password" scheme (F12).
//
// The browser (public/js/crypto/credentials.js) runs the scheme-3 derivation
// from docs/SECRET_KEY_DESIGN.md §5.1:
//     kdfOutput = PBKDF2-SHA256(password, kdf_salt, 600000, 32)
//     slot      = 16 Secret Key bytes, or 16 zero bytes when not set
//     master    = HKDF-SHA256(kdfOutput, salt=slot, info="Wire-KDF-Mix-v1")
//     authKey   = HKDF-SHA256(master, zero salt, info "Wire-Auth-v3")          -> sent to the server
//     wrapKey   = HKDF-SHA256(master, zero salt, info "Wire-Identity-Wrap-v3") -> never leaves the browser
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
const KDF_NAME = 'PBKDF2-SHA-256+HKDF-SHA-256+SK-v1';
const IDENTITY_KDF_NAME = KDF_NAME;
const IDENTITY_VERSION = 3;
const KDF_MIX_INFO = 'Wire-KDF-Mix-v1';
const AUTH_INFO = 'Wire-Auth-v3';
const WRAP_INFO = 'Wire-Identity-Wrap-v3';
const SECRET_KEY_SLOT_BYTES = 16;

// Retained only for the legacy credential-migration module, which is removed
// in the next commit.
const LEGACY_IDENTITY_KDF_NAME = 'PBKDF2-SHA-256+HKDF-SHA-256';
const LEGACY_IDENTITY_VERSION = 2;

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

// Node twin of public/js/crypto/credentials.js deriveCredentials() (scheme 3).
// Validation mirrors the browser function; master and kdfOutput are zeroed
// before returning, and secretKeyBytes is never modified by this function.
function deriveCredentialsNode(password, saltB64, iterations = KDF_ITERATIONS, secretKeyBytes = null) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('Password is required');
  }
  if (!Number.isInteger(iterations) || iterations < KDF_ITERATIONS) {
    throw new Error('Refusing a weaker KDF than the client minimum');
  }
  if (typeof saltB64 !== 'string' || !saltB64) {
    throw new Error('Invalid Base64 data');
  }
  // Match atob()'s standard-base64 refusal in the browser twin.
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(saltB64) || saltB64.length % 4 !== 0) {
    throw new Error('Invalid Base64 data');
  }
  const salt = Buffer.from(saltB64, 'base64');
  if (salt.length !== KDF_SALT_BYTES) {
    throw new Error('Invalid KDF salt length');
  }

  const slot = Buffer.alloc(SECRET_KEY_SLOT_BYTES);
  if (secretKeyBytes !== null && secretKeyBytes !== undefined) {
    if (
      !(secretKeyBytes instanceof Uint8Array) ||
      secretKeyBytes.length !== SECRET_KEY_SLOT_BYTES
    ) {
      throw new Error('Invalid Secret Key slot length');
    }
    slot.set(secretKeyBytes);
  }

  const kdfOutput = crypto.pbkdf2Sync(
    Buffer.from(password, 'utf8'), salt, iterations, 32, 'sha256'
  );
  let master = null;
  try {
    master = Buffer.from(crypto.hkdfSync(
      'sha256', kdfOutput, slot, Buffer.from(KDF_MIX_INFO), 32
    ));
    const zeroSalt = Buffer.alloc(32);
    const auth = Buffer.from(crypto.hkdfSync(
      'sha256', master, zeroSalt, Buffer.from(AUTH_INFO), 32
    ));
    const wrap = Buffer.from(crypto.hkdfSync(
      'sha256', master, zeroSalt, Buffer.from(WRAP_INFO), 32
    ));
    const authKey = toB64Url(auth);
    auth.fill(0);
    return { authKey, wrapKey: wrap };
  } finally {
    kdfOutput.fill(0);
    if (master) master.fill(0);
    slot.fill(0);
  }
}

// Validates a v3 identity wrapper sent by the browser. It must be wrapped with
// the account's own KDF parameters (identity.salt === users.kdf_salt).
function validateIdentityV3(identity, accountSalt, accountIterations) {
  if (!identity || typeof identity !== 'object' || Array.isArray(identity)) {
    return { ok: false, error: 'Invalid identity data' };
  }
  const { encryptedPrivateKey, kdf, kdfParams, salt, iv, version } = identity;
  if (
    typeof encryptedPrivateKey !== 'string' ||
    !encryptedPrivateKey.trim() ||
    kdf !== KDF_NAME ||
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

// Legacy v2 wrapper validation, kept only until the credential-migration
// module is deleted.
function validateIdentityV2(identity, accountSalt, accountIterations) {
  if (!identity || typeof identity !== 'object' || Array.isArray(identity)) {
    return { ok: false, error: 'Invalid identity data' };
  }
  const { encryptedPrivateKey, kdf, kdfParams, salt, iv, version } = identity;
  if (
    typeof encryptedPrivateKey !== 'string' ||
    !encryptedPrivateKey.trim() ||
    kdf !== LEGACY_IDENTITY_KDF_NAME ||
    !kdfParams ||
    typeof kdfParams !== 'object' ||
    Array.isArray(kdfParams) ||
    !isValidIterations(kdfParams.iterations) ||
    kdfParams.hash !== 'SHA-256' ||
    typeof iv !== 'string' ||
    !iv.trim() ||
    version !== LEGACY_IDENTITY_VERSION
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
  KDF_NAME,
  IDENTITY_KDF_NAME,
  IDENTITY_VERSION,
  KDF_MIX_INFO,
  AUTH_INFO,
  WRAP_INFO,
  SECRET_KEY_SLOT_BYTES,
  isValidAuthKey,
  isValidKdfSalt,
  isValidIterations,
  fakeKdfSalt,
  FAKE_KDF_SALT_LABEL,
  newKdfSalt,
  validateIdentityV2,
  validateIdentityV3,
  deriveCredentialsNode,
};
