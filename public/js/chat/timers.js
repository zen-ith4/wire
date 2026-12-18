// ============================================================
// Disappearing-message timers (roadmap R6.3)
// ------------------------------------------------------------
// The client half of the disappearing-messages feature. The SERVER
// is authoritative for both the setting (conversation_timers rows,
// /api/settings/disappearing) and the deletion (services/
// expirySweeper.js); this module only mirrors the setting so the UI
// can render it without a round-trip on every paint:
//
//   - a small in-memory store (kind+id -> ttlMs, absent = OFF),
//     hydrated once per login from GET /api/settings/disappearing;
//   - PUT on change (optimistic, reverted on failure);
//   - 'conversation-timer-updated' events applied to the store, so
//     a change made on another device lands here too;
//   - the countdown label for messages that carry expires_at, plus
//     the minute watch that removes crossed rows (chat/expiry.js);
//   - the system notice shown when the setting changes.
//
// Mirrors chat/mute.js's shape (store + server mirror + events) but
// with the inversion mute.js needs and this one doesn't: mutes are
// LOCAL-first preferences, timers are SERVER-first settings — there
// is no localStorage copy, because a stale local value would be
// worse than asking the server. A failed hydration leaves every
// conversation OFF until the next refresh; nothing throws.
// ============================================================

import { api } from '../core/api.js';
import { getCurrentUser } from '../core/auth.js';
import { t } from '../core/i18n.js';
import { showToast } from '../core/utils.js';

// The standard options offered by the menu (chat/timer-menu.js).
// ttlMs = 0 is OFF; the server accepts 0 or MIN_TTL_MS..MAX_TTL_MS
// (1 minute .. 1 year, services/conversationTimers.service.js).
export const TIMER_DURATIONS = [
  { labelKey: 'chat.timers.for_1_hour', ms: 60 * 60 * 1000 },
  { labelKey: 'chat.timers.for_24_hours', ms: 24 * 60 * 60 * 1000 },
  { labelKey: 'chat.timers.for_7_days', ms: 7 * 24 * 60 * 60 * 1000 },
];

export const OFF = 0;

// kind ids: 'dm' keys on the peer's user id, 'group' on the group id
// (same two id spaces as the mute store).
function conversationKey(kind, id) {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) return null;
  if (kind !== 'dm' && kind !== 'group') return null;
  return `${kind}:${n}`;
}

const store = new Map();

/**
 * The conversation's timer, or null when it is OFF (never set, or
 * explicitly turned off). Read this instead of peeking at the store.
 */
export function getTimer(kind, id) {
  const key = conversationKey(kind, id);
  if (!key) return null;
  const ttl = store.get(key);
  return typeof ttl === 'number' && ttl > OFF ? ttl : null;
}

export function isTimerOn(kind, id) {
  return getTimer(kind, id) !== null;
}

/** Human label for a ttl ("1 hour", "24 hours", "3 days"…). */
export function formatTtl(ms) {
  if (!(ms > 0)) return t('chat.timers.off');
  const hours = Math.floor(ms / (60 * 60 * 1000));
  if (hours === 24) return t('chat.timers.for_24_hours');
  if (hours >= 24 && ms % (24 * 60 * 60 * 1000) === 0) {
    const days = hours / 24;
    // Exactly one week keeps the menu option's label; everything
    // else counts days ("2 days", "14 days"…).
    return days === 7
      ? t('chat.timers.for_7_days')
      : t('chat.timers.for_n_days', { count: days });
  }
  if (hours >= 1 && ms % (60 * 60 * 1000) === 0) {
    return t('chat.timers.for_n_hours', { count: hours });
  }
  const minutes = Math.max(1, Math.round(ms / (60 * 1000)));
  return t('chat.timers.for_n_minutes', { count: minutes });
}

/** Compact countdown label: "3h", "2d", "45m". */
export function formatCountdown(ms) {
  if (!(ms > 0)) return '';
  // Rounding, never floor: a label reading "2h" while three hours
  // remain looks like a lie ten seconds after the row rendered.
  if (ms >= 24 * 60 * 60 * 1000) return `${Math.max(1, Math.round(ms / (24 * 60 * 60 * 1000)))}d`;
  if (ms >= 60 * 60 * 1000) return `${Math.max(1, Math.round(ms / (60 * 60 * 1000)))}h`;
  return `${Math.max(1, Math.round(ms / (60 * 1000)))}m`;
}

// window's own CustomEvent when present (the test harnesses resolve
// bare globals to the Node realm, not the actor's window); dispatch is
// a hint, never a requirement — listeners repaint on their own triggers
// too. Same guard as chat/mute.js's dispatch.
function dispatchChanged(detail = {}) {
  try {
    const Ctor = window?.CustomEvent || globalThis.CustomEvent;
    if (Ctor && window?.dispatchEvent) {
      window.dispatchEvent(new Ctor('wire:timers-changed', { detail: { ...detail } }));
    }
  } catch {
    // Best effort only.
  }
}

/**
 * Persist a change: optimistic store update, PUT to the server, revert
 * + toast on failure. Resolves true when the server accepted it.
 * Permission refusals (403, group non-elevated) land in the revert
 * path too — the server is the final gate, this just mirrors its
 * answer to the user.
 */
export async function setTimer(kind, id, ttlMs) {
  const key = conversationKey(kind, id);
  if (!key) return false;

  const previous = store.has(key) ? store.get(key) : OFF;
  store.set(key, ttlMs);
  dispatchChanged({ kind, id: Number(id) });

  try {
    const res = await api('/api/settings/disappearing', {
      method: 'PUT',
      // api() does not set Content-Type itself (compare chat/mute.js's
      // mirror sync): without it the server parses an empty body and
      // refuses the change.
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind, conversationId: Number(id), ttlMs }),
    });
    // Trust the server's answer over the optimistic value (it clamps
    // and validates; the shape is {timer:{kind,conversationId,ttlMs}}).
    const serverTtl = res?.timer?.ttlMs;
    store.set(key, Number.isInteger(serverTtl) && serverTtl >= OFF ? serverTtl : ttlMs);
    dispatchChanged({ kind, id: Number(id) });
    return true;
  } catch (err) {
    store.set(key, previous);
    dispatchChanged({ kind, id: Number(id) });
    showToast(err?.message || t('chat.timers.update_failed'), 'error');
    return false;
  }
}

/**
 * Pull every timer belonging to this user once per login (app bootstrap
 * calls it next to syncMutesFromServer). Failures are non-fatal: the
 * store stays empty (every conversation renders OFF) and the next
 * event or refresh fixes it.
 */
export async function hydrateTimers() {
  try {
    const { timers } = await api('/api/settings/disappearing');
    store.clear();
    for (const timer of timers || []) {
      if (timer?.kind && Number.isInteger(timer.ttlMs) && timer.ttlMs > OFF) {
        store.set(conversationKey(timer.kind, timer.conversationId), timer.ttlMs);
      }
    }
    dispatchChanged({ all: true });
  } catch {
    // Non-fatal: OFF everywhere until the next hydrate/event.
  }
}

/**
 * Apply a 'conversation-timer-updated' event (socket.js registers it).
 *
 * DM payloads are symmetric-but-peer-keyed: the server sends
 * {kind:'dm', userIds:[peer, setter], ttlMs, changedBy, changedByName}
 * — there is no conversationId because each side addresses the DM by
 * the OTHER user's id. The peer is therefore userIds minus me.
 * Group payloads carry conversationId directly.
 */
export function applyTimerUpdated(payload) {
  const me = Number(getCurrentUser()?.id) || 0;
  if (!me || !payload) return;

  if (payload.kind === 'dm') {
    const userIds = Array.isArray(payload.userIds) ? payload.userIds.map(Number) : [];
    if (!userIds.includes(me)) return;
    const peer = userIds.find((u) => u !== me && u > 0);
    if (!peer) return;
    const ttl = Number(payload.ttlMs);
    if (!Number.isInteger(ttl) || ttl < OFF) return;
    store.set(`dm:${peer}`, ttl);
    dispatchChanged({ kind: 'dm', id: peer });
    return;
  }

  if (payload.kind === 'group') {
    const gid = Number(payload.conversationId);
    if (!Number.isInteger(gid) || gid <= 0) return;
    const ttl = Number(payload.ttlMs);
    if (!Number.isInteger(ttl) || ttl < OFF) return;
    store.set(`group:${gid}`, ttl);
    dispatchChanged({ kind: 'group', id: gid });
  }
}

// ------------------------------------------------------------
// Countdown refresh
// ------------------------------------------------------------
//
// Messages carrying expires_at render a small countdown label
// (data-expiry-at). ONE interval refreshes every visible label every
// minute — no per-message timers (the design's explicit rule), and
// reduced-motion users get the same behaviour because nothing
// animates: the text simply updates. Rows that actually cross expiry
// are removed by chat/expiry.js's watch; this label only keeps
// ticking down while they are still on screen.

const COUNTDOWN_INTERVAL_MS = 60 * 1000;
let countdownTimer = null;

export function startExpiryCountdown(intervalMs = COUNTDOWN_INTERVAL_MS) {
  if (countdownTimer) return;
  countdownTimer = setInterval(refreshCountdowns, intervalMs);
}

export function refreshCountdowns() {
  const now = Date.now();
  document.querySelectorAll('[data-expiry-at]').forEach((el) => {
    const at = Number(el.dataset.expiryAt);
    if (!Number.isFinite(at)) return;
    const remaining = at - now;
    if (remaining <= 0) {
      // The row is gone moments later (chat/expiry.js watch); blank
      // the label so it never shows a negative countdown.
      el.textContent = '';
      el.hidden = true;
      return;
    }
    el.textContent = formatCountdown(remaining);
    el.title = t('chat.timers.expires_in', { duration: formatTtl(remaining) });
  });
}

export function stopExpiryCountdown() {
  if (countdownTimer) {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }
}

/** Test hook: wipe the store (logout boundary). */
export function resetTimers() {
  store.clear();
  stopExpiryCountdown();
}

// ------------------------------------------------------------
// System notice on change
// ------------------------------------------------------------
//
// "Messages in this conversation disappear after X" — shown inside
// the thread when the setting changes, on BOTH sides (the design's
// resolution of §8.2: it is conversation state, not a private
// confirmation). Rendered as a transient centered notice at the top
// of the message list; the next re-render clears the container and
// with it the notice. No animation is inserted (a notice that pops
// in is enough; removal is instant), so reduced-motion users get
// identical behavior.

const NOTICE_LINGER_MS = 8000;

export function noticeText(kind, ttlMs) {
  return t(
    kind === 'group' ? 'chat.timers.notice_group' : 'chat.timers.notice_dm',
    { duration: formatTtl(ttlMs) }
  );
}

export function renderTimerNotice(container, text) {
  if (!container) return;
  // One notice at a time: a newer change replaces the older one.
  container.querySelectorAll('.chat-timer-notice').forEach((n) => n.remove());

  const notice = document.createElement('div');
  notice.className = 'chat-timer-notice';
  notice.setAttribute('role', 'status');
  notice.textContent = text;
  container.insertBefore(notice, container.firstChild);

  setTimeout(() => {
    // The container may have been re-rendered or torn down (thread
    // switch, logout) by now; a detached node needs no dismissal.
    if (notice.isConnected) notice.remove();
  }, NOTICE_LINGER_MS);
}