// services/conversationTimers.service.js
//
// Roadmap R6.3 (docs/DISAPPEARING_MESSAGES_DESIGN.md, sections 4.2
// and 5.2): the per-conversation disappearing-message timer — the
// authoritative setting that stamps expires_at on new message rows
// (services/dm.service.js and services/groupMessages.service.js in
// step 3) and that clients read to render the header control and the
// countdown.
//
// Unlike conversation_mutes (services/conversationMutes.service.js),
// which is PERSONAL per user, this setting is per CONVERSATION and
// visible to both sides: one row per (kind, conversation_id), read by
// every participant. ttl_ms = 0 — and an absent row — means OFF.
//
// Expiry enforcement is NOT here: the sweeper (services/expirySweeper
// .js, step 4) deletes rows whose expires_at has passed. This module
// only owns the setting itself.

const { getDb } = require('../config/database');
const { effectiveNowMs } = require('../utils/clock');
const groupsService = require('./groups.service');

const OFF = 0;

// Bounds for a real timer value: anything shorter than a minute is
// almost certainly a typo, anything longer than a year is a feature
// request dressed up as a timer (see the design doc's option list).
const MIN_TTL_MS = 60 * 1000;
const MAX_TTL_MS = 365 * 24 * 60 * 60 * 1000;

function findTimerRow(kind, conversationId) {
  return getDb()
    .prepare(
      `SELECT conversation_kind, conversation_id, ttl_ms, updated_by, updated_at_ms
       FROM conversation_timers
       WHERE conversation_kind = ? AND conversation_id = ?`
    )
    .get(kind, conversationId) || null;
}

/**
 * The current timer for a conversation, or null when it is off (no
 * row, or a row with ttl_ms = 0 — both mean "no expiry").
 *
 * @returns {null|{kind, conversationId, ttlMs, updatedBy, updatedAtMs}}
 */
function getTimer(kind, conversationId) {
  const row = findTimerRow(kind, conversationId);
  if (!row || row.ttl_ms === OFF) return null;
  return {
    kind: row.conversation_kind,
    conversationId: row.conversation_id,
    ttlMs: row.ttl_ms,
    updatedBy: row.updated_by,
    updatedAtMs: row.updated_at_ms,
  };
}

/**
 * Every timer belonging to conversations the user participates in —
 * used to hydrate the conversation list and the header controls.
 * Conversations without a timer are absent (the client treats a
 * missing entry as OFF, exactly like a missing row server-side).
 *
 * @param {number} userId
 * @returns {Array<{kind, conversationId, ttlMs, updatedBy, updatedAtMs}>}
 */
function getTimersForUser(userId) {
  const db = getDb();

  // DM peers: conversation_id is the peer's user id. The peer set is
  // the union of (a) peers with message history and (b) peers whose
  // conversation this user has already configured — a timer can be
  // set BEFORE the first message is exchanged (the composer sets it
  // up front), and without (b) that setting would be invisible until
  // a message made the conversation exist. Groups need no such union:
  // canManageTimer requires group membership, which group_members
  // already provides here.
  const dmPeers = db
    .prepare(
      `SELECT DISTINCT peer_id FROM (
         SELECT CASE
           WHEN sender_id = ? THEN recipient_id ELSE sender_id
         END AS peer_id
         FROM direct_messages
         WHERE sender_id = ? OR recipient_id = ?
         UNION
         SELECT conversation_id
         FROM conversation_timers
         WHERE conversation_kind = 'dm' AND updated_by = ?
       )`
    )
    .all(userId, userId, userId, userId)
    .map((r) => r.peer_id)
    // A conversation with yourself cannot exist (the server rejects
    // self-messaging), so any such row is stale state — never list it.
    .filter((peerId) => peerId !== userId);

  const groupIds = db
    .prepare('SELECT group_id FROM group_members WHERE user_id = ?')
    .all(userId)
    .map((r) => r.group_id);

  const timers = [];
  const seen = new Set();

  for (const peerId of dmPeers) {
    if (seen.has(`dm:${peerId}`)) continue;
    seen.add(`dm:${peerId}`);
    const timer = getTimer('dm', peerId);
    if (timer) timers.push(timer);
  }

  for (const groupId of groupIds) {
    if (seen.has(`group:${groupId}`)) continue;
    seen.add(`group:${groupId}`);
    const timer = getTimer('group', groupId);
    if (timer) timers.push(timer);
  }

  return timers;
}

