// scripts/tui/lib/overview.mjs
//
// Gathers the read-only server summary the Overview screen shows. All the
// I/O lives in small injectable pieces so the module is testable without a
// real database: services (userService/fileService) are passed in, the clock
// and file size are injectable, and `collectOverview` is pure over its input.
//
// The counts are cached for a few seconds — the Overview re-renders every
// second for the uptime, and hammering SQLite once a second for a number
// that only changes when an admin acts is pointless.

import fs from 'node:fs';

export const DEFAULT_COUNTS_TTL_MS = 5000;

export function fileSize(filePath) {
  if (!filePath) return null;
  try {
    return fs.statSync(filePath).size;
  } catch {
    return null;
  }
}

// Lines worth surfacing on the Overview: request 4xx/5xx and raw lines that
// look like failures (stack traces, listen errors, unhandled rejections).
const ERROR_TEXT = /\b(error|exception|unhandled|ECONNREFUSED|EADDRINUSE|EACCES|fatal)\b/i;

export function isErrorEntry(entry) {
  if (!entry) return false;
  if (entry.parsed) return entry.parsed.status >= 400;
  return ERROR_TEXT.test(entry.raw || '');
}

export function lastErrors(entries, limit = 5) {
  if (!Array.isArray(entries)) return [];
  const out = [];
  for (let i = entries.length - 1; i >= 0 && out.length < limit; i -= 1) {
    if (isErrorEntry(entries[i])) out.push(entries[i]);
  }
  return out.reverse();
}

// The clock object from utils/clock.js, defensively copied: the TUI must
// still render if the module is not initialised or throws.
export function safeClock(clockStatus) {
  try {
    const s = clockStatus?.();
    if (!s) return null;
    return {
      rawMs: Number(s.rawMs) || 0,
      effectiveMs: Number(s.effectiveMs) || 0,
      lastSeenMs: Number(s.lastSeenMs) || 0,
      behindMs: Number(s.behindMs) || 0,
      aheadMs: Number(s.aheadMs) || 0,
    };
  } catch {
    return null;
  }
}

export function collectOverview({
  supervisor = null,
  logStream = null,
  env = process.env,
  dbPath = null,
  dbSizeBytes = null,
  userCount = null,
  folderCount = null,
  clock = null,
  errorLimit = 5,
} = {}) {
  return {
    status: supervisor?.status ?? 'stopped',
    running: Boolean(supervisor?.running),
    uptimeMs: typeof supervisor?.uptimeMs === 'function' ? supervisor.uptimeMs() : 0,
    host: supervisor?.host ?? null,
    port: supervisor?.port ?? null,
    exitInfo: supervisor?.exitInfo ?? null,
    mode: env?.NODE_ENV || 'development',
    dbPath,
    dbSizeBytes,
    userCount,
    folderCount,
    clock,
    lastErrors: logStream ? lastErrors(logStream.all(), errorLimit) : [],
  };
}

// Builds the snapshot function the Overview calls on its refresh tick.
// `services` is `{ userService, fileService }`; a failing query degrades the
// counts to null instead of breaking the screen.
export function createOverviewProvider({
  supervisor,
  logStream,
  env = process.env,
  dbPath = null,
  services = {},
  clockStatus = null,
  now = () => Date.now(),
  countsTtlMs = DEFAULT_COUNTS_TTL_MS,
} = {}) {
  let cached = { at: -Infinity, userCount: null, folderCount: null };

  function counts(t) {
    if (t - cached.at < countsTtlMs) return cached;
    let userCount = null;
    let folderCount = null;
    try {
      userCount = services.userService?.listUsers?.().length ?? null;
      folderCount = services.fileService?.listAllFolders?.().length ?? null;
    } catch {
      // Leave nulls: the Overview shows "unavailable" rather than crashing.
    }
    cached = { at: t, userCount, folderCount };
    return cached;
  }

  return function snapshot() {
    const t = now();
    const c = counts(t);
    return collectOverview({
      supervisor,
      logStream,
      env,
      dbPath,
      dbSizeBytes: fileSize(dbPath),
      userCount: c.userCount,
      folderCount: c.folderCount,
      clock: safeClock(clockStatus),
    });
  };
}