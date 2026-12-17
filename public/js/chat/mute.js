// ============================================================
// Per-conversation mute (roadmap R2.2)
// ------------------------------------------------------------
// Local, per-server-origin + per-user mute preferences. Not message
// content, so there is no plaintext-at-rest concern: a conversation
// key maps to either an expiry timestamp (ms since epoch) or the
// string 'forever'.
//
// Storage: ONE JSON blob per (origin, user) so a single
// localStorage.removeItem per logout would be complete; entries are
// pruned on write when they expire, so the blob cannot grow without
// bound. Expiry is evaluated ON READ (no timers): a muted
// conversation that expires while the tab sleeps simply stops being
// muted the next time anything asks.
//
// Server mirror (roadmap R2.3): every local change is pushed to
// GET/PUT /api/me/conversation-mutes (the conversation_mutes table),
// and a fresh login pulls the mirror back, so server-side native
// push (FCM) can honour mutes even while the app is backgrounded or
// killed — the one case where this browser is not around to decide.
// The server copy is a mirror, never the source of truth: local
// actions always win ties, and a pull that fails never rewrites the
// local store (a failed sync must not silently delete the server
// copy either — it simply retries on the next action).
// ============================================================

import { getServerEndpoint } from '../core/server.js';
import { getCurrentUser } from '../core/auth.js';
import { t } from '../core/i18n.js';
import { api } from '../core/api.js';

export const FOREVER = 'forever';

// The roadmap's four durations, offered by the menu in
// chat/mute-menu.js.
export const MUTE_DURATIONS = [
  { labelKey: 'chat.mute.for_1_hour', ms: 60 * 60 * 1000 },
  { labelKey: 'chat.mute.for_8_hours', ms: 8 * 60 * 60 * 1000 },
  { labelKey: 'chat.mute.for_1_week', ms: 7 * 24 * 60 * 60 * 1000 },
  { labelKey: 'chat.mute.forever', ms: FOREVER },
];

/** Localized label for a mute duration (catalogs load asynchronously,
 *  so the label resolves at render time, not module load). */
export function durationLabel(duration) {
  return t(duration.labelKey);
}

// Kind ids: 'dm' keys on the peer's user id, 'group' on the group id.
// The two id spaces are independent (like the notification dedupe
// keys), hence the kind prefix.
function conversationKey(kind, id) {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) return null;
  if (kind !== 'dm' && kind !== 'group') return null;
  return `${kind}:${n}`;
}

// The origin can throw in remote mode with a broken endpoint
// (core/server.js fails closed); a mute preference must never take
// the app down with it, and an unreadable key still behaves
// consistently within that broken state.
function scopeKey(prefix) {
  let origin = '';
  try {
    origin = getServerEndpoint();
  } catch {
    origin = '';
  }
  const userId = Number(getCurrentUser()?.id) || 0;
  return `${prefix}:${origin}:${userId}`;
}

function storageKey() {
  return scopeKey('wire-mutes');
}

// When each entry was last touched, as epoch ms, in a parallel blob.
// The main blob's values stay expiry|'forever' (read by isMuted and
// asserted by tests); this map gives the cross-device merge a
// recency signal without changing the main blob's shape.
function timesKey() {
  return scopeKey('wire-mute-times');
}

function readStore() {
  try {
    const raw = localStorage.getItem(storageKey());
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    // Drop anything malformed while reading: an expired entry, a
    // non-number timestamp and 'forever' are the only shapes we ever
    // write, and a corrupt blob must not wedge the UI.
    const now = Date.now();
    const out = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (value === FOREVER) out[key] = FOREVER;
      else if (Number.isInteger(value) && value > now) out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function readTimes() {
  try {
    const raw = localStorage.getItem(timesKey());
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (Number.isInteger(value) && value >= 0) out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function writeTimes(times) {
  try {
    localStorage.setItem(timesKey(), JSON.stringify(times));
  } catch {
    // Non-fatal: merges just lose their recency signal.
  }
}

// Stamp the conversation keys this call touched with "now", so a
// later merge can tell this device's action from another device's.
function stampTimes(keys) {
  const now = Date.now();
  const times = readTimes();
  for (const key of keys) times[key] = now;
  writeTimes(times);
}

function writeStore(entries) {
  try {
    localStorage.setItem(storageKey(), JSON.stringify(entries));
  } catch {
    // Non-fatal: the preference simply will not survive a reload.
  }

  // Repaint hint for the conversation lists. Constructed from the
  // window's own CustomEvent (the test harness's per-actor realm
  // resolves bare globals to the Node realm, not the actor's window),
  // and never allowed to take the mutation down with it: the lists
  // repaint on their own triggers too, this only makes it snappier.
  try {
    const Ctor = window?.CustomEvent || globalThis.CustomEvent;
    if (Ctor && window?.dispatchEvent) {
      window.dispatchEvent(
        new Ctor('wire:mute-changed', { detail: { ...entries } })
      );
    }
  } catch {
    // Event dispatch is a hint, not a requirement.
  }
}

// True while this conversation is muted AND the mute has not expired.
// Expiry is checked here, on every read — never by a timer.
export function isMuted(kind, id) {
  const key = conversationKey(kind, id);
  if (!key) return false;
  const value = readStore()[key];
  return value === FOREVER || (Number.isInteger(value) && value > Date.now());
}

// Null when not muted; Infinity when muted forever; otherwise ms
// remaining. For the menu's "Unmute" state and any future tooltip.
export function muteRemaining(kind, id) {
  const key = conversationKey(kind, id);
  if (!key) return null;
  const value = readStore()[key];
  if (value === FOREVER) return Infinity;
  if (!Number.isInteger(value) || value <= Date.now()) return null;
  return value - Date.now();
}

// Set (or replace) a mute. durationMs may be one of MUTE_DURATIONS'
// ms values or FOREVER.
export function setMute(kind, id, durationMs) {
  const key = conversationKey(kind, id);
  if (!key) return false;
  const entries = readStore();
  entries[key] =
    durationMs === FOREVER
      ? FOREVER
      : Date.now() + Number(durationMs);
  stampTimes([key]);
  writeStore(entries);
  // Fire-and-forget mirror update (roadmap R2.3). Never blocks the
  // UI; a failed sync retries on the next local action.
  syncMutesToServer();
  return true;
}

export function unmute(kind, id) {
  const key = conversationKey(kind, id);
  if (!key) return false;
  const entries = readStore();
  if (!(key in entries)) return false;
  delete entries[key];
  stampTimes([key]);
  writeStore(entries);
  syncMutesToServer();
  return true;
}

// Toggle semantics the menu uses: mute forever / unmute.
export function toggleMuteForever(kind, id) {
  if (isMuted(kind, id)) return unmute(kind, id);
  return setMute(kind, id, FOREVER);
}

// ============================================================
// Server mirror sync (roadmap R2.3)
// ------------------------------------------------------------
// The server copy (GET/PUT /api/me/conversation-mutes, table
// conversation_mutes) lets native push honour mutes while the app is
// backgrounded/killed. Known limitation: an UNMUTE made on one
// device is not propagated as a deletion — a device that never
// pulls again keeps its stale local mute. Every write pulls first,
// so the server mirror is never clobbered by a stale local-only set.
// ============================================================

// Reserved key inside the times blob: the moment of the last
// successful pull, used as the freshness watermark for remote-only
// entries in mergeRemote(). Never part of the mute store itself.
const PULL_MARK = '__pull';

// Server entry shape: { kind, conversationId, expiresAtMs (null =
// forever), updatedAtMs }.
function syncEntry(key, value, times) {
  const [kind, id] = key.split(':');
  return {
    kind,
    conversationId: Number(id),
    expiresAtMs: value === FOREVER ? null : value,
    updatedAtMs: Number(times[key]) || 0,
  };
}

// Merge the server mirror into the local store: newest entry per
// (kind, id) wins (ties go to the local device), expired remote
// entries are ignored, remote-only entries are added, and the times
// map is pruned to conversations still present.
//
// The remote-only rule has one guard, and it matters: an entry the
// server holds but this device does not is only NEW information if
// the server changed it AFTER this device last pulled (PULL_MARK).
// Otherwise it is a stale entry this device deliberately removed —
// an unmute whose PUT has not landed yet, or a deletion seen in an
// earlier pull — and re-adding it would silently undo that removal.
// Without the guard, an unmute's own sync would pull the row it just
// deleted and push it back.
function mergeRemote(remote, local, localTimes) {
  const entries = { ...local };
  const times = { ...localTimes };
  const now = Date.now();
  const lastPull = Number(times[PULL_MARK]) || 0;

  for (const entry of remote || []) {
    const kind = entry?.kind;
    const id = Number(entry?.conversationId);
    if ((kind !== 'dm' && kind !== 'group') || !Number.isInteger(id) || id <= 0) {
      continue;
    }

    const value = entry.expiresAtMs === null ? FOREVER : Number(entry.expiresAtMs);
    if (value !== FOREVER && !(value > now)) continue; // expired remotely

    const key = `${kind}:${id}`;
    const remoteAt = Number(entry.updatedAtMs) || 0;
    const localAt = Number(times[key]) || 0;

    if (!(key in entries)) {
      if (remoteAt > lastPull) {
        entries[key] = value;
        times[key] = remoteAt;
      }
    } else if (remoteAt > localAt) {
      entries[key] = value;
      times[key] = remoteAt;
    }
  }

  for (const key of Object.keys(times)) {
    if (key === PULL_MARK) continue;
    if (!(key in entries)) delete times[key];
  }

  return { entries, times };
}

function storeChanged(before, after) {
  const beforeKeys = Object.keys(before);
  if (beforeKeys.length !== Object.keys(after).length) return true;
  return beforeKeys.some((key) => before[key] !== after[key]);
}

// Pull the mirror and merge it in (called once per login, from
// core/app.js's startApplication). Returns true if the local store
// changed. A failure is logged and swallowed: local state is kept.
export async function syncMutesFromServer() {
  if (!getCurrentUser()) return false;
  try {
    const data = await api('/api/me/conversation-mutes');
    const local = readStore();
    const localTimes = readTimes();
    const merged = mergeRemote(data?.mutes, local, localTimes);
    const changed = storeChanged(local, merged.entries);
    if (changed) writeStore(merged.entries);
    // The pull watermark advances even when nothing merged: a later
    // write-path merge must then treat older remote-only rows as
    // already known.
    merged.times[PULL_MARK] = Date.now();
    writeTimes(merged.times);
    return changed;
  } catch (e) {
    console.error('[Mute] mirror pull failed, keeping local state:', e.message);
    return false;
  }
}

// Push the local store — but pull and merge FIRST, on purpose: the
// PUT is a full replacement, so pushing a local-only set after a
// failed pull would silently delete whatever other devices know.
// Fire-and-forget: never blocks the UI, retries on the next change.
async function syncMutesToServer() {
  if (!getCurrentUser()) return;
  try {
    const data = await api('/api/me/conversation-mutes');
    const merged = mergeRemote(data?.mutes, readStore(), readTimes());
    if (storeChanged(readStore(), merged.entries)) writeStore(merged.entries);
    merged.times[PULL_MARK] = Date.now();
    writeTimes(merged.times);
    const mutes = Object.entries(merged.entries).map(([key, value]) =>
      syncEntry(key, value, merged.times)
    );
    await api('/api/me/conversation-mutes', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mutes }),
    });
  } catch (e) {
    console.error('[Mute] mirror sync failed, will retry on next change:', e.message);
  }
}