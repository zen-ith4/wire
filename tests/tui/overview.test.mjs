// tests/tui/overview.test.mjs
//
// The Overview snapshot: pure collection, error selection, clock guard,
// file size and the count cache. Ink rendering lives in screens-render.test.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  collectOverview,
  isErrorEntry,
  lastErrors,
  safeClock,
  fileSize,
  createOverviewProvider,
} from '../../scripts/tui/lib/overview.mjs';

function entry(seq, raw, parsed = null) {
  return { seq, at: new Date().toISOString(), raw, parsed };
}

function fakeSupervisor(overrides = {}) {
  return {
    status: 'running',
    running: true,
    uptimeMs: () => 65_000,
    host: '127.0.0.1',
    port: '3000',
    exitInfo: null,
    ...overrides,
  };
}

test('collectOverview copies the supervisor state and environment', () => {
  const s = collectOverview({
    supervisor: fakeSupervisor(),
    env: { NODE_ENV: 'production' },
    dbPath: '/var/lib/wire/data.db',
    dbSizeBytes: 4096,
    userCount: 3,
    folderCount: 2,
    clock: safeClock(null),
  });
  assert.equal(s.status, 'running');
  assert.equal(s.running, true);
  assert.equal(s.uptimeMs, 65_000);
  assert.equal(s.host, '127.0.0.1');
  assert.equal(s.mode, 'production');
  assert.equal(s.dbPath, '/var/lib/wire/data.db');
  assert.equal(s.dbSizeBytes, 4096);
  assert.equal(s.userCount, 3);
  assert.equal(s.folderCount, 2);
  assert.equal(s.clock, null);
  assert.deepEqual(s.lastErrors, []);
});

test('collectOverview survives a missing supervisor', () => {
  const s = collectOverview({});
  assert.equal(s.status, 'stopped');
  assert.equal(s.running, false);
  assert.equal(s.mode, 'development');
  assert.equal(s.host, null);
  assert.equal(s.port, null);
});

test('isErrorEntry accepts 4xx/5xx requests and error-looking raw lines', () => {
  assert.equal(isErrorEntry(entry(1, 'x', { status: 200 })), false);
  assert.equal(isErrorEntry(entry(2, 'x', { status: 404 })), true);
  assert.equal(isErrorEntry(entry(3, 'x', { status: 500 })), true);
  assert.equal(isErrorEntry(entry(4, 'Error: boom')), true);
  assert.equal(isErrorEntry(entry(5, 'EADDRINUSE: port taken')), true);
  assert.equal(isErrorEntry(entry(6, 'wizard: admin created')), false);
  assert.equal(isErrorEntry(null), false);
});

test('lastErrors returns the newest errors in chronological order', () => {
  const entries = [
    entry(1, 'GET /a', { status: 200 }),
    entry(2, 'Error: one'),
    entry(3, 'GET /b', { status: 404 }),
    entry(4, 'fine'),
    entry(5, 'Unhandled rejection'),
  ];
  assert.deepEqual(lastErrors(entries).map((e) => e.seq), [2, 3, 5]);
  assert.deepEqual(lastErrors(entries, 1).map((e) => e.seq), [5]);
  assert.deepEqual(lastErrors(null), []);
});

test('safeClock returns a numeric copy and null on failure', () => {
  const c = safeClock(() => ({ rawMs: 10, effectiveMs: 12, lastSeenMs: 11, behindMs: 1, aheadMs: 0 }));
  assert.deepEqual(c, { rawMs: 10, effectiveMs: 12, lastSeenMs: 11, behindMs: 1, aheadMs: 0 });
  assert.equal(safeClock(null), null);
  assert.equal(safeClock(() => { throw new Error('no clock'); }), null);
  assert.equal(safeClock(() => undefined), null);
});

test('fileSize reports the size or null', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-tui-size-'));
  try {
    const file = path.join(dir, 'data.db');
    fs.writeFileSync(file, '12345');
    assert.equal(fileSize(file), 5);
    assert.equal(fileSize(path.join(dir, 'missing.db')), null);
    assert.equal(fileSize(null), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the provider caches counts for the TTL and degrades on failure', () => {
  let nowMs = 1000;
  let userCalls = 0;
  const provider = createOverviewProvider({
    supervisor: fakeSupervisor(),
    logStream: { all: () => [entry(1, 'Error: boom')] },
    services: {
      userService: { listUsers: () => { userCalls += 1; return [{}, {}]; } },
      fileService: { listAllFolders: () => [{}] },
    },
    now: () => nowMs,
    countsTtlMs: 5000,
  });

  const first = provider();
  assert.equal(first.userCount, 2);
  assert.equal(first.folderCount, 1);
  assert.equal(first.lastErrors.length, 1);
  assert.equal(userCalls, 1);

  nowMs += 1000;
  provider();
  assert.equal(userCalls, 1, 'counts are still cached');

  nowMs += 5000;
  provider();
  assert.equal(userCalls, 2, 'counts are refreshed after the TTL');

  const broken = createOverviewProvider({
    services: { userService: { listUsers: () => { throw new Error('db closed'); } } },
    now: () => 0,
  });
  assert.equal(broken().userCount, null);
});