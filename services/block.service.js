// ============================================================
// DM blocks (roadmap R4.1)
// ------------------------------------------------------------
// The server-side block list. A row in the `blocks` table means
// "blocker has blocked blocked"; every read that can ever be asked
// about one goes through isBlocked() so the answer can never
// accidentally depend on who is asking (a block only ever restricts
// the BLOCKED party's ability to send to the BLOCKER, never the other
// way around).
//
// Enforcement points:
//   - controllers/dm.controller.js — DM sends refuse a blocked
//     recipient with the same 'User not found' 404 the send already
//     gives when the recipient does not exist, so a blocked sender
//     cannot tell a block from a missing/deactivated account.
//   - services/socket.service.js — emitNewDirectMessage never hands a
//     message to a recipient who has blocked the sender.
//   - services/user.service.js — listUsersExcept excludes both
//     directions (people I blocked AND people who blocked me), so the
//     directory/picker cannot leak who blocked whom.
//
// Group chats deliberately do NOT consult this service: filtering
// group messages per recipient would break the shared group-key
// model. Blocked members' group messages are hidden client-side only
// (public/js/core/blocks.js + chat/thread.js isHiddenMessage), and
// the settings UI says so.
// ============================================================

const { getDb } = require('../config/database');

// True only when blockerId has blocked blockedId. The relation is
// directional: isBlocked(a, b) says nothing about isBlocked(b, a).
function isBlocked(blockerId, blockedId) {
  if (!Number.isInteger(blockerId) || !Number.isInteger(blockedId)) {
    return false;
  }

  const row = getDb()
    .prepare('SELECT 1 FROM blocks WHERE blocker_id = ? AND blocked_id = ?')
    .get(blockerId, blockedId);

  return Boolean(row);
}

// Idempotent: blocking twice changes nothing (INSERT OR IGNORE on the
// primary key). Callers validate existence/self-block first.
function blockUser(blockerId, blockedId) {
  getDb()
    .prepare('INSERT OR IGNORE INTO blocks (blocker_id, blocked_id) VALUES (?, ?)')
    .run(blockerId, blockedId);
}

// Returns true when a row was removed, false when the block did not
// exist (an unblock of an unknown pair is not an error: the end state
// the user asked for — "not blocked" — is already true).
function unblockUser(blockerId, blockedId) {
  const result = getDb()
    .prepare('DELETE FROM blocks WHERE blocker_id = ? AND blocked_id = ?')
    .run(blockerId, blockedId);

  return result.changes > 0;
}

// The blocker's own list, for Settings > Security & Privacy.
function listBlocks(blockerId) {
  return getDb()
    .prepare(`
      SELECT
        u.id,
        u.username
      FROM blocks b
      JOIN users u ON u.id = b.blocked_id
      WHERE b.blocker_id = ?
      ORDER BY u.username
    `)
    .all(blockerId);
}

// The reverse direction: the ids of everyone who has blocked THIS id.
// listUsersExcept uses it to keep people who blocked the viewer out of
// the viewer's own directory/picker, so neither side can discover a
// block from the list.
function listBlockedBy(blockedId) {
  return getDb()
    .prepare('SELECT blocker_id FROM blocks WHERE blocked_id = ?')
    .all(blockedId)
    .map((row) => row.blocker_id);
}

module.exports = {
  isBlocked,
  blockUser,
  unblockUser,
  listBlocks,
  listBlockedBy,
};