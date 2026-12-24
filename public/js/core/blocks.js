// ============================================================
// Block list — client mirror (roadmap R4.1)
// ------------------------------------------------------------
// The server is the source of truth for who is blocked (see
// services/block.service.js); this module holds the pulled list in
// memory so the client can act on it without a round-trip per event:
//
//   - chat/dm.js drops incoming DM events from blocked users and
//     filters them out of the new-chat picker;
//   - chat/group.js hides blocked senders' messages in shared groups
//     (the server cannot filter group delivery per recipient without
//     breaking the shared group-key model — this is the documented
//     client-side-only half of blocking, and the settings UI says so);
//   - settings renders the "Blocked users" list.
//
// Nothing here is authoritative: a stale or missing list only degrades
// these client conveniences, the server still refuses DM sends into a
// block (with the generic 'User not found' answer).
//
// Changes are announced with 'wire:blocks-changed' on window — the
// same non-inline-event convention chat/mute.js uses for muting — so
// open threads, the picker and the settings list can refresh without
// polling. The list is cleared on 'wire:logout' (same treatment as
// chat/drafts.js: account-scoped state must never outlive a session).
// ============================================================

import { api } from './api.js';

// [{ id, username }] — exactly what GET /api/blocks returns.
let blockedUsers = [];

export function isBlocked(userId) {
  const id = Number(userId);
  return blockedUsers.some((u) => u.id === id);
}

// A copy — callers must not mutate the module's state.
export function getBlockedUsers() {
  return blockedUsers.slice();
}

// Pull the list once (app start, and after any block/unblock made on
// this device) and announce it. Non-fatal by design: a failed fetch
// degrades to "nothing blocked on this device" — the server-side
// enforcement is unaffected.
export async function loadBlocks() {
  try {
    blockedUsers = await api('/api/blocks');
  } catch {
    blockedUsers = [];
  }

  announce();
}

// Repaint hint for the open threads/picker/settings list. Constructed
// from the window's own Event (the test harness's per-actor realm
// resolves bare globals to the Node realm, not the actor's window —
// see chat/mute.js's identical note), and never allowed to take the
// load down with it: every consumer of this list repaints on its own
// triggers too, this only makes changes snappier.
function announce() {
  try {
    const Ctor = window?.Event || globalThis.Event;
    if (Ctor && window?.dispatchEvent) {
      window.dispatchEvent(new Ctor('wire:blocks-changed'));
    }
  } catch {
    // Event dispatch is a hint, not a requirement.
  }
}

// Account-scoped state: never survive a logout onto the next account
// on the same page (same rule and mechanism as chat/drafts.js).
window.addEventListener('wire:logout', () => {
  blockedUsers = [];
});