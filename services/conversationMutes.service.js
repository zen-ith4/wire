// ============================================================
// Server-side per-conversation mutes (roadmap R2.3)
// ------------------------------------------------------------
// The server half of the client's chat/mute.js store: a small
// per-user table of { conversation -> expiry } that lets the push
// path (services/push.service.js's sendGroupPush) skip members who
// have muted a conversation, even while the app is backgrounded or
// killed and the client is therefore not there to decide anything.
//
// Design rules mirrored from chat/mute.js:
//
//   - Expiry is evaluated ON READ (isConversationMuted below), never
//     by a timer or a sweeper. An expired row simply stops being a
//     mute; the next write for that user prunes it.
//   - The client is the source of truth for WHICH conversations are
//     muted; this store is a mirror. updated_at_ms (supplied by the
//     client) lets a merge on another device pick the newer entry.
//   - conversation_kind is 'dm' | 'group' and the id spaces are
//     independent, exactly like the client's 'dm:<id>'/'group:<id>'
//     keys (the same ids can name a user and a group at once).
// ============================================================

const { getDb } = require('../config/database');
const { effectiveNowMs } = require('../utils/clock');

// A sync payload is a full replacement of one user's mute set. The
// client store is tiny in practice; the cap exists so a hostile or
// buggy client cannot make the server write unbounded rows.
const MAX_ENTRIES_PER_USER = 200;

function rowToMute(row) {
  return {
    kind: row.conversation_kind,
    conversationId: Number(row.conversation_id),
    expiresAtMs: row.expires_at_ms === null ? null : Number(row.expires_at_ms),
    updatedAtMs: Number(row.updated_at_ms) || 0,
  };
}

function validEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const kind = entry.kind;
  const id = Number(entry.conversationId);
  if (kind !== 'dm' && kind !== 'group') return false;
  if (!Number.isInteger(id) || id <= 0) return false;

  const expires = entry.expiresAtMs;
  if (expires !== null && expires !== undefined) {
    const n = Number(expires);
    if (!Number.isInteger(n) || n <= 0) return false;
  }

  const updated = entry.updatedAtMs;
  if (updated !== undefined) {
    const n = Number(updated);
    if (!Number.isInteger(n) || n < 0) return false;
  }

  return true;
}

// All rows for one user, in (kind, id) order — the client merge keys
// on that pair, so it does not care about ordering.
function getConversationMutes(userId) {
  const db = getDb();
  const rows = db
    .prepare(
      'SELECT conversation_kind, conversation_id, expires_at_ms, updated_at_ms FROM conversation_mutes WHERE user_id = ? ORDER BY conversation_kind, conversation_id'
    )
    .all(userId);
  return rows.map(rowToMute);
}

// The single decision the push path needs: is this conversation muted
// right now, evaluated against the effective clock on read. A query
// failure throws; callers that must never drop a push on a store error
// catch around this call.
function isConversationMuted(userId, kind, id) {
  const db = getDb();
  const row = db
    .prepare(
      'SELECT expires_at_ms FROM conversation_mutes WHERE user_id = ? AND conversation_kind = ? AND conversation_id = ?'
    )
    .get(Number(userId), kind, Number(id));

  if (!row) return false;
  if (row.expires_at_ms === null) return true;
  return row.expires_at_ms > effectiveNowMs();
}

// Full replacement of one user's mute set, in one transaction: the
// client PUTs its entire local store on every change (chat/mute.js's
// syncMutesToServer), so this is also the cross-device mirror update.
// Entries with an expiry in the past are dropped rather than stored,
// keeping the table free of dead rows.
function replaceConversationMutes(userId, entries) {
  if (!Array.isArray(entries) || entries.length > MAX_ENTRIES_PER_USER) {
    const err = new Error('Invalid mute list');
    err.statusCode = 400;
    throw err;
  }

  const now = effectiveNowMs();

  // Dedupe by (kind, id) keeping the LAST occurrence — the same
  // "last one wins" rule the client store uses — so a duplicate can
  // never collide with the primary key on insert.
  const byKey = new Map();
  for (const entry of entries) {
    if (!validEntry(entry)) {
      const err = new Error('Invalid mute entry');
      err.statusCode = 400;
      throw err;
    }
    byKey.set(`${entry.kind}:${Number(entry.conversationId)}`, entry);
  }

  const normalized = [];
  for (const entry of byKey.values()) {
    // null AND undefined both mean "forever". Number(null) === 0, so
    // the undefined-only check below would turn a forever mute into
    // an already-expired one and drop it.
    const expires = entry.expiresAtMs === undefined || entry.expiresAtMs === null
      ? null
      : Number(entry.expiresAtMs);
    if (expires !== null && expires <= now) continue; // already expired: do not store

    normalized.push({
      kind: entry.kind,
      conversationId: Number(entry.conversationId),
      expiresAtMs: expires,
      updatedAtMs:
        Number.isInteger(Number(entry.updatedAtMs)) && Number(entry.updatedAtMs) > 0
          ? Number(entry.updatedAtMs)
          : now,
    });
  }

  const db = getDb();
  const transaction = db.transaction((items) => {
    db.prepare('DELETE FROM conversation_mutes WHERE user_id = ?').run(userId);
    const insert = db.prepare(
      'INSERT INTO conversation_mutes (user_id, conversation_kind, conversation_id, expires_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?)'
    );
    for (const m of items) {
      insert.run(userId, m.kind, m.conversationId, m.expiresAtMs, m.updatedAtMs);
    }
  });
  transaction(normalized);

  return getConversationMutes(userId);
}

module.exports = {
  MAX_ENTRIES_PER_USER,
  getConversationMutes,
  isConversationMuted,
  replaceConversationMutes,
};