// services/groupInvite.service.js
//
// Roadmap R6.9 (docs/GROUP_INVITES_DESIGN.md): group invite links and join
// requests.
//
// Security model — deliberately the same shape as services/invite.service.js
// (registration invites, docs/INVITES_DESIGN.md), because that machinery is
// already proven here:
//
//   - A code is 32 random bytes (256 bits) encoded as 43 base64url
//     characters, generated with crypto.randomBytes. It is shown to the
//     creator exactly once, at create time; only its SHA-256 hex digest is
//     ever stored.
//   - Consuming a link is one guarded UPDATE (max_uses / revoked_at /
//     expiry all checked in the WHERE clause) with `changes === 1` as the
//     proof a slot was taken. Two callers racing on a used-up link cannot
//     both pass.
//   - Unknown, revoked, used-up and expired links all throw the same error
//     (GROUP_INVITE_NOT_VALID), and every failure path does the same work
//     first (SHA-256 + one indexed lookup), so none of the states is
//     distinguishable from the outside.
//   - expires_at / revoked_at / decided_at are epoch milliseconds on the
//     EFFECTIVE clock (utils/clock.js effectiveNowMs()).
//
// Policy (decision D6) is stored PER LINK and enforced here, server-side:
//
//   - 'direct' — consumption adds the membership immediately (the ordinary
//     addMember path). The server never hands existing Sender Keys to the
//     newcomer; the controller that calls this bumps key_epoch afterwards,
//     exactly as addMemberHandler does, so every member's client rotates
//     and re-wraps including the newcomer.
//   - 'approve' — consumption records a pending join request instead; an
//     elevated member approves it through approveJoinRequest(), which runs
//     the same addMember path.
//
// Description lives here too, not in groups.service.js's rename path: it is
// group metadata written through its own guarded function so the rename
// endpoint never has to carry it.

const crypto = require('crypto');
const { getDb } = require('../config/database');
const { effectiveNowMs, effectiveIso } = require('../utils/clock');

// 32 bytes -> 43 base64url characters, same format as registration invites.
// The pattern is a convenience check only; a malformed token still goes
// through the identical hash + lookup + error path as a well-formed but
// invalid one.
const GROUP_INVITE_CODE_BYTES = 32;
const GROUP_INVITE_CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

// Admin-facing limits, kept here so the API and the docs agree.
const GROUP_INVITE_LABEL_MAX = 100;
const GROUP_INVITE_MAX_USES_LIMIT = 10000;
const GROUP_DESCRIPTION_MAX = 500;

const GROUP_INVITE_POLICIES = ['approve', 'direct'];

// The identical error thrown for unknown / revoked / used-up / expired /
// missing links. One text, one status, mapped to 404 in the controller.
const GROUP_INVITE_NOT_VALID = 'GROUP_INVITE_NOT_VALID';

function groupInviteNotValid() {
  const error = new Error('Invalid invite link');
  error.code = GROUP_INVITE_NOT_VALID;
  return error;
}

function invalidGroupId() {
  const error = new Error('Invalid group id');
  error.code = 'INVALID_GROUP_ID';
  throw error;
}

// A fresh code. Returns the plaintext code; callers must NOT log or store
// it — only hashGroupInviteCode(code) belongs in the database.
function generateGroupInviteCode() {
  return crypto.randomBytes(GROUP_INVITE_CODE_BYTES).toString('base64url');
}

// The only stored form of a code: SHA-256 hex, same as registration invites
// and the challenge-token / TOTP-secret storage pattern elsewhere here.
function hashGroupInviteCode(code) {
  return crypto.createHash('sha256')
    .update(String(code), 'utf8')
    .digest('hex');
}

function isValidGroupInviteCode(code) {
  return typeof code === 'string' && GROUP_INVITE_CODE_PATTERN.test(code);
}

/**
 * Create an invite link for a group. Returns the row fields plus the
 * plaintext `code` — hand it to the creator exactly once, never write it
 * anywhere. `expiresAtMs` is already epoch-ms on the effective clock
 * (the controller converts a client-supplied duration).
 */
