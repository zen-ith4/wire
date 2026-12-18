// scripts/tui/lib/log-parse.mjs
//
// The Express logger (middleware/logger.js) prints one structured line per
// request:
//
//   [2026-12-11T10:00:00.000Z] 127.0.0.1 USER:3 GET /api/me 200 12ms
//
// This module turns that line into an object the Logs screen can colour by
// status class, filter by user/method, and align into columns. Anything that
// does not match (wizard output, stack traces, Caddy logs) returns null and
// is kept as a raw line — the screen must never lose child output.
//
// Pure function; unit-tested in tests/tui/log-parse.test.mjs.

const REQUEST_LINE = /^\[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\]\s+(\S+)\s+(USER:\d+|GUEST)\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\S+)\s+(\d{3})\s+(\d+)ms$/;

export function parseServerLine(line) {
  const match = REQUEST_LINE.exec(line);
  if (!match) return null;

  return {
    ts: match[1],
    ip: match[2],
    user: match[3],
    method: match[4],
    path: match[5],
    status: Number(match[6]),
    ms: Number(match[7]),
  };
}

// Status classes, matching the colour conventions the Logs screen uses.
export function statusClass(status) {
  if (status >= 500) return '5xx';
  if (status >= 400) return '4xx';
  if (status >= 300) return '3xx';
  if (status >= 200) return '2xx';
  if (status >= 100) return '1xx';
  return 'unknown';
}