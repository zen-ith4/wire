// tests/tui/test-output.test.mjs
//
// The Tests screen's profiles/commands, TAP parsing/counters and Chromium
// hint (tests/tui lib), plus the screen rendered against a fake runner: one
// run at a time, live stats, failure names, the exit code and the stop path.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import React from 'react';
import { render } from 'ink-testing-library';
import {
  TEST_PROFILES,
  findProfile,
  profileCommand,
  chromiumWarning,
  emptyTestStats,
  parseTestLine,
  applyTestEvent,
  applyTestLines,
  formatTestStats,
} from '../../scripts/tui/lib/test-output.mjs';
import TestsScreen from '../../scripts/tui/screens/Tests.mjs';

const flush = () => new Promise((resolve) => setTimeout(resolve, 60));

test('profiles use letter keys so digits stay shell tab shortcuts', () => {
  assert.deepEqual(TEST_PROFILES.map((p) => p.key), ['a', 'g', 'c', 'd']);
  assert.deepEqual(TEST_PROFILES.map((p) => p.id), ['all', 'groups', 'crypto', 'docs']);
  assert.equal(findProfile('a').label, 'all tests');
  assert.equal(findProfile('x'), null);
});

test('profileCommand runs the npm-test runner except for docs', () => {
  assert.deepEqual(profileCommand(findProfile('a'), '/usr/bin/node'), {
    cmd: '/usr/bin/node',
    args: ['scripts/run-tests.mjs'],
  });
  assert.deepEqual(profileCommand(findProfile('g'), '/usr/bin/node'), {
    cmd: '/usr/bin/node',
    args: ['scripts/run-tests.mjs', 'tests/groups'],
  });
  assert.deepEqual(profileCommand(findProfile('d'), '/usr/bin/node'), {
    cmd: '/usr/bin/node',
    args: ['--test', 'tests/docs-claims.test.mjs', 'tests/docs-facts.test.mjs'],
  });
  assert.throws(() => profileCommand(null), /unknown test profile/);
});

test('chromiumWarning explains a missing CHROMIUM_DIR and stays quiet when present', () => {
  const missing = chromiumWarning({}, () => false);
  assert.match(missing, /CHROMIUM_DIR/);
  assert.match(missing, /browser test files will fail/);
  assert.equal(chromiumWarning({}, () => true), '');
  assert.match(chromiumWarning({ CHROMIUM_DIR: '/opt/chromium' }, () => false), /\/opt\/chromium/);
});

test('TAP lines update tests/pass/fail, failures and the current subtest', () => {
  const lines = [
    'TAP version 13',
    '# Subtest: formatBytes uses binary units',
    'ok 1 - formatBytes uses binary units',
    'not ok 2 - a failing assertion',
    'not ok 3 - a failing assertion',
    '# tests 3',
    '# pass 2',
    '# fail 1',
    '# skipped 0',
    '# duration_ms 1500.5',
  ];
  const stats = applyTestLines(emptyTestStats(), lines);
  assert.equal(stats.tests, 3);
  assert.equal(stats.pass, 2);
  assert.equal(stats.fail, 1);
  assert.equal(stats.skipped, 0);
  assert.equal(stats.durationMs, 1500.5);
  assert.equal(stats.current, 'formatBytes uses binary units');
  assert.deepEqual(stats.failures, ['a failing assertion'], 'duplicates are collapsed');
  assert.equal(formatTestStats(stats), 'tests 3 · pass 2 · fail 1 · skipped 0 · 1.5s');
});

test('parseTestLine ignores output that is not TAP bookkeeping', () => {
  assert.equal(parseTestLine('plain child output'), null);
  assert.deepEqual(parseTestLine('# Subtest: x'), { type: 'subtest', title: 'x' });
  assert.deepEqual(parseTestLine('not ok 1 - x'), { type: 'failure', title: 'x' });
  assert.deepEqual(parseTestLine('ok 1 - x'), { type: 'ok', title: 'x' });
  assert.deepEqual(parseTestLine('# pass 7'), { type: 'summary', key: 'pass', value: 7 });
});

test('applyTestEvent is immutable and caps the failure list', () => {
  const base = emptyTestStats();
  let next = base;
  for (let i = 0; i < 40; i += 1) {
    next = applyTestEvent(next, { type: 'failure', title: `fail ${i}` });
  }
  assert.equal(base.failures.length, 0);
  assert.equal(next.failures.length, 30);
  assert.equal(next.failures.at(-1), 'fail 39');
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

test('Tests runs the selected suite, counts TAP live and reports the exit code', async () => {
  const spawner = fakeSpawn();
  const instance = render(React.createElement(TestsScreen, {
    root: '/srv/wire',
    env: {},
    spawnImpl: spawner.impl,
    exists: () => true,
  }));
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('not started'));

  instance.stdin.write('a');
  await flush();
  assert.equal(spawner.calls.length, 1);
  assert.deepEqual(spawner.calls[0].args, ['scripts/run-tests.mjs']);
  assert.equal(spawner.calls[0].options.detached, process.platform !== 'win32');

  spawner.child.stdout.emit('data',
    '# Subtest: good\nok 1 - good\n# Subtest: bad\nnot ok 2 - bad\n' +
    '# tests 2\n# pass 1\n# fail 1\n# duration_ms 2000\n');
  await flush();
  let frame = instance.lastFrame() ?? '';
  assert.ok(frame.includes('tests 2 · pass 1 · fail 1'));
  assert.ok(frame.includes('✗ bad'));
  assert.ok(frame.includes('running all tests'));

  spawner.child.emit('close', 1, null);
  await flush();
  frame = instance.lastFrame() ?? '';
  assert.ok(frame.includes('finished (exit 1)'));
  instance.unmount();
});

test('Tests refuses a second run while one is alive and stop kills the child', async () => {
  const spawner = fakeSpawn();
  const instance = render(React.createElement(TestsScreen, {
    root: '/srv/wire',
    env: {},
    spawnImpl: spawner.impl,
    exists: () => true,
  }));
  await flush();

  instance.stdin.write('g');
  await flush();
  assert.equal(spawner.calls.length, 1);
  assert.deepEqual(spawner.calls[0].args, ['scripts/run-tests.mjs', 'tests/groups']);

  instance.stdin.write('c');
  await flush();
  assert.equal(spawner.calls.length, 1, 'one run at a time');
  assert.ok((instance.lastFrame() ?? '').includes('already in progress'));

  instance.stdin.write('s');
  await flush();
  assert.equal(spawner.child.killedWith, 'SIGTERM');
  spawner.child.emit('close', null, 'SIGTERM');
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('stopped'));
  instance.unmount();
});

test('Tests runs the docs checks with node --test and warns about Chromium', async () => {
  const spawner = fakeSpawn();
  const instance = render(React.createElement(TestsScreen, {
    root: '/srv/wire',
    env: {},
    spawnImpl: spawner.impl,
    exists: () => false,
  }));
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('CHROMIUM_DIR'));

  instance.stdin.write('d');
  await flush();
  assert.deepEqual(spawner.calls[0].args, ['--test', 'tests/docs-claims.test.mjs', 'tests/docs-facts.test.mjs']);
  spawner.child.emit('close', 0, null);
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('finished (exit 0)'));
  instance.unmount();
});
