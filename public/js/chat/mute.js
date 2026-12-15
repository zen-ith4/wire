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
// Scope note (roadmap R2.3): this silences in-app toasts, sounds and
// web/Electron notifications decided by notification-manager.js. It
// does NOT stop server-side native push (FCM) for DMs, and group push
// does not exist yet at all. The UI says so.
// ============================================================

import { getServerEndpoint } from '../core/server.js';
import { getCurrentUser } from '../core/auth.js';

export const FOREVER = 'forever';

// The roadmap's four durations, offered by the menu in
// chat/mute-menu.js.
export const MUTE_DURATIONS = [
  { label: 'Mute for 1 hour', ms: 60 * 60 * 1000 },
  { label: 'Mute for 8 hours', ms: 8 * 60 * 60 * 1000 },
  { label: 'Mute for 1 week', ms: 7 * 24 * 60 * 60 * 1000 },
  { label: 'Mute forever', ms: FOREVER },
];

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
function storageKey() {
  let origin = '';
  try {
    origin = getServerEndpoint();
  } catch {
    origin = '';
  }
  const userId = Number(getCurrentUser()?.id) || 0;
  return `wire-mutes:${origin}:${userId}`;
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
  writeStore(entries);
  return true;
}

export function unmute(kind, id) {
  const key = conversationKey(kind, id);
  if (!key) return false;
  const entries = readStore();
  if (!(key in entries)) return false;
  delete entries[key];
  writeStore(entries);
  return true;
}

// Toggle semantics the menu uses: mute forever / unmute.
export function toggleMuteForever(kind, id) {
  if (isMuted(kind, id)) return unmute(kind, id);
  return setMute(kind, id, FOREVER);
}