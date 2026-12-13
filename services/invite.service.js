// services/invite.service.js
//
// Roadmap 07.3: registration invites.
//
// Security model
//   - An invite code is 32 random bytes (256 bits, well above the 128-bit
//     floor) encoded as 43 base64url characters. It is shown to the admin
//     exactly once, at create time, and is never stored in any form: only
//     its SHA-256 hex digest lives in the invites table.
//   - Consuming an invite is the ONLY write path to this table outside
//     admin create/revoke. Registration consumes the invite in the SAME
//     better-sqlite3 transaction as the user INSERT, guarded by
//       UPDATE ... WHERE uses < max_uses AND revoked_at IS NULL
//                    AND (expires_at IS NULL OR expires_at > ?)
//     with `changes === 1` as the consumption check. If any later step
//     fails (e.g. duplicate username), the transaction rolls back and the
//     invite is NOT consumed.
//   - Unknown code, used-up code, revoked code and expired code all throw
//     the same error (INVITE_NOT_VALID -> one identical 403 "Invalid
//     invite"). Every failure path does the same work first (SHA-256 of
//     the presented code plus one indexed lookup), so none of the four
//     states is distinguishable from the outside.
//   - expires_at and revoked_at are epoch milliseconds on the EFFECTIVE
//     clock (utils/clock.js effectiveNowMs()). The raw wall clock is never
//     read here, so a clock rollback or forward step cannot silently
//     resurrect or kill an invite.

const crypto = require('crypto');
const { getDb } = require('../config/database');
const { effectiveNowMs } = require('../utils/clock');

// 32 bytes -> 43 base64url characters. The format is a convenience check
// only; a malformed presented code still goes through the same hash +
// lookup + error path as a well-formed but invalid one.
const INVITE_CODE_BYTES = 32;
const INVITE_CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const INVITE_NOT_VALID = 'INVITE_NOT_VALID';
// Admin-facing limits, kept here so the API, the CLI and the docs agree.
const INVITE_LABEL_MAX = 100;
const INVITE_MAX_USES_LIMIT = 10000;

// The identical error thrown for unknown / used-up / revoked / expired /
// missing codes. One text, one status, mapped to 403 in the controller.
function inviteNotValidError() {
  const error = new Error('Invalid invite');
  error.code = INVITE_NOT_VALID;
  return error;
}

// A fresh code. Returns the plaintext code; callers must NOT log or store
// it — only hashInviteCode(code) belongs in the database.
function generateInviteCode() {
  return crypto.randomBytes(INVITE_CODE_BYTES).toString('base64url');
}

// The only stored form of a code: SHA-256 hex, same as the challenge-token
// and TOTP-secret storage pattern elsewhere in this server.
function hashInviteCode(code) {
  return crypto.createHash('sha256')
    .update(String(code), 'utf8')
    .digest('hex');
}

function isValidInviteCode(code) {
  return typeof code === 'string' && INVITE_CODE_PATTERN.test(code);
}

/**
 * Create an invite. Returns { id, label, max_uses, expires_at, code } where
 * `code` is the plaintext code — hand it to the admin exactly once, never
 * write it anywhere.
 */
function createInvite({ adminUserId, label = null, maxUses = 1, expiresAtMs = null } = {}) {
  const db = getDb();

  if (!Number.isInteger(adminUserId) || adminUserId <= 0) {
    throw new Error('Invalid admin user id');
  }

  if (label !== null) {
    if (typeof label !== 'string' || label.length > INVITE_LABEL_MAX || label.length < 1) {
      const error = new Error('Invalid invite label');
      error.code = 'INVALID_LABEL';
      throw error;
    }
  }

  const normalizedMaxUses = Number(maxUses);
  if (!Number.isInteger(normalizedMaxUses) || normalizedMaxUses < 1 || normalizedMaxUses > INVITE_MAX_USES_LIMIT) {
    const error = new Error('Invalid invite max uses');
    error.code = 'INVALID_MAX_USES';
    throw error;
  }

  if (expiresAtMs !== null) {
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= 0) {
      const error = new Error('Invalid invite expiry');
      error.code = 'INVALID_EXPIRY';
      throw error;
    }
    expiresAtMs = Math.floor(expiresAtMs);
  }

  const code = generateInviteCode();

  const result = db.prepare(`
    INSERT INTO invites (
      code_hash,
      max_uses,
      created_by,
      expires_at,
      label
    )
    VALUES (?, ?, ?, ?, ?)
  `).run(
    hashInviteCode(code),
    normalizedMaxUses,
    adminUserId,
    expiresAtMs,
    label
  );

  return {
    id: Number(result.lastInsertRowid),
    label,
    max_uses: normalizedMaxUses,
    expires_at: expiresAtMs,
    code,
  };
}

/**
 * Revoke an invite (soft delete). Returns the invite row, or throws when
 * the invite does not exist or is already revoked — callers turn that into
 * a 404/409.
 */
function revokeInvite(id) {
  const db = getDb();

  const safeId = Number(id);
  if (!Number.isInteger(safeId) || safeId <= 0) {
    const error = new Error('Invalid invite id');
    error.code = 'INVALID_INVITE_ID';
    throw error;
  }

  const revokedAt = effectiveNowMs();

  const result = db.prepare(`
    UPDATE invites
    SET revoked_at = ?
    WHERE id = ? AND revoked_at IS NULL
  `).run(revokedAt, safeId);

  if (result.changes !== 1) {
    const exists = db.prepare('SELECT id FROM invites WHERE id = ?').get(safeId);
    const error = new Error(exists ? 'Invite already revoked' : 'Invite not found');
    error.code = exists ? 'INVITE_ALREADY_REVOKED' : 'INVITE_NOT_FOUND';
    throw error;
  }

  return db.prepare('SELECT * FROM invites WHERE id = ?').get(safeId);
}

/**
 * List invites, newest first, joined with the creator's username. The raw
 * code is never part of any query result — it is not stored.
 */
function listInvites() {
  return getDb().prepare(`
    SELECT i.id, i.label, i.max_uses, i.uses, i.created_by,
           u.username AS created_by_username,
           i.created_at, i.expires_at, i.revoked_at
    FROM invites i
    LEFT JOIN users u ON u.id = i.created_by
    ORDER BY i.id DESC
  `).all();
}

/**
 * Consume an invite for a registration. Callers run this inside their own
 * transaction (see services/auth.service.js registerUser) together with
 * the users INSERT, so a failed registration rolls the consumption back.
 *
 * `rawCode` may be empty/absent; that still goes through the identical
 * hash + lookup + error path as any other invalid code.
 *
 * Returns { id, label } of the invite that was consumed.
 */
function consumeInviteForRegistration(db, rawCode) {
  // The same work for every failure state: hash whatever was presented
  // (even an empty string) and do the same indexed lookup.
  const code = typeof rawCode === 'string' ? rawCode : '';
  const codeHash = hashInviteCode(code);

  const invite = db.prepare(`
    SELECT id, label
    FROM invites
    WHERE code_hash = ?
    LIMIT 1
  `).get(codeHash);

  if (!invite) {
    throw inviteNotValidError();
  }

  // One guarded UPDATE is the consumption: max_uses / revoked_at / expiry
  // are all checked in the WHERE clause, and `changes === 1` proves exactly
  // one slot was taken. Two registrations racing on a max_uses = 1 invite
  // cannot both pass here — the loser's UPDATE matches zero rows.
  const result = db.prepare(`
    UPDATE invites
    SET uses = uses + 1
    WHERE id = ?
      AND uses < max_uses
      AND revoked_at IS NULL
      AND (expires_at IS NULL OR expires_at > ?)
  `).run(invite.id, effectiveNowMs());

  if (result.changes !== 1) {
    throw inviteNotValidError();
  }

  return { id: invite.id, label: invite.label };
}

module.exports = {
  INVITE_LABEL_MAX,
  INVITE_MAX_USES_LIMIT,
  INVITE_CODE_BYTES,
  INVITE_CODE_PATTERN,
  INVITE_NOT_VALID,
  generateInviteCode,
  hashInviteCode,
  isValidInviteCode,
  createInvite,
  revokeInvite,
  listInvites,
  consumeInviteForRegistration,
};