/**
 * May this user change the timer for this conversation?
 *
 * DM: either participant may (the peer must exist — a timer for a
 * non-existent conversation is meaningless). Group: owner or admin
 * only, following the elevated-role convention used everywhere else
 * (controllers/groups.controller.js, services/groups.service.js
 * transferOwnership). Members SEE the setting; they don't change it.
 *
 * @returns {{ok: true}|{ok: false, reason: string}}
 */
function canManageTimer(userId, kind, conversationId) {
  if (kind === 'dm') {
    const peer = getDb().prepare('SELECT id FROM users WHERE id = ?').get(conversationId);
    if (!peer) return { ok: false, reason: 'peer_not_found' };
    if (peer.id === userId) return { ok: false, reason: 'cannot_time_self' };
    return { ok: true };
  }

  if (kind === 'group') {
    const membership = groupsService.getMembership(conversationId, userId);
    if (!membership) return { ok: false, reason: 'not_member' };
    if (membership.role !== 'owner' && membership.role !== 'admin') {
      return { ok: false, reason: 'not_authorized' };
    }
    return { ok: true };
  }

  return { ok: false, reason: 'unknown_conversation_kind' };
}

/**
 * Set (or turn off) a conversation's timer. Throws on invalid input
 * so callers never have to second-guess what got stored.
 *
 * DM conversations are symmetric — between users A and B there is ONE
 * setting both sides see — but a row is keyed by a single conversation
 * id, and each participant addresses the conversation by THEIR peer's
 * id. A single row can't serve both lookups, so a DM set writes BOTH
 * keys ((dm, peer) and (dm, setter)) in one transaction with identical
 * values; they can never diverge because every write goes through here.
 * Group ids are already symmetric (the group itself is the key), so
 * groups get one row.
 *
 * @param {'dm'|'group'} kind
 * @param {number} conversationId  peer user id for DMs, group id for groups
 * @param {number} ttlMs   0 = off; otherwise MIN_TTL_MS..MAX_TTL_MS
 * @param {number} updatedBy  the user making the change
 * @returns {{kind, conversationId, ttlMs, updatedBy, updatedAtMs}}
 */
function setTimer(kind, conversationId, ttlMs, updatedBy) {
  if (kind !== 'dm' && kind !== 'group') {
    throw new Error('conversationTimers.setTimer: kind must be dm or group');
  }
  if (!Number.isInteger(conversationId) || conversationId <= 0) {
    throw new Error('conversationTimers.setTimer: conversationId must be a positive integer');
  }
  if (!Number.isInteger(ttlMs) || ttlMs < OFF) {
    throw new Error('conversationTimers.setTimer: ttlMs must be a non-negative integer');
  }
  if (ttlMs !== OFF && (ttlMs < MIN_TTL_MS || ttlMs > MAX_TTL_MS)) {
    throw new Error(`conversationTimers.setTimer: ttlMs out of range (${MIN_TTL_MS}..${MAX_TTL_MS})`);
  }

  const now = effectiveNowMs();
  const upsert = getDb().prepare(
    `INSERT INTO conversation_timers
       (conversation_kind, conversation_id, ttl_ms, updated_by, updated_at_ms)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (conversation_kind, conversation_id)
     DO UPDATE SET
       ttl_ms = excluded.ttl_ms,
       updated_by = excluded.updated_by,
       updated_at_ms = excluded.updated_at_ms`
  );

  const db = getDb();
  db.transaction(() => {
    upsert.run(kind, conversationId, ttlMs, updatedBy, now);
    if (kind === 'dm') {
      // The mirror key: the setter's own view of the same conversation.
      upsert.run(kind, updatedBy, ttlMs, updatedBy, now);
    }
  })();

  return {
    kind,
    conversationId,
    ttlMs,
    updatedBy,
    updatedAtMs: now,
  };
}

/**
 * expires_at for a newly inserted message: null unless the
 * conversation has an active timer. Stamped against the effective
 * clock at insert time — created_at is effectiveIso() stamped by the
 * same clock in the controllers, so expiry is always "TTL after the
 * message was sent", never after some client's idea of the send time.
 *
 * Edits deliberately do NOT re-stamp: expiry is anchored to the
 * original send (docs/DISAPPEARING_MESSAGES_DESIGN.md section 5.1).
 *
 * @param {'dm'|'group'} kind
 * @param {number} conversationId  peer user id for DMs, group id for groups
 * @returns {number|null}
 */
function expiresAtForNewMessage(kind, conversationId) {
  const timer = getTimer(kind, conversationId);
  return timer ? effectiveNowMs() + timer.ttlMs : null;
}

module.exports = {
  OFF,
  MIN_TTL_MS,
  MAX_TTL_MS,
  getTimer,
  getTimersForUser,
  canManageTimer,
  setTimer,
  expiresAtForNewMessage,
};