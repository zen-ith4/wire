// tests/tui/reports-screen.test.mjs
//
// Render tests for the Reports screen (R4.2/D4) against fake ops: the list
// columns, the j/k cursor marker (the position signal that must survive a
// colourless terminal), the dismiss confirmation, and the empty queue.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { render } from 'ink-testing-library';
import ReportsScreen from '../../scripts/tui/screens/Reports.mjs';

const flush = () => new Promise((resolve) => setTimeout(resolve, 60));

function fakeOps(overrides = {}) {
  const calls = [];
  const base = {
    calls,
    listReports: () => [
      {
        id: 2, reporter_id: 2, reporter_username: 'bob', reported_id: 1, reported_username: 'boss',
        reason: 'spam', details: 'ads everywhere', created_at: '2026-12-11T10:00:00.000Z',
      },
      {
        id: 1, reporter_id: 1, reporter_username: 'boss', reported_id: 3, reported_username: 'carol',
        reason: 'harassment', details: null, created_at: '2026-12-10T09:00:00.000Z',
      },
    ],
    dismissReport: (id) => {
      calls.push(['dismissReport', id]);
      return { message: `Dismissed report #${id}.` };
    },
  };
  return { ...base, ...overrides };
}

// The line of the frame that holds one report row.
function rowLine(frame, username) {
  return (frame ?? '').split('\n').find((line) => line.includes(username)) ?? '';
}

test('Reports lists reporters, reported users, reasons and reporter text', async () => {
  const instance = render(React.createElement(ReportsScreen, { ops: fakeOps() }));
  await flush();
  const frame = instance.lastFrame() ?? '';
  assert.ok(frame.includes('2 report(s)'), 'count rendered');
  assert.ok(frame.includes('bob'), 'reporter shown');
  assert.ok(frame.includes('boss'), 'reported user shown');
  assert.ok(frame.includes('spam'), 'reason shown');
  assert.ok(frame.includes('ads everywhere'), 'reporter text shown');
  assert.ok(frame.includes('-'), 'a null details cell renders as a dash');
  instance.unmount();
});

test('j moves the cursor marker to the next report', async () => {
  const instance = render(React.createElement(ReportsScreen, { ops: fakeOps() }));
  await flush();
  let frame = instance.lastFrame() ?? '';
  assert.ok(rowLine(frame, 'bob').includes('›'), 'the first row carries the marker');
  assert.ok(!rowLine(frame, 'carol').includes('›'), 'the second row does not');

  instance.stdin.write('j');
  await flush();
  frame = instance.lastFrame() ?? '';
  assert.ok(rowLine(frame, 'carol').includes('›'), 'the marker moved down');
  assert.ok(!rowLine(frame, 'bob').includes('›'), 'the first row lost it');

  instance.stdin.write('k');
  await flush();
  assert.ok(rowLine(instance.lastFrame() ?? '', 'bob').includes('›'), 'k moves it back');
  instance.unmount();
});

test('d asks for confirmation and only dismisses after y', async () => {
  const ops = fakeOps();
  const instance = render(React.createElement(ReportsScreen, { ops }));
  await flush();

  instance.stdin.write('d');
  await flush();
  let frame = instance.lastFrame() ?? '';
  assert.ok(frame.includes('Dismiss report #2 against "boss"?'), 'confirmation titles the selected report');
  assert.equal(ops.calls.length, 0, 'nothing dismissed before confirming');

  instance.stdin.write('y');
  await flush();
  frame = instance.lastFrame() ?? '';
  assert.deepEqual(ops.calls, [['dismissReport', 2]], 'the selected report is dismissed');
  assert.ok(frame.includes('Dismissed report #2.'), 'notice rendered');
  instance.unmount();
});

test('n cancels the dismissal', async () => {
  const ops = fakeOps();
  const instance = render(React.createElement(ReportsScreen, { ops }));
  await flush();

  instance.stdin.write('d');
  await flush();
  instance.stdin.write('n');
  await flush();
  const frame = instance.lastFrame() ?? '';
  assert.ok(!frame.includes('Dismiss report #2'), 'the dialog closed');
  assert.equal(ops.calls.length, 0, 'nothing dismissed');
  instance.unmount();
});

test('a dismissed report that is already gone surfaces an error', async () => {
  const ops = fakeOps({
    listReports: () => [
      { id: 7, reporter_id: 2, reporter_username: 'bob', reported_id: 1, reported_username: 'boss', reason: 'spam', details: null, created_at: '2026-12-11T10:00:00.000Z' },
    ],
    dismissReport: () => {
      throw new Error('Report #7 no longer exists (swept or already dismissed).');
    },
  });
  const instance = render(React.createElement(ReportsScreen, { ops }));
  await flush();

  instance.stdin.write('d');
  await flush();
  instance.stdin.write('y');
  await flush();
  const frame = instance.lastFrame() ?? '';
  assert.ok(frame.includes('no longer exists'), 'the error is shown, not a crash');
  instance.unmount();
});

test('an empty queue renders the empty state', async () => {
  const instance = render(React.createElement(ReportsScreen, {
    ops: fakeOps({ listReports: () => [] }),
  }));
  await flush();
  const frame = instance.lastFrame() ?? '';
  assert.ok(frame.includes('0 report(s)'), 'count is zero');
  assert.ok(frame.includes('no reports'), 'empty state rendered');
  instance.unmount();
});