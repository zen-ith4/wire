// services/recoveryKey.service.js
//
// Roadmap 11.2: server side of Recovery Key enrolment (the recovery_keys
// table in database/credentialSchema.js). The server stores ONLY:
//   - the client's wrapped record (version/iv/ciphertext, base64),
//   - the identity public key the record is bound to, and
//   - recovery_auth_hash = SHA-256 hex of the 32-byte recoveryAuthKey
//     (the codebase hash style — see hashRecoveryCode in
//     services/totp.service.js).
// It never receives the Recovery Key itself or the wrap key derived from
// it; nothing secret is logged anywhere in this module.
//
// Recovery login (start/verify, tickets) is roadmap 11.3 and deliberately
// absent here: this service only enrols, reports status, replaces and
// removes the record.

const crypto = require('crypto');
const { getDb } = require('../config/database');
const { recordSecurityEvent } = require('./securityEvents.service');

const RECOVERY_RECORD_VERSION = 1;
// The identity wrapper version a recovery record may be bound to (scheme 3 is
// the only format that exists; see utils/credentials.js).
const RECOVERY_IDENTITY_VERSION = 3;
const RECOVERY_AUTH_KEY_BYTES = 32;
const RECOVERY_IV_BYTES = 12;
const RECOVERY_PUBLIC_KEY_BYTES = 32;
// Decoded-ciphertext bound, mirrored by the CHECK in credentialSchema.js
// (1368 base64 chars). A v1 container with its single X25519 PKCS#8 entry
// is 61 plaintext bytes + 16 tag bytes = 77 bytes; 1024 leaves generous
// headroom for reserved-entry growth while keeping the column bounded.
const RECOVERY_CIPHERTEXT_MAX_BYTES = 1024;
const RECOVERY_CIPHERTEXT_MIN_BYTES = 17; // at least 1 plaintext byte + GCM tag

const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

// Strict canonical base64: correct alphabet, padding only at the end, and
// decoding then re-encoding reproduces the input exactly (so non-canonical
// trailing bits / missing padding / whitespace are all refused). Returns a
// Buffer, or null when invalid or not exactly `expectedBytes` (when given).
function strictBase64ToBuffer(value, expectedBytes) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length % 4 !== 0 ||
    !STRICT_BASE64_RE.test(value)
  ) {
    return null;
  }
  let buf;
  try {
    buf = Buffer.from(value, 'base64');
  } catch {
    return null;
  }
  if (buf.toString('base64') !== value) {
    return null;
  }
  if (expectedBytes !== undefined && buf.length !== expectedBytes) {
    return null;
  }
  return buf;
}

function isValidRecoveryAuthKey(value) {
  return strictBase64ToBuffer(value, RECOVERY_AUTH_KEY_BYTES) !== null;
}

function isValidRecoveryPublicKey(value) {
  return strictBase64ToBuffer(value, RECOVERY_PUBLIC_KEY_BYTES) !== null;
}

// Validates {version, iv, ciphertext} and returns the normalized record to
// store, or null. The record itself is opaque to the server (it cannot
// decrypt it); this bounds its shape only.
function validateRecoveryRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return null;
  }
  const { version, iv, ciphertext } = record;
  if (version !== RECOVERY_RECORD_VERSION) {
    return null;
  }
  if (!strictBase64ToBuffer(iv, RECOVERY_IV_BYTES)) {
    return null;
  }
  const ct = strictBase64ToBuffer(ciphertext);
  if (
    !ct ||
    ct.length < RECOVERY_CIPHERTEXT_MIN_BYTES ||
    ct.length > RECOVERY_CIPHERTEXT_MAX_BYTES
  ) {
    return null;
  }
  return { version, iv, ciphertext };
}

// SHA-256 hex of the raw 32 recoveryAuthKey bytes (codebase hash style).
function hashRecoveryAuthKey(recoveryAuthKeyB64) {
  const bytes = strictBase64ToBuffer(recoveryAuthKeyB64, RECOVERY_AUTH_KEY_BYTES);
  if (!bytes) {
    return null;
  }
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

// Roadmap 11.4: the new-Recovery-Key payload used by the atomic replacement
// flows (`POST /api/auth/recovery/complete` and identity rotation). It
// mirrors the recovery-related field names of `PUT /api/me/recovery-key`
// (`recovery_auth_key`, `record`, `identity_public_key`) and validates them
// with the exact same helpers. `identity_public_key` is still checked
// against the in-transaction account/public key by the caller; this function
// only validates the shape. Returns a normalized object or null.
function validateNewRecoveryKeyPayload(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const recoveryAuthHash = hashRecoveryAuthKey(value.recovery_auth_key);
  const record = validateRecoveryRecord(value.record);
  const publicKey = strictBase64ToBuffer(value.identity_public_key, RECOVERY_PUBLIC_KEY_BYTES);
  if (!recoveryAuthHash || !record || !publicKey) {
    return null;
  }
  return {
    recoveryAuthHash,
    record,
    identityPublicKey: value.identity_public_key,
  };
}

function getRecoveryKeyRow(userId) {
  return getDb()
    .prepare(
      'SELECT user_id, version, iv, ciphertext, public_key, recovery_auth_hash, created_at FROM recovery_keys WHERE user_id = ?'
    )
    .get(userId);
}

// Status exposed to the account owner: enabled/createdAt/version ONLY —
// never the record, the hash, or the public key.
function getRecoveryKeyStatus(userId) {
  const row = getDb()
    .prepare('SELECT version, created_at FROM recovery_keys WHERE user_id = ?')
    .get(userId);
  if (!row) {
    return { enabled: false, createdAt: null, version: null };
  }
  return { enabled: true, createdAt: row.created_at, version: row.version };
}

// Stores (or replaces) the record in ONE transaction. A replace overwrites
// recovery_auth_hash in the same statement, so the previous Recovery
// Key's auth hash stops being valid atomically with the new record.
// `createdAt` is the effective-clock SQL timestamp (utils/clock.js).
//
// ROADMAP 11.3 follow-up (race fix, the 11.2 review finding): the identity
// public key is RE-READ and compared with the caller's inside this same
// transaction, and the stored row takes the public key from that in-
// transaction read — never from a value the caller or an earlier handler
// read before an `await`. Otherwise a concurrent identity rotation
// (me.controller.js:rotateIdentityKey deletes this row in its own
// transaction) could land in the password-verification window: the
// handler would then upsert a record bound to the OLD key that survives
// the rotation, i.e. a Recovery Key pointing at an identity that no
// longer exists. better-sqlite3 transactions are synchronous, so nothing
// can interleave between the read and the write here.
//
// Returns {ok:true, status} or {ok:false, reason} where reason is one of
// 'no_identity' | 'identity_v1' | 'public_key_mismatch'. Sends nothing:
// the controller maps the reason to its frozen error bodies.
function upsertRecoveryKey(userId, { record, identityPublicKey, recoveryAuthHash, createdAt }) {
  const db = getDb();
  const run = db.transaction(() => {
    const identity = db
      .prepare('SELECT public_key, version FROM identity_keys WHERE user_id = ?')
      .get(userId);

    if (!identity) {
      return { ok: false, reason: 'no_identity' };
    }
    if (identity.version !== RECOVERY_IDENTITY_VERSION) {
      return { ok: false, reason: 'identity_v1' };
    }

    const storedPublicKey = strictBase64ToBuffer(identity.public_key, RECOVERY_PUBLIC_KEY_BYTES);
    const suppliedPublicKey = strictBase64ToBuffer(identityPublicKey, RECOVERY_PUBLIC_KEY_BYTES);
    if (
      !storedPublicKey ||
      !suppliedPublicKey ||
      !crypto.timingSafeEqual(suppliedPublicKey, storedPublicKey)
    ) {
      return { ok: false, reason: 'public_key_mismatch' };
    }

    // Roadmap 11.3: the security event belongs to the same transaction as
    // the record it describes, and "set" vs "replaced" is decided from the
    // row that actually exists right now (inside the transaction).
    const hadRecord = Boolean(
      db.prepare('SELECT 1 AS x FROM recovery_keys WHERE user_id = ?').get(userId)
    );

    db.prepare(`
      INSERT INTO recovery_keys (user_id, version, iv, ciphertext, public_key, recovery_auth_hash, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        version = excluded.version,
        iv = excluded.iv,
        ciphertext = excluded.ciphertext,
        public_key = excluded.public_key,
        recovery_auth_hash = excluded.recovery_auth_hash,
        created_at = excluded.created_at
    `).run(
      userId,
      record.version,
      record.iv,
      record.ciphertext,
      identity.public_key.trim(),
      recoveryAuthHash,
      createdAt
    );

    recordSecurityEvent(
      db,
      userId,
      hadRecord ? 'recovery_key_replaced' : 'recovery_key_set',
      createdAt
    );

    return { ok: true, status: { enabled: true, createdAt, version: record.version } };
  });
  return run();
}

function deleteRecoveryKeyRow(db, userId) {
  return db
    .prepare('DELETE FROM recovery_keys WHERE user_id = ?')
    .run(userId).changes;
}

// Removes the record and, ONLY when a row was actually removed, records the
// security event in the same transaction. Removing a missing record is
// idempotent and records nothing (11.2 behaviour: DELETE returns success).
//
// Roadmap 13.2b: a Secret Key depends on the Recovery Key as its only way
// back in, so the DELETE is refused while users.secret_key_enabled = 1
// (reason 'secret_key_enabled'), decided INSIDE the same transaction as the
// delete, and no security event is written. Disabling the Secret Key first
// restores the previous remove-anytime behaviour. The user-facing 409
// (code 'recovery_key_required') is mapped by controllers/me.controller.js.
function deleteRecoveryKey(userId) {
  const db = getDb();
  const run = db.transaction(() => {
    const account = db
      .prepare('SELECT secret_key_enabled FROM users WHERE id = ?')
      .get(userId);
    if (account && account.secret_key_enabled === 1) {
      return { ok: false, reason: 'secret_key_enabled' };
    }

    const removed = deleteRecoveryKeyRow(db, userId) > 0;
    if (removed) {
      recordSecurityEvent(db, userId, 'recovery_key_removed');
    }
    return { ok: true, removed };
  });
  return run();
}

module.exports = {
  RECOVERY_RECORD_VERSION,
  RECOVERY_IDENTITY_VERSION,
  RECOVERY_AUTH_KEY_BYTES,
  RECOVERY_IV_BYTES,
  RECOVERY_PUBLIC_KEY_BYTES,
  RECOVERY_CIPHERTEXT_MAX_BYTES,
  RECOVERY_CIPHERTEXT_MIN_BYTES,
  strictBase64ToBuffer,
  isValidRecoveryAuthKey,
  isValidRecoveryPublicKey,
  validateNewRecoveryKeyPayload,
  validateRecoveryRecord,
  hashRecoveryAuthKey,
  getRecoveryKeyRow,
  getRecoveryKeyStatus,
  upsertRecoveryKey,
  deleteRecoveryKey,
  deleteRecoveryKeyRow,
};