function createGroupInvite({ groupId, createdBy, policy, maxUses = null, expiresAtMs = null, label = null } = {}) {
  const db = getDb();

  if (!Number.isInteger(groupId) || groupId <= 0) invalidGroupId();
  if (!Number.isInteger(createdBy) || createdBy <= 0) {
    const error = new Error('Invalid creator user id');
    error.code = 'INVALID_CREATOR_ID';
    throw error;
  }

  if (!GROUP_INVITE_POLICIES.includes(policy)) {
    const error = new Error('Invalid invite policy');
    error.code = 'INVALID_POLICY';
    throw error;
  }

  if (label !== null && label !== undefined) {
    label = String(label).trim();
    if (label.length > GROUP_INVITE_LABEL_MAX) {
      const error = new Error('Invalid invite label');
      error.code = 'INVALID_LABEL';
      throw error;
    }
    label = label || null;
  }

  if (maxUses !== null && maxUses !== undefined) {
    const normalized = Number(maxUses);
    if (
      !Number.isInteger(normalized) ||
      normalized < 1 ||
      normalized > GROUP_INVITE_MAX_USES_LIMIT
    ) {
      const error = new Error('Invalid invite max uses');
      error.code = 'INVALID_MAX_USES';
      throw error;
    }
    maxUses = normalized;
  } else {
    maxUses = null;
  }

  if (expiresAtMs !== null && expiresAtMs !== undefined) {
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= 0) {
      const error = new Error('Invalid invite expiry');
      error.code = 'INVALID_EXPIRY';
      throw error;
    }
    expiresAtMs = Math.floor(expiresAtMs);
  } else {
    expiresAtMs = null;
  }

  const code = generateGroupInviteCode();

  const result = db.prepare(`
    INSERT INTO group_invites (
      group_id, code_hash, policy, created_by, max_uses, expires_at, label, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(groupId, hashGroupInviteCode(code), policy, createdBy, maxUses, expiresAtMs, label, effectiveIso());

  return {
    id: Number(result.lastInsertRowid),
    group_id: groupId,
    policy,
    max_uses: maxUses,
    expires_at: expiresAtMs,
    label,
    code,
  };
}

/**
 * Revoke a link (soft delete), scoped to its group. One indistinguishable
 * failure for missing AND already-revoked ids: the link list re-fetch shows
 * the state either way.
 */
function revokeGroupInvite(groupId, inviteId) {
  const db = getDb();

  if (!Number.isInteger(groupId) || groupId <= 0) invalidGroupId();

  const safeId = Number(inviteId);
  if (!Number.isInteger(safeId) || safeId <= 0) {
    const error = new Error('Invalid invite id');
    error.code = 'INVALID_INVITE_ID';
    throw error;
  }

  const revokedAt = effectiveNowMs();

  const result = db.prepare(`
    UPDATE group_invites
    SET revoked_at = ?
    WHERE id = ? AND group_id = ? AND revoked_at IS NULL
  `).run(revokedAt, safeId, groupId);

  if (result.changes !== 1) {
    throw groupInviteNotValid();
  }

  return db.prepare('SELECT * FROM group_invites WHERE id = ?').get(safeId);
}

/**
 * List a group's invite links, newest first, joined with the creator's
 * username. The raw code is never part of any query result — it is not
 * stored.
 */
function listGroupInvites(groupId) {
  if (!Number.isInteger(groupId) || groupId <= 0) invalidGroupId();

  return getDb().prepare(`
    SELECT gi.id, gi.group_id, gi.policy, gi.created_by,
           u.username AS created_by_username,
           gi.created_at, gi.max_uses, gi.uses, gi.expires_at, gi.revoked_at, gi.label
    FROM group_invites gi
    LEFT JOIN users u ON u.id = gi.created_by
    WHERE gi.group_id = ?
    ORDER BY gi.id DESC
  `).all(groupId);
}

/**
 * Resolve a presented token and carry out the policy. Runs in ONE
 * transaction so a failure anywhere rolls the use back.
 *
 * Outcomes (group_name rides along on all of them so the client can
 * toast "you joined X" without a second lookup):
 *   { status: 'joined', group_id, group_name }        direct mode, added
 *   { status: 'already_member', group_id, group_name } caller was already
 *                                          in — no use consumed, idempotent
 *   { status: 'requested', group_id, group_name } approve mode, pending
 *                                          request recorded
 *
 * Throws:
 *   GROUP_INVITE_NOT_VALID for every invalid link state (indistinguishable)
 *   JOIN_REQUEST_PENDING when an approve-mode link is presented while the
 *   caller already has a pending request — without consuming a use.
 */
function resolveGroupInvite(rawToken, userId) {
  const db = getDb();

  if (!Number.isInteger(userId) || userId <= 0) {
    const error = new Error('Invalid user id');
    error.code = 'INVALID_USER_ID';
    throw error;
  }

  // The same work for every failure state: hash whatever was presented
  // (even an empty string) and do the same indexed lookup.
  const code = typeof rawToken === 'string' ? rawToken : '';
  const codeHash = hashGroupInviteCode(code);

  return db.transaction(() => {
    const invite = db.prepare(`
      SELECT id, group_id, policy
      FROM group_invites
      WHERE code_hash = ?
      LIMIT 1
    `).get(codeHash);

    if (!invite) throw groupInviteNotValid();

    const groupId = invite.group_id;
    const group = db.prepare('SELECT name FROM groups WHERE id = ?').get(groupId);
    if (!group) throw groupInviteNotValid();

    // Already a member: nothing happened, so nothing is consumed. This is
    // also what makes a re-join idempotent for direct links.
    if (db.prepare('SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?').get(groupId, userId)) {
      return { status: 'already_member', group_id: groupId, group_name: group.name };
    }

    // Approve mode with a pending request already open: refuse WITHOUT
    // consuming, so a duplicate click can never burn a use slot.
    if (
      invite.policy === 'approve' &&
      db.prepare(`
        SELECT 1 FROM group_join_requests
        WHERE group_id = ? AND requester_id = ? AND status = 'pending'
      `).get(groupId, userId)
    ) {
      const error = new Error('You already have a pending join request for this group');
      error.code = 'JOIN_REQUEST_PENDING';
      throw error;
    }

    // One guarded UPDATE is the consumption: max_uses / revoked_at / expiry
    // are all checked in the WHERE clause, and `changes === 1` proves
    // exactly one slot was taken. NULL max_uses means unlimited.
    const consumed = db.prepare(`
      UPDATE group_invites
      SET uses = uses + 1
      WHERE id = ?
        AND (max_uses IS NULL OR uses < max_uses)
        AND revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > ?)
    `).run(invite.id, effectiveNowMs());

    if (consumed.changes !== 1) throw groupInviteNotValid();

    if (invite.policy === 'direct') {
      // The ordinary membership insert (ON CONFLICT DO NOTHING keeps a
      // concurrent double-join idempotent). Key delivery is NOT the
      // server's job: the controller bumps key_epoch afterwards so every
      // member's client rotates and re-wraps including this newcomer,
      // exactly as addMemberHandler does.
      db.prepare(`
        INSERT INTO group_members (group_id, user_id, role, key_epoch)
        VALUES (
          ?, ?, 'member',
          (SELECT COALESCE(MAX(key_epoch), 0) FROM group_members WHERE group_id = ?)
        )
        ON CONFLICT(group_id, user_id) DO NOTHING
      `).run(groupId, userId, groupId);

      return { status: 'joined', group_id: groupId, group_name: group.name };
    }

    db.prepare(`
      INSERT INTO group_join_requests (group_id, requester_id, created_at)
      VALUES (?, ?, ?)
    `).run(groupId, userId, effectiveIso());

    return { status: 'requested', group_id: groupId, group_name: group.name };
  })();
}

/**
 * Pending join requests for a group, with the requester's identity — what
 * the settings dialog shows. Plain members never see this.
 */
function listPendingJoinRequests(groupId) {
  if (!Number.isInteger(groupId) || groupId <= 0) invalidGroupId();

  return getDb().prepare(`
    SELECT gjr.id, gjr.group_id, gjr.requester_id, gjr.created_at,
           u.username AS requester_username,
           u.avatar_path AS requester_avatar_path,
           u.accent_color AS requester_accent_color
    FROM group_join_requests gjr
    JOIN users u ON u.id = gjr.requester_id
    WHERE gjr.group_id = ? AND gjr.status = 'pending'
    ORDER BY gjr.id ASC
  `).all(groupId);
}

/**
 * Approve a pending request: guarded flip to 'approved' (a request that is
 * no longer pending — raced by another admin — answers 409 without
 * touching membership), then the ordinary membership insert. The controller
 * bumps key_epoch and emits afterwards, exactly as addMemberHandler does.
 *
 * Returns { user_id } — the requester who was just added.
 */
function approveJoinRequest(groupId, requestId, deciderId) {
  const db = getDb();

  if (!Number.isInteger(groupId) || groupId <= 0) invalidGroupId();

  const safeId = Number(requestId);
  if (!Number.isInteger(safeId) || safeId <= 0) {
    const error = new Error('Invalid join request id');
    error.code = 'INVALID_JOIN_REQUEST_ID';
    throw error;
  }

  return db.transaction(() => {
    const flipped = db.prepare(`
      UPDATE group_join_requests
      SET status = 'approved', decided_by = ?, decided_at = ?
      WHERE id = ? AND group_id = ? AND status = 'pending'
    `).run(deciderId, effectiveNowMs(), safeId, groupId);

    if (flipped.changes !== 1) {
      const error = new Error('This join request is no longer pending');
      error.code = 'JOIN_REQUEST_NOT_PENDING';
      throw error;
    }

    const requester = db.prepare(
      'SELECT requester_id FROM group_join_requests WHERE id = ?'
    ).get(safeId);

    if (!requester) {
      const error = new Error('This join request is no longer pending');
      error.code = 'JOIN_REQUEST_NOT_PENDING';
      throw error;
    }

    db.prepare(`
      INSERT INTO group_members (group_id, user_id, role, key_epoch)
      VALUES (
        ?, ?, 'member',
        (SELECT COALESCE(MAX(key_epoch), 0) FROM group_members WHERE group_id = ?)
      )
      ON CONFLICT(group_id, user_id) DO NOTHING
    `).run(groupId, requester.requester_id, groupId);

    return { user_id: requester.requester_id };
  })();
}

/**
 * Decline a pending request (guarded flip; 409 if it is no longer pending).
 * Declines do not block a future request from the same person.
 */
function declineJoinRequest(groupId, requestId, deciderId) {
  const db = getDb();

  if (!Number.isInteger(groupId) || groupId <= 0) invalidGroupId();

  const safeId = Number(requestId);
  if (!Number.isInteger(safeId) || safeId <= 0) {
    const error = new Error('Invalid join request id');
    error.code = 'INVALID_JOIN_REQUEST_ID';
    throw error;
  }

  const flipped = db.prepare(`
    UPDATE group_join_requests
    SET status = 'declined', decided_by = ?, decided_at = ?
    WHERE id = ? AND group_id = ? AND status = 'pending'
  `).run(deciderId, effectiveNowMs(), safeId, groupId);

  if (flipped.changes !== 1) {
    const error = new Error('This join request is no longer pending');
    error.code = 'JOIN_REQUEST_NOT_PENDING';
    throw error;
  }

  return true;
}

/**
 * Save a group description. Trimmed, capped at GROUP_DESCRIPTION_MAX
 * characters; an empty/whitespace-only value is stored as NULL ("no
 * description") rather than an empty string, so the migration default and
 * every new write agree on what "none" means.
 */
function setGroupDescription(groupId, description) {
  if (!Number.isInteger(groupId) || groupId <= 0) invalidGroupId();

  const text = typeof description === 'string' ? description.trim() : '';
  if (text.length > GROUP_DESCRIPTION_MAX) {
    const error = new Error('Invalid group description');
    error.code = 'INVALID_DESCRIPTION';
    throw error;
  }

  return getDb().prepare('UPDATE groups SET description = ? WHERE id = ?')
    .run(text || null, groupId);
}

module.exports = {
  GROUP_INVITE_CODE_BYTES,
  GROUP_INVITE_CODE_PATTERN,
  GROUP_INVITE_LABEL_MAX,
  GROUP_INVITE_MAX_USES_LIMIT,
  GROUP_INVITE_POLICIES,
  GROUP_DESCRIPTION_MAX,
  GROUP_INVITE_NOT_VALID,
  generateGroupInviteCode,
  hashGroupInviteCode,
  isValidGroupInviteCode,
  createGroupInvite,
  revokeGroupInvite,
  listGroupInvites,
  resolveGroupInvite,
  listPendingJoinRequests,
  approveJoinRequest,
  declineJoinRequest,
  setGroupDescription,
};