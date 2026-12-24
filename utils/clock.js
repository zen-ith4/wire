// utils/clock.js
//
// The server clock model (roadmap 07.1, docs/CLOCK_MODEL.md). Two clocks,
// never mixed:
//
//   RAW       Date.now() — only for things that must match an external
//             device clock (TOTP in 07.2; nothing here uses it for expiry).
//   EFFECTIVE max(raw, anchor + monotonic_elapsed, high-water mark) —
//             used for EVERY server-side expiry.
//
// `anchor` is the persisted `last_seen` (server_clock table, single row)
// loaded at startup. Monotonic elapsed comes from process.hrtime, never
// from Date.now(), so:
//   - boot with a 1970/stale clock: effective resumes at last_seen and
//     keeps advancing (downtime is not counted while raw is behind —
//     expiries live longer by at most the downtime);
//   - clock jumps backwards: effective never decreases (nothing revives);
//   - clock jumps forwards: effective follows (fail-early only).
//
// Persistence: written at startup (after load), throttled every
// CLOCK_FLUSH_INTERVAL_MS, and on SIGINT/SIGTERM flush. Never per request.
// The SQL write is MAX(last_seen, ?) so last_seen never moves backwards —
// except via resetLastSeenInDb (the admin CLI), which is the ONLY way
// backwards and is audit-logged by its caller.

const CLOCK_FLUSH_INTERVAL_MS = 45000;
const CLOCK_BEHIND_TOLERANCE_MS = 300000; // 5 min: above flush lag + small slews
const CLOCK_AHEAD_WARN_MS = 86400000; // 24 h

const SERVER_CLOCK_DDL = `
CREATE TABLE IF NOT EXISTS server_clock (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    last_seen INTEGER NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`;

const defaultTimeSource = {
  nowMs: () => Date.now(),
  monoMs: () => Number(process.hrtime.bigint() / 1000000n),
};

let timeSource = defaultTimeSource;

let initialized = false;
let dbHandle = null;
let anchorWallMs = 0;
let anchorMonoMs = 0;
let highWaterMs = 0;
let persistedLastSeenMs = 0;
let lastFlushMonoMs = -Infinity;
let flushTimer = null;
let shutdownHandlersRegistered = false;

function rawNowMs() {
  return timeSource.nowMs();
}

function monoNowMs() {
  return timeSource.monoMs();
}

function ensureAnchored() {
  if (initialized) return;
  anchorWallMs = rawNowMs();
  anchorMonoMs = monoNowMs();
  highWaterMs = anchorWallMs;
  initialized = true;
}

function effectiveNowMs() {
  ensureAnchored();
  const monoElapsed = monoNowMs() - anchorMonoMs;
  const candidate = Math.max(rawNowMs(), anchorWallMs + monoElapsed, highWaterMs);
  highWaterMs = candidate;
  return candidate;
}

function effectiveNowSeconds() {
  return Math.floor(effectiveNowMs() / 1000);
}

function effectiveDate() {
  return new Date(effectiveNowMs());
}

function effectiveIso() {
  return effectiveDate().toISOString();
}

// SQLite CURRENT_TIMESTAMP format (UTC, 'YYYY-MM-DD HH:MM:SS') for the
// effective clock, to pass as a bound parameter instead of CURRENT_TIMESTAMP.
function effectiveSqlTimestamp() {
  return effectiveIso().slice(0, 19).replace('T', ' ');
}

function isoFromMs(ms) {
  return new Date(ms).toISOString();
}

function loadLastSeen(db) {
  db.exec(SERVER_CLOCK_DDL);
  const row = db.prepare('SELECT last_seen FROM server_clock WHERE id = 1').get();
  if (!row || !Number.isFinite(row.last_seen) || row.last_seen <= 0) return 0;
  return row.last_seen;
}

function writeLastSeen(db, valueMs, { allowBackwards = false } = {}) {
  db.exec(SERVER_CLOCK_DDL);
  if (allowBackwards) {
    db.prepare(`
      INSERT INTO server_clock (id, last_seen, updated_at) VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        last_seen = excluded.last_seen,
        updated_at = excluded.updated_at
    `).run(valueMs, effectiveSqlTimestampForMs(valueMs));
  } else {
    db.prepare(`
      INSERT INTO server_clock (id, last_seen, updated_at) VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        last_seen = MAX(server_clock.last_seen, excluded.last_seen),
        updated_at = excluded.updated_at
    `).run(valueMs, effectiveSqlTimestampForMs(valueMs));
  }
}

function effectiveSqlTimestampForMs(ms) {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

function flushClock({ force = false } = {}) {
  if (!dbHandle) return false;
  const mono = monoNowMs();
  if (!force && mono - lastFlushMonoMs < CLOCK_FLUSH_INTERVAL_MS) return false;
  const value = Math.max(effectiveNowMs(), persistedLastSeenMs);
  writeLastSeen(dbHandle, value);
  persistedLastSeenMs = value;
  lastFlushMonoMs = mono;
  return true;
}

function registerShutdownHandlers() {
  if (shutdownHandlersRegistered) return;
  shutdownHandlersRegistered = true;
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, () => {
      try { flushClock({ force: true }); } catch { /* best effort on the way out */ }
      process.exit(0);
    });
  }
}

function clockStatus() {
  const raw = rawNowMs();
  const lastSeen = Math.max(persistedLastSeenMs, anchorWallMs);
  return {
    rawMs: raw,
    effectiveMs: effectiveNowMs(),
    lastSeenMs: lastSeen,
    behindMs: Math.max(0, lastSeen - raw),
    aheadMs: Math.max(0, raw - lastSeen),
  };
}

// Load last_seen, warn loudly if the raw clock disagrees badly, anchor the
// effective clock, persist once, and start the throttled flusher. Never
// refuses to boot for clock reasons.
function initClock(db) {
  dbHandle = db;
  const lastSeen = loadLastSeen(db);
  persistedLastSeenMs = lastSeen;

  const raw = rawNowMs();
  anchorMonoMs = monoNowMs();
  anchorWallMs = lastSeen > 0 ? lastSeen : raw;
  highWaterMs = Math.max(raw, anchorWallMs);
  initialized = true;

  if (lastSeen > 0) {
    const behindMs = lastSeen - raw;
    if (behindMs > CLOCK_BEHIND_TOLERANCE_MS) {
      console.warn(
        `[clock] WARNING: raw clock is ${behindMs} ms BEHIND persisted last_seen ` +
        `(raw=${new Date(raw).toISOString()}, last_seen=${new Date(lastSeen).toISOString()}). ` +
        'Effective time continues from last_seen; downtime while the raw clock is behind is not counted. ' +
        'Fix the OS clock (date/timedatectl) if this persists.'
      );
    }
    const aheadMs = raw - lastSeen;
    if (aheadMs > CLOCK_AHEAD_WARN_MS) {
      console.warn(
        `[clock] WARNING: raw clock is ${aheadMs} ms AHEAD of persisted last_seen ` +
        `(raw=${new Date(raw).toISOString()}, last_seen=${new Date(lastSeen).toISOString()}). ` +
        'Effective time follows the raw clock (things expire sooner). ' +
        'If the OS clock is stuck in the future: fix it, stop the server, then ' +
        '`npm run admin -- clock reset-last-seen --to <iso|now> --yes`.'
      );
    }
  }

  flushClock({ force: true });

  if (flushTimer) clearInterval(flushTimer);
  flushTimer = setInterval(() => {
    try { flushClock(); } catch { /* persistence retries next tick */ }
  }, CLOCK_FLUSH_INTERVAL_MS);
  flushTimer.unref?.();

  registerShutdownHandlers();
  return clockStatus();
}

// Re-read persisted last_seen and re-anchor the effective clock from it,
// without writing or warning. Used by a long-lived process that is not the
// server (the TUI) after clock_reset_last_seen: its in-memory anchor and
// high-water mark still hold the old time, and the throttled flusher would
// otherwise write that old value back over the reset. Also correct after the
// OS clock was fixed, which is the reason a reset is needed in the first
// place. The next flush persists the adopted value plus elapsed time.
function reanchorFromDb(db) {
  const lastSeen = loadLastSeen(db);
  persistedLastSeenMs = lastSeen;
  const raw = rawNowMs();
  anchorMonoMs = monoNowMs();
  anchorWallMs = lastSeen > 0 ? lastSeen : raw;
  highWaterMs = Math.max(raw, anchorWallMs);
  initialized = true;
  return clockStatus();
}

// The ONLY way last_seen moves backwards. Used by the admin CLI (separate
// process, server stopped) — never by server request paths.
function resetLastSeenInDb(db, toMs) {
  if (!Number.isFinite(toMs) || toMs < 0) {
    throw new Error('reset-last-seen: target must be a finite epoch-ms >= 0');
  }
  writeLastSeen(db, Math.floor(toMs), { allowBackwards: true });
  return Math.floor(toMs);
}

// --- test hooks (fake time source; never used by product paths) ---

function _setTimeSourceForTests(source) {
  timeSource = source;
}

function _resetClockForTests() {
  if (flushTimer) clearInterval(flushTimer);
  flushTimer = null;
  initialized = false;
  dbHandle = null;
  anchorWallMs = 0;
  anchorMonoMs = 0;
  highWaterMs = 0;
  persistedLastSeenMs = 0;
  lastFlushMonoMs = -Infinity;
  timeSource = defaultTimeSource;
}

function _debugState() {
  return { initialized, anchorWallMs, anchorMonoMs, highWaterMs, persistedLastSeenMs, lastFlushMonoMs };
}

module.exports = {
  CLOCK_FLUSH_INTERVAL_MS,
  CLOCK_BEHIND_TOLERANCE_MS,
  CLOCK_AHEAD_WARN_MS,
  SERVER_CLOCK_DDL,
  rawNowMs,
  effectiveNowMs,
  effectiveNowSeconds,
  effectiveDate,
  effectiveIso,
  effectiveSqlTimestamp,
  effectiveSqlTimestampForMs,
  isoFromMs,
  initClock,
  flushClock,
  clockStatus,
  loadLastSeen,
  resetLastSeenInDb,
  reanchorFromDb,
  _setTimeSourceForTests,
  _resetClockForTests,
  _debugState,
};
