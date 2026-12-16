// public/js/core/security-events.js
//
// Roadmap 11.3: client side of the account holder's own security-event log
// (GET /api/me/security-events; services/securityEvents.service.js).
//
// The log itself carries only {kind, createdAt} — no IP, no free text. This
// module turns kinds into plain-language labels (the Settings list), keeps
// the client-side "already shown" marker for the one-time login notice
// (localStorage, no secret, per server endpoint + user), and derives the
// one piece of server state the forced new-Recovery-Key step needs: whether
// the latest relevant security event is a recovery rather than an
// enrolment.
//
// Nothing here is secret: event kinds and timestamps are what the server
// already returns to the account owner. No key material ever reaches this
// module.

import { api } from './api.js';
import { getServerEndpoint } from './server.js';

export const SECURITY_EVENTS_ENDPOINT = '/api/me/security-events';

// Storage key for the "newest event the user has already been told about"
// marker. Scoped per server endpoint + user id, like the other local
// per-account preferences (see recovery-service.js offer dismissals and
// account-kdf.js scheme pins).
const LAST_SEEN_STORAGE_KEY = 'wire.security-events.last-seen.v1';

// Storage key for the forced new-Recovery-Key step's explicit
// "I understand I will have no way back" acknowledgement, scoped the same
// way. Honouring it means a user who chose to stay without a key is not
// blocked again on every login — but a NEW recovery event forces again.
const FORCED_KEY_ACK_STORAGE_KEY = 'wire.recovery-key.forced-ack.v1';

const RECOVERY_RELEVANT_KINDS = Object.freeze(['recovered', 'recovery_2fa_failed']);
const ENROLMENT_KINDS = Object.freeze(['recovery_key_set', 'recovery_key_replaced']);

// Plain-language labels. Unknown kinds (a newer server) fall back to a
// generic label rather than printing the raw identifier.
export const SECURITY_EVENT_LABELS = Object.freeze({
  recovery_key_set: 'Recovery Key set up',
  recovery_key_replaced: 'Recovery Key replaced',
  recovery_key_removed: 'Recovery Key removed',
  recovered: 'Account recovered with a Recovery Key',
  recovery_2fa_failed: 'Recovery attempt passed the key but failed the second factor',
  password_changed: 'Password changed',
  identity_rotated: 'Encryption identity rotated',
});

export function securityEventLabel(kind) {
  return SECURITY_EVENT_LABELS[kind] || 'Security event';
}

/* ---------------- reading ---------------- */

function normalizeEvents(data) {
  if (!data || !Array.isArray(data.events)) {
    throw new Error('Invalid security events response');
  }
  return data.events
    .filter((e) => e && typeof e.kind === 'string' && typeof e.createdAt === 'string')
    .map((e) => ({ kind: e.kind, createdAt: e.createdAt }));
}

// The caller's own events, newest first (the server scopes by session).
export async function fetchSecurityEvents() {
  return normalizeEvents(await api(SECURITY_EVENTS_ENDPOINT));
}

// 'YYYY-MM-DD HH:MM:SS' (SQLite, effective clock, UTC) -> local display.
export function formatSecurityEventTime(createdAt) {
  const iso = String(createdAt || '').trim().replace(' ', 'T') + 'Z';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return String(createdAt || '');
  try {
    return date.toLocaleString();
  } catch {
    return date.toISOString().replace('T', ' ').slice(0, 16);
  }
}

// Newest event among `kinds`, or null. `events` is newest first.
export function latestEventOfKinds(events, kinds) {
  const wanted = new Set(kinds);
  for (const event of events || []) {
    if (wanted.has(event.kind)) return event;
  }
  return null;
}

/**
 * True when the account was recovered and its Recovery Key was NOT enrolled
 * afterwards — i.e. the used key is gone and the app must require a new one
 * before normal use. Derived only from the event log (newest relevant event
 * is `recovered`); no extra server state.
 */
export function needsFreshRecoveryKeyAfterRecovery(events) {
  const relevant = ['recovered', ...ENROLMENT_KINDS];
  const newest = latestEventOfKinds(events, relevant);
  return Boolean(newest && newest.kind === 'recovered');
}

/* ---------------- last-seen marker ---------------- */

function scopeKey(userId) {
  let endpoint = '';
  try { endpoint = String(getServerEndpoint() || ''); } catch { /* not configured */ }
  return `${endpoint}|${userId}`;
}

function readLastSeen() {
  try {
    const raw = localStorage.getItem(LAST_SEEN_STORAGE_KEY);
    const obj = raw ? JSON.parse(raw) : {};
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
  } catch {
    return {};
  }
}

function writeLastSeen(map) {
  try {
    localStorage.setItem(LAST_SEEN_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // storage unavailable: the notice may appear again next time
  }
}

function readMap(storageKey) {
  try {
    const raw = localStorage.getItem(storageKey);
    const obj = raw ? JSON.parse(raw) : {};
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
  } catch {
    return {};
  }
}

function writeMap(storageKey, map) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(map));
  } catch {
    // storage unavailable: the forced step may appear again next time
  }
}

/**
 * The forced new-Recovery-Key step (roadmap 11.3): after a recovery the old
 * key is spent, so the app must not let the user continue without a new one
 * unless they explicitly accept that they will have no way back in.
 *
 * Returns the `recovered` event that has not been acknowledged yet, or null.
 * A later enrolment makes needsFreshRecoveryKeyAfterRecovery() false, so this
 * only fires while the account really has no Recovery Key; a NEW recovery
 * event (different createdAt) fires again even if an older one was acked.
 */
export function takeForcedRecoveryKeyRequirement(userId, events) {
  if (!userId || !Array.isArray(events)) return null;
  if (!needsFreshRecoveryKeyAfterRecovery(events)) return null;
  const recovery = latestEventOfKinds(events, ['recovered']);
  if (!recovery) return null;
  const store = readMap(FORCED_KEY_ACK_STORAGE_KEY);
  return store[scopeKey(userId)] === recovery.createdAt ? null : recovery;
}

/** Remembers the explicit "I understand I will have no way back" choice for
 *  exactly this recovery event (localStorage, no secret). */
export function acknowledgeForcedRecoveryKeyRequirement(userId, event) {
  if (!userId || !event || typeof event.createdAt !== 'string') return;
  const store = readMap(FORCED_KEY_ACK_STORAGE_KEY);
  store[scopeKey(userId)] = event.createdAt;
  writeMap(FORCED_KEY_ACK_STORAGE_KEY, store);
}

/**
 * One-time login notice. Returns {event, count} when one or more
 * recovery-relevant events are newer than the newest event this browser has
 * already shown for this account, otherwise null. The marker is advanced to
 * the newest event in `events` either way, so the same notice is not shown
 * twice. The FIRST time an account is seen (no marker) nothing is shown —
 * old events are not a surprise, only new ones are.
 */
export function takeSecurityEventsNotice(userId, events) {
  if (!userId || !Array.isArray(events) || events.length === 0) return null;

  const scope = scopeKey(userId);
  const store = readLastSeen();
  const lastSeen = typeof store[scope] === 'string' ? store[scope] : null;

  const newest = events[0]?.createdAt || null;
  let notice = null;

  if (lastSeen !== null) {
    const unseen = events.filter(
      (e) => RECOVERY_RELEVANT_KINDS.includes(e.kind) && eventsIndexOfNewer(e, lastSeen)
    );
    if (unseen.length > 0) {
      notice = { event: unseen[0], count: unseen.length };
    }
  }

  if (newest) {
    store[scope] = newest;
    writeLastSeen(store);
  }

  return notice;
}

function eventsIndexOfNewer(event, lastSeen) {
  // Fixed-width 'YYYY-MM-DD HH:MM:SS' strings compare lexicographically.
  return String(event.createdAt) > String(lastSeen);
}

/** Marks every currently-known event as shown (used after the recovery flow,
 *  where the user just performed the recovery and needs no "was this you?"
 *  notice about it). */
export function markSecurityEventsSeen(userId, events) {
  if (!userId || !Array.isArray(events) || events.length === 0) return;
  const store = readLastSeen();
  const newest = events[0]?.createdAt;
  if (!newest) return;
  store[scopeKey(userId)] = newest;
  writeLastSeen(store);
}
