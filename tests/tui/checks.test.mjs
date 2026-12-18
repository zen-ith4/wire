// tests/tui/checks.test.mjs
//
// The Checks screen's parser, target resolution and read-only PROD_CHECKS
// queries (tests/tui lib), plus the screen rendered with a fake smoke child:
// the checklist updates live, WIRE_URL is passed through, stop kills the
// child, and the prod panel shows query rows or a database error.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import React from 'react';
import { render } from 'ink-testing-library';
import Database from 'better-sqlite3';
import {
  parseSmokeLine,
  summarizeSmoke,
  smokeTarget,
  runProdChecks,
  formatRows,
} from '../../scripts/tui/lib/checks.mjs';
import ChecksScreen from '../../scripts/tui/screens/Checks.mjs';

const flush = () => new Promise((resolve) => setTimeout(resolve, 60));

test('parseSmokeLine splits status, name and optional detail', () => {
  assert.deepEqual(parseSmokeLine('PASS  GET /api/version  - {"ok":true}'), {
    status: 'PASS',
    name: 'GET /api/version',
    detail: '{"ok":true}',
  });
  assert.deepEqual(parseSmokeLine('SKIP  login + authenticated reads  - SMOKE_USER not set'), {
    status: 'SKIP',
    name: 'login + authenticated reads',
    detail: 'SMOKE_USER not set',
  });
  assert.deepEqual(parseSmokeLine('WARN  /api/apk/info available:false  - no APK deployed'), {
    status: 'WARN',
    name: '/api/apk/info available:false',
    detail: 'no APK deployed',
  });
  assert.deepEqual(parseSmokeLine('FAIL  POST /api/auth/login  - status 401'), {
    status: 'FAIL',
    name: 'POST /api/auth/login',
    detail: 'status 401',
  });
  assert.deepEqual(parseSmokeLine('PASS  a name with - one dash'), {
    status: 'PASS',
    name: 'a name with - one dash',
    detail: '',
  });
  assert.equal(parseSmokeLine('Wire smoke test -> http://x'), null);
  assert.equal(parseSmokeLine(''), null);
});

test('summarizeSmoke counts every status and keeps SKIP/WARN out of PASS', () => {
  const counts = summarizeSmoke([
    { status: 'PASS' },
    { status: 'PASS' },
    { status: 'FAIL' },
    { status: 'SKIP' },
    { status: 'WARN' },
    { status: 'nonsense' },
  ]);
  assert.deepEqual(counts, { PASS: 2, FAIL: 1, SKIP: 1, WARN: 1 });
});

test('smokeTarget prefers WIRE_URL and otherwise uses the supervised address', () => {
  assert.equal(smokeTarget({ WIRE_URL: 'https://wire.example/' }), 'https://wire.example');
  assert.equal(smokeTarget({ HOST: '10.10.0.7', PORT: '3003' }), 'http://10.10.0.7:3003');
  assert.equal(smokeTarget({}), 'http://127.0.0.1:3000');
});

test('runProdChecks executes the §1/§4 SELECTs and returns their rows', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY, is_active INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE groups (id INTEGER PRIMARY KEY);
      CREATE TABLE direct_messages (id INTEGER PRIMARY KEY, sender_id INTEGER, recipient_id INTEGER);
      CREATE TABLE group_messages (id INTEGER PRIMARY KEY);
    `);
    db.exec(`
      INSERT INTO users (id, is_active) VALUES (1, 1), (2, 0), (3, 1);
      INSERT INTO groups (id) VALUES (1), (2);
      INSERT INTO direct_messages (id, sender_id, recipient_id) VALUES (1, 1, 3), (2, 2, 1), (3, 3, 3);
      INSERT INTO group_messages (id) VALUES (1);
    `);

    const result = runProdChecks(db, new Date('2026-12-14T12:00:00.000Z'));
    assert.equal(result.error, '');
    assert.equal(result.at, '2026-12-14T12:00:00.000Z');

    const totals = result.sections.find((s) => s.id === 'totals');
    assert.deepEqual(totals.rows, [
      { what: 'dm_messages', n: 3 },
      { what: 'group_messages', n: 1 },
      { what: 'users', n: 3 },
      { what: 'groups', n: 2 },
    ]);

    const deactivated = result.sections.find((s) => s.id === 'deactivated');
    assert.deepEqual(deactivated.rows, [{ deactivated_users: 1 }]);

    const residue = result.sections.find((s) => s.id === 'deactivated-dm');
    assert.deepEqual(residue.rows, [{ dm_rows_involving_deactivated_users: 1 }]);
  } finally {
    db.close();
  }
});

test('runProdChecks reports a missing schema per section instead of throwing', () => {
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, is_active INTEGER NOT NULL DEFAULT 0)');
    const result = runProdChecks(db);
    const totals = result.sections.find((s) => s.id === 'totals');
    assert.match(totals.error, /no such table/);
    const deactivated = result.sections.find((s) => s.id === 'deactivated');
    assert.deepEqual(deactivated.rows, [{ deactivated_users: 0 }]);
  } finally {
    db.close();
  }
});

test('runProdChecks without a database says so and runs nothing', () => {
  const result = runProdChecks(null);
  assert.match(result.error, /database is not open/);
  assert.deepEqual(result.sections, []);
  assert.equal(formatRows([]), '(no rows)');
  assert.equal(formatRows([{ what: 'users', n: 3 }]), 'what=users n=3');
});

function fakeSpawn() {
  const calls = [];
  const state = {
    calls,
    child: null,
    impl: (cmd, args, options) => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.killedWith = null;
      child.kill = (signal) => { child.killedWith = signal; };
      calls.push({ cmd, args, options });
      state.child = child;
      return child;
    },
  };
  return state;
}

test('Checks runs smoke with WIRE_URL, shows a live checklist and stops on s', async () => {
  const spawner = fakeSpawn();
  const instance = render(React.createElement(ChecksScreen, {
    root: '/srv/wire',
    env: { WIRE_URL: 'https://wire.example', SMOKE_USER: 'ops' },
    spawnImpl: spawner.impl,
    db: null,
  }));
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('target https://wire.example'));
  assert.ok((instance.lastFrame() ?? '').includes('smoke user ops'));

  instance.stdin.write('r');
  await flush();
  assert.equal(spawner.calls.length, 1);
  const [{ cmd, args, options }] = spawner.calls;
  assert.equal(cmd, process.execPath);
  assert.deepEqual(args, ['/srv/wire/scripts/smoke.mjs']);
  assert.equal(options.env.WIRE_URL, 'https://wire.example');
  assert.equal(options.env.SMOKE_USER, 'ops');
  assert.ok(!('SMOKE_PASS' in options.env) || !options.env.SMOKE_PASS);

  spawner.child.stdout.emit('data', 'PASS  GET /api/version  - {"ok":true}\nFAIL  POST /api/auth/login  - status 401\n');
  await flush();
  let frame = instance.lastFrame() ?? '';
  assert.ok(frame.includes('GET /api/version'));
  assert.ok(frame.includes('status 401'));
  assert.ok(frame.includes('PASS 1 · FAIL 1'));

  instance.stdin.write('s');
  await flush();
  assert.equal(spawner.child.killedWith, 'SIGTERM');
  spawner.child.emit('close', 143);
  await flush();
  frame = instance.lastFrame() ?? '';
  assert.ok(frame.includes('stopped'));
  instance.unmount();
});

test('Checks runs the read-only prod queries and renders their rows', async () => {
  const rowsBySql = (sql) => {
    if (sql.includes('UNION')) return [{ what: 'users', n: 4 }];
    if (sql.includes('dm_rows_involving')) return [{ dm_rows_involving_deactivated_users: 0 }];
    return [{ deactivated_users: 1 }];
  };
  const db = { prepare: (sql) => ({ all: () => rowsBySql(sql) }) };
  const instance = render(React.createElement(ChecksScreen, {
    env: {},
    spawnImpl: fakeSpawn().impl,
    db,
  }));
  await flush();

  instance.stdin.write('p');
  await flush();
  const frame = instance.lastFrame() ?? '';
  assert.ok(frame.includes('what=users n=4'));
  assert.ok(frame.includes('deactivated_users=1'));
  assert.ok(frame.includes('dm_rows_involving_deactivated_users=0'));
  assert.ok(frame.includes('PROD_CHECKS'));
  instance.unmount();
});

test('Checks says why prod queries are unavailable when the db is closed', async () => {
  const instance = render(React.createElement(ChecksScreen, {
    env: {},
    spawnImpl: fakeSpawn().impl,
    db: null,
  }));
  await flush();
  instance.stdin.write('p');
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('database is not open'));
  instance.unmount();
});
