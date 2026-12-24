// ============================================================
// Disappearing messages — client expiry side (roadmap R6.3)
// ------------------------------------------------------------
// The SERVER is authoritative for deletion: services/expirySweeper.js
// removes expired rows within ~60 s and emits the EXISTING
// dm-message-deleted / group-message-deleted events, whose handlers
// already run the full cache purge. This module covers the gaps:
//
//   1. render-time hiding — a row whose expires_at has passed must
//      never be drawn even if the server sweep has not run yet
//      (a fresh fetch can legitimately return rows that expire while
//      the user is looking at them; the thread's isHiddenMessage
//      seam and dm.js's render loops consult isMessageExpired).
//   2. crossing expiry while mounted — a per-minute watch removes
//      expired rows from the mounted conversation through the SAME
//      removal functions the delete-event handlers use
//      (dm.js removeDmMessage / thread.removeMessage), which also run
//      the derived-data purge (attachment secrets, IDB entries,
//      voice waveforms, blob URLs) and the row-removal animation the
//      design asks for. Reduced motion is inherited from animateRemoval.
//
// Both sides compare against the client's own clock (the server's
// delete event is the authoritative cleanup); a skewed clock only
// shifts the local hide by the skew, never the server's deletion.
//
// Module state lives here so dm.js/group.js only register their
// mounted-conversation scans; the watch starts once from the app
// bootstrap. Sweeps check their own mounted state at call time, so
// they are inert between logouts (dm.js nulls dmEntry on
// wire:logout; group.js reads the live activeGroupId).
// ============================================================

// Aligned with the server sweeper's tick (services/expirySweeper.js)
// so a local hide and the server's delete event arrive at similar
// times — the event then confirms a removal the user already saw.
export const EXPIRY_WATCH_INTERVAL_MS = 60 * 1000;

/**
 * A message whose server-stamped expires_at has passed. expires_at is
 * epoch ms stamped at insert (services/dm.service.js /
 * groupMessages.service.js expiresAtForNewMessage); anything else —
 * NULL, missing, non-number — never expires client-side.
 */
export function isMessageExpired(msg) {
  const at = msg && msg.expires_at;
  return typeof at === 'number' && at <= Date.now();
}

// Sweeps registered by the conversation modules (dm.js, group.js).
// Each takes no arguments and inspects its own mounted state; an
// unmounted conversation is a no-op.
const sweeps = new Set();

export function registerExpirySweep(fn) {
  sweeps.add(fn);
  return fn;
}

let watchTimer = null;

function runSweeps() {
  for (const sweep of sweeps) {
    try {
      sweep();
    } catch (e) {
      // One broken conversation must not take the watch down.
      console.error('[expiry] sweep failed:', e);
    }
  }
}

/**
 * Start the per-minute expiry watch (idempotent). Removal happens
 * through the registered sweeps only — nothing here touches caches
 * or the DOM directly.
 */
export function startExpiryWatch(intervalMs = EXPIRY_WATCH_INTERVAL_MS) {
  if (watchTimer) return;
  watchTimer = setInterval(runSweeps, intervalMs);
}

/** Test hook: stop the watch and forget every registered sweep. */
export function resetExpiryWatch() {
  if (watchTimer) {
    clearInterval(watchTimer);
    watchTimer = null;
  }
  sweeps.clear();
}