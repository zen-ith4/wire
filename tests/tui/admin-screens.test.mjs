// tests/tui/admin-screens.test.mjs
//
// Render tests for the phase-3 admin screens against fake ops objects (the
// real database paths live in admin-ops.test.mjs). What matters here is the
// interaction contract: the create form masks the password, destructive
// actions wait for a confirmation, the clock refuses to reset while the
// server is supervised, and the audit detail panel toggles.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { render } from 'ink-testing-library';
import UsersScreen from '../../scripts/tui/screens/Users.mjs';
import FoldersScreen from '../../scripts/tui/screens/Folders.mjs';
import ClockScreen from '../../scripts/tui/screens/Clock.mjs';
import AuditScreen from '../../scripts/tui/screens/Audit.mjs';

const flush = () => new Promise((resolve) => setTimeout(resolve, 60));

function fakeOps(overrides = {}) {
  const calls = [];
  const base = {
    calls,
    listUsers: () => [
      { id: 1, username: 'boss', email: 'boss@x.invalid', is_admin: 1, is_active: 1, auth_scheme: 'argon2id', created_at: '2026-01-01' },
      { id: 2, username: 'bob', email: 'bob@x.invalid', is_admin: 0, is_active: 0, auth_scheme: 'argon2id', created_at: '2026-01-02' },
    ],
    listFolders: () => [
      { id: 1, display_name: 'share', path: '/srv/share', owner_id: null },
      { id: 2, display_name: 'pics', path: '/srv/pics', owner_id: 2 },
    ],
    listAudit: () => [
      {
        id: 9, admin_id: null, admin_username: 'server (CLI)', action: 'create_user',
        target_type: 'user', target_id: 2, details: { source: 'tui', username: 'bob' },
        created_at: '2026-12-11T10:00:00.000Z',
      },
      {
        id: 8, admin_id: null, admin_username: null, action: 'clock_reset_last_seen',
        target_type: 'server_clock', target_id: 1, details: { source: 'cli', to_last_seen: 0 },
        created_at: '2026-12-11T09:00:00.000Z',
      },
    ],
    clockStatus: () => ({ rawMs: 1_000, effectiveMs: 1_000, lastSeenMs: 2_000, behindMs: 1_000, aheadMs: 0 }),
    setAdmin: (username) => { calls.push(['setAdmin', username]); return { changed: true, message: `moved to "${username}"` }; },
    deleteUser: (username) => { calls.push(['deleteUser', username]); return { message: `Deleted "${username}".` }; },
    createUser: async (values) => { calls.push(['createUser', values]); return { message: `Created "${values.username}".` }; },
    addFolder: (values) => { calls.push(['addFolder', values]); return { message: `Shared "${values.folderPath}".` }; },
    resetLastSeen: (toMs) => { calls.push(['resetLastSeen', toMs]); return { message: 'last_seen reset.' }; },
  };
  return { ...base, ...overrides };
}

test('Users lists accounts with admin and active state', async () => {
  const instance = render(React.createElement(UsersScreen, { ops: fakeOps() }));
  await flush();
  const frame = instance.lastFrame() ?? '';
  assert.ok(frame.includes('boss'));
  assert.ok(frame.includes('bob'));
  assert.ok(frame.includes('2 user(s)'));
  assert.ok(frame.includes('yes'), 'admin flag rendered');
  instance.unmount();
});

test('list rows carry the cursor marker on the selected row only', async () => {
  const users = render(React.createElement(UsersScreen, { ops: fakeOps() }));
  await flush();
  let line = (users.lastFrame() ?? '').split('\n').find((l) => l.includes('boss@x.invalid'));
  assert.ok(line?.includes('›'), 'Users marks the selected row');
  users.unmount();

  const folders = render(React.createElement(FoldersScreen, { ops: fakeOps() }));
  await flush();
  line = (folders.lastFrame() ?? '').split('\n').find((l) => l.includes('/srv/share'));
  assert.ok(line?.includes('›'), 'Folders marks the selected row');
  folders.unmount();

  const audit = render(React.createElement(AuditScreen, { ops: fakeOps() }));
  await flush();
  line = (audit.lastFrame() ?? '').split('\n').find((l) => l.includes('create_user'));
  assert.ok(line?.includes('›'), 'Audit marks the selected row');
  audit.unmount();
});

test('Users create form masks the password and never prints it', async () => {
  const ops = fakeOps();
  const instance = render(React.createElement(UsersScreen, { ops }));
  await flush();

  instance.stdin.write('c');
  await flush();
  instance.stdin.write('dave');
  await flush();
  instance.stdin.write('\r');
  await flush();
  instance.stdin.write('dave@x.invalid');
  await flush();
  instance.stdin.write('\r');
  await flush();
  instance.stdin.write('temporary-pass-1');
  await flush();

  const typingFrame = instance.lastFrame() ?? '';
  assert.ok(typingFrame.includes('temporary password'));
  assert.ok(typingFrame.includes('*'.repeat('temporary-pass-1'.length)));
  assert.ok(!typingFrame.includes('temporary-pass-1'), 'password is never rendered');

  instance.stdin.write('\r');
  await flush();
  instance.stdin.write('temporary-pass-1');
  await flush();
  instance.stdin.write('\r');
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('Created "dave".'));

  const created = ops.calls.find(([name]) => name === 'createUser');
  assert.deepEqual(created[1], { username: 'dave', email: 'dave@x.invalid', password: 'temporary-pass-1' });
  instance.unmount();
});

test('Users set-admin waits for a confirmation', async () => {
  const ops = fakeOps();
  const instance = render(React.createElement(UsersScreen, { ops }));
  await flush();

  instance.stdin.write('a');
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('Make "boss" the admin?'));
  assert.equal(ops.calls.length, 0, 'nothing happens before confirming');

  instance.stdin.write('n');
  await flush();
  assert.equal(ops.calls.length, 0);
  assert.ok(!(instance.lastFrame() ?? '').includes('moved to'));

  instance.stdin.write('a');
  await flush();
  instance.stdin.write('y');
  await flush();
  assert.deepEqual(ops.calls, [['setAdmin', 'boss']]);
  instance.unmount();
});

test('Users delete is confirmed before it runs', async () => {
  const ops = fakeOps();
  const instance = render(React.createElement(UsersScreen, { ops }));
  await flush();

  instance.stdin.write('j'); // bob
  await flush();
  instance.stdin.write('d');
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('Delete "bob"?'));
  assert.equal(ops.calls.length, 0);

  instance.stdin.write('y');
  await flush();
  assert.deepEqual(ops.calls, [['deleteUser', 'bob']]);
  instance.unmount();
});

test('Folders lists shares and adds a path through the form', async () => {
  const ops = fakeOps();
  const instance = render(React.createElement(FoldersScreen, { ops }));
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('/srv/share'));

  instance.stdin.write('a');
  await flush();
  instance.stdin.write('/srv/new');
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('/srv/new'));
  instance.stdin.write('\r');
  await flush();

  assert.deepEqual(ops.calls, [['addFolder', { folderPath: '/srv/new' }]]);
  assert.ok((instance.lastFrame() ?? '').includes('Shared "/srv/new".'));
  instance.unmount();
});

test('Clock refuses to reset while the server is running', async () => {
  const ops = fakeOps();
  const instance = render(React.createElement(ClockScreen, {
    ops,
    supervisor: { running: true, status: 'running' },
  }));
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('stop it before resetting'));

  instance.stdin.write('r');
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('The server is running'));
  assert.equal(ops.calls.length, 0);
  instance.unmount();
});

test('Clock resets last_seen after a confirmation when stopped', async () => {
  const ops = fakeOps();
  const instance = render(React.createElement(ClockScreen, {
    ops,
    supervisor: { running: false, status: 'stopped' },
  }));
  await flush();

  instance.stdin.write('r');
  await flush();
  instance.stdin.write('now');
  await flush();
  instance.stdin.write('\r');
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('Reset last_seen?'));
  assert.equal(ops.calls.length, 0);

  instance.stdin.write('y');
  await flush();
  const call = ops.calls.find(([name]) => name === 'resetLastSeen');
  assert.ok(call, 'reset called');
  assert.ok(Math.abs(call[1] - Date.now()) < 60_000);
  assert.ok((instance.lastFrame() ?? '').includes('last_seen reset.'));
  instance.unmount();
});

test('Audit renders entries, sources and the detail panel', async () => {
  const instance = render(React.createElement(AuditScreen, { ops: fakeOps() }));
  await flush();
  let frame = instance.lastFrame() ?? '';
  assert.ok(frame.includes('create_user'));
  assert.ok(frame.includes('clock_reset_last_seen'));
  assert.ok(frame.includes('tui'));
  assert.ok(frame.includes('cli'));

  instance.stdin.write('m');
  await flush();
  frame = instance.lastFrame() ?? '';
  assert.ok(frame.includes('"source":"tui"'), 'details JSON shown');
  instance.unmount();
});
