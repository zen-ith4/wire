// services/securityEvents.service.js
//
// Roadmap 11.3: the account holder's own security-event log
// (user_security_events, database/credentialSchema.js).
//
// WHAT THIS IS: a small, self-readable record of security-relevant actions
// on an account, so Settings can show "last recovery / last password
// change" and the client can show a one-time "someone recovered your
// account" notice at the next login. It is NOT an admin audit trail
// (services/adminAudit.service.js serves that, with a different actor
// model) and not a forensic log.
//
// RULES (enforced here, tested in tests/security-events-server.test.mjs):
//   * The allowlist below is the ONLY source of truth for kinds. An
//     unknown or shape-invalid kind is a programming error and throws;
//     nothing user-supplied ever becomes a kind.
//   * Rows carry NO IP, user agent, request path or free text. Every value
//     is server-controlled (kind from the allowlist, created_at from the
//     EFFECTIVE clock in utils/clock.js).
//   * Events are written INSIDE the transaction that performs the action,
//     so an event exists iff the action committed; a rolled-back action
//     leaves no event. recordSecurityEvent() inserts and prunes in the
//     same transaction (it opens one only if the caller did not).
//   * Only AUTHENTICATED actions are recorded. In particular a failed
//     recovery 2FA prompt is recorded only AFTER the correct Recovery Key
//     auth output was presented (the caller enforces that), never for an
//     unauthenticated guess.
//   * Per-kind cap: the LAST 20 rows of each kind per user. Pruning is
//     per-kind, so flooding one kind can never evict another kind's rows.
//   * Reads are always scoped by user_id; there is no cross-user read path.

const { getDb } = require('../config/database');
const { effectiveSqlTimestamp } = require('../utils/clock');

// The allowlist. Adding a kind is a code review, not a schema change.
const SECURITY_EVENT_KINDS = Object.freeze([
  'recovery_key_set',
  'recovery_key_replaced',
  'recovery_key_removed',
  'recovered',
  'recovery_2fa_failed',
  'password_changed',
  'identity_rotated',
  'logout_all',
  'session_revoked',
  'sessions_revoked_others',
  // Roadmap 13.2b: Secret Key lifecycle. The client UI that renders labels
  // for these kinds ships in 13.3; the server records them from 13.2b on.
  'secret_key_enabled',
  'secret_key_rotated',
  'secret_key_disabled',
  'secret_key_recovery_reset',
]);

const SECURITY_EVENT_KINDS_SET = new Set(SECURITY_EVENT_KINDS);

// Mirrors the CHECK in database/credentialSchema.js.
const SECURITY_EVENT_KIND_MAX_LENGTH = 40;
const SECURITY_EVENT_KIND_RE = /^[a-z0-9_]{1,40}$/;

// Last N rows kept per (user, kind). Pruned in the same transaction as the
// insert, so the table is bounded independently for every kind.
const SECURITY_EVENT_CAP_PER_KIND = 20;

// GET /api/me/security-events returns at most this many rows (newest
// first) — enough for the notice logic and the Settings list.
const SECURITY_EVENT_READ_LIMIT = 50;

function isKnownSecurityEventKind(kind) {
  return typeof kind === 'string' && SECURITY_EVENT_KINDS_SET.has(kind);
}

function isShapeValidSecurityEventKind(kind) {
  return (
    typeof kind === 'string' &&
    kind.length <= SECURITY_EVENT_KIND_MAX_LENGTH &&
    SECURITY_EVENT_KIND_RE.test(kind)
  );
}

function writeEvent(db, userId, kind, createdAt) {
  db.prepare(`
    INSERT INTO user_security_events (user_id, kind, created_at)
    VALUES (?, ?, ?)
  `).run(userId, kind, createdAt);

  // Keep only the newest SECURITY_EVENT_CAP_PER_KIND rows of THIS kind.
  db.prepare(`
    DELETE FROM user_security_events
    WHERE user_id = ?
      AND kind = ?
      AND id NOT IN (
        SELECT id FROM user_security_events
        WHERE user_id = ? AND kind = ?
        ORDER BY id DESC
        LIMIT ?
      )
  `).run(userId, kind, userId, kind, SECURITY_EVENT_CAP_PER_KIND);
}

// Records one event. MUST be called from inside the transaction that
// changes the account state (better-sqlite3 nests the inner transaction as
// a savepoint if one is already open, so this call itself always stays
// atomic with its caller when a transaction is open). If no transaction is
// open, this opens one so insert+prune cannot be split.
function recordSecurityEvent(db, userId, kind, createdAt = effectiveSqlTimestamp()) {
  if (!isKnownSecurityEventKind(kind)) {
    throw new Error(`Unknown security event kind: ${String(kind)}`);
  }

  const handle = db || getDb();

  if (handle.inTransaction) {
    writeEvent(handle, userId, kind, createdAt);
    return;
  }

  handle.transaction(() => writeEvent(handle, userId, kind, createdAt))();
}

// The caller's own events, newest first, {kind, createdAt} ONLY.
function listSecurityEvents(userId, { limit = SECURITY_EVENT_READ_LIMIT } = {}) {
  const rows = getDb()
    .prepare(`
      SELECT kind, created_at
      FROM user_security_events
      WHERE user_id = ?
      ORDER BY id DESC
      LIMIT ?
    `)
    .all(userId, Number.isInteger(limit) && limit > 0 ? limit : SECURITY_EVENT_READ_LIMIT);

  return rows.map((row) => ({ kind: row.kind, createdAt: row.created_at }));
}

// Newest event of any of the given kinds, or null. Used by the recovery
// flow to decide whether a fresh Recovery Key must be enrolled.
function latestSecurityEvent(userId, kinds = SECURITY_EVENT_KINDS) {
  const known = kinds.filter(isKnownSecurityEventKind);
  if (known.length === 0) return null;

  const placeholders = known.map(() => '?').join(', ');
  const row = getDb()
    .prepare(`
      SELECT kind, created_at
      FROM user_security_events
      WHERE user_id = ? AND kind IN (${placeholders})
      ORDER BY id DESC
      LIMIT 1
    `)
    .get(userId, ...known);

  return row ? { kind: row.kind, createdAt: row.created_at } : null;
}

module.exports = {
  SECURITY_EVENT_KINDS,
  SECURITY_EVENT_KIND_MAX_LENGTH,
  SECURITY_EVENT_CAP_PER_KIND,
  SECURITY_EVENT_READ_LIMIT,
  isKnownSecurityEventKind,
  isShapeValidSecurityEventKind,
  recordSecurityEvent,
  listSecurityEvents,
  latestSecurityEvent,
};
