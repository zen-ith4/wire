// tests/tui/screens-render.test.mjs
//
// Render tests for the phase-2 screens: the Logs viewer (columns, filters,
// search, pause, export, scrolling) and the Overview snapshot rendering.
// The shell-level interaction (search capturing keys so digits do not switch
// tabs) is covered at the end against the real App.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { Text } from 'ink';
import { render } from 'ink-testing-library';
import LogsScreen from '../../scripts/tui/screens/Logs.mjs';
import { OverviewView } from '../../scripts/tui/screens/Overview.mjs';
import App from '../../scripts/tui/components/App.mjs';
import { LogStream } from '../../scripts/tui/lib/logstream.mjs';

const flush = () => new Promise((resolve) => setTimeout(resolve, 60));

const REQUEST = (ts, method, pathPart, status, ms) =>
  `[${ts}] 1.2.3.4 USER:1 ${method} ${pathPart} ${status} ${ms}ms`;

function requestLine(pathPart, status = 200, ms = 4, ts = '2026-12-11T10:00:00.000Z') {
  return REQUEST(ts, 'GET', pathPart, status, ms);
}

function makeStream(lines = []) {
  const stream = new LogStream({ capacity: 100 });
  for (const line of lines) stream.push(line);
  return stream;
}

function fakeSupervisor(status = 'running') {
  return {
    status,
    running: status === 'running',
    host: '127.0.0.1',
    port: '3000',
    uptimeMs: () => 1234,
    on: () => {},
    off: () => {},
  };
}

test('Logs renders parsed requests as columns and raw lines verbatim', async () => {
  const logStream = makeStream([
    requestLine('/api/me'),
    'wizard: admin created',
    requestLine('/api/boom', 500, 12),
  ]);
  const instance = render(React.createElement(LogsScreen, { logStream, exportDir: null }));
  await flush();
  const frame = instance.lastFrame() ?? '';
  assert.ok(frame.includes('/api/me'), 'request path shown');
  assert.ok(frame.includes('200'), 'status shown');
  assert.ok(frame.includes('wizard: admin created'), 'raw line kept');
  assert.ok(frame.includes('/api/boom'));
  instance.unmount();
});

test('f cycles all → requests → errors', async () => {
  const logStream = makeStream([
    requestLine('/api/me'),
    'plain raw line',
    requestLine('/api/missing', 404),
  ]);
  const instance = render(React.createElement(LogsScreen, { logStream, exportDir: null }));
  await flush();

  instance.stdin.write('f');
  await flush();
  let frame = instance.lastFrame() ?? '';
  assert.ok(frame.includes('/api/me'));
  assert.ok(!frame.includes('plain raw line'), 'requests filter hides raw lines');
  assert.ok(frame.includes('filter: requests'));

  instance.stdin.write('f');
  await flush();
  frame = instance.lastFrame() ?? '';
  assert.ok(frame.includes('/api/missing'), 'errors filter keeps 4xx');
  assert.ok(!frame.includes('/api/me'), 'errors filter drops 2xx');
  assert.ok(frame.includes('filter: errors'));

  instance.stdin.write('f');
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('filter: all'));
  instance.unmount();
});

test('/ searches and Enter applies the query', async () => {
  const logStream = makeStream([requestLine('/api/me'), requestLine('/api/other')]);
  const instance = render(React.createElement(LogsScreen, { logStream, exportDir: null }));
  await flush();

  instance.stdin.write('/');
  await flush();
  instance.stdin.write('me');
  await flush();
  instance.stdin.write('\r');
  await flush();
  const frame = instance.lastFrame() ?? '';
  assert.ok(frame.includes('/api/me'), 'matching line stays');
  assert.ok(!frame.includes('/api/other'), 'non-matching line is filtered out');
  assert.ok(frame.includes('/me'), 'query is shown in the status line');
  instance.unmount();
});

test('p pauses the view and resumes it', async () => {
  const logStream = makeStream([requestLine('/api/first')]);
  const instance = render(React.createElement(LogsScreen, { logStream, exportDir: null }));
  await flush();

  instance.stdin.write('p');
  await flush();
  logStream.push(requestLine('/api/during-pause'));
  await flush();
  assert.ok(!(instance.lastFrame() ?? '').includes('/api/during-pause'), 'paused view is frozen');
  assert.ok((instance.lastFrame() ?? '').includes('PAUSED'));

  instance.stdin.write('p');
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('/api/during-pause'), 'resumed view catches up');
  instance.unmount();
});

test('e exports the visible lines to the export directory', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-tui-export-'));
  try {
    const logStream = makeStream([requestLine('/api/me'), 'raw note']);
    const instance = render(React.createElement(LogsScreen, { logStream, exportDir: dir }));
    await flush();
    instance.stdin.write('e');
    await flush();
    const files = fs.readdirSync(dir);
    assert.equal(files.length, 1, 'one export file written');
    const text = fs.readFileSync(path.join(dir, files[0]), 'utf8');
    assert.ok(text.includes('/api/me'));
    assert.ok(text.includes('raw note'));
    assert.ok((instance.lastFrame() ?? '').includes('exported 2 lines'));
    instance.unmount();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('g jumps to the oldest line and G back to the tail', async () => {
  const lines = [];
  for (let i = 0; i < 40; i += 1) lines.push(requestLine(`/api/line-${i}`));
  const logStream = makeStream(lines);
  const instance = render(React.createElement(LogsScreen, { logStream, exportDir: null }));
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('/api/line-39'), 'starts at the tail');

  instance.stdin.write('g');
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('/api/line-0'), 'oldest line visible');

  instance.stdin.write('G');
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('/api/line-39'), 'back at the tail');
  instance.unmount();
});

test('OverviewView renders server, database, clock and errors', async () => {
  const snapshot = {
    status: 'running',
    running: true,
    uptimeMs: 65_000,
    host: '127.0.0.1',
    port: '3000',
    exitInfo: null,
    mode: 'production',
    dbPath: '/srv/wire/data.db',
    dbSizeBytes: 1536,
    userCount: 3,
    folderCount: 2,
    clock: { rawMs: 0, effectiveMs: 0, lastSeenMs: 0, behindMs: 400_000, aheadMs: 0 },
    lastErrors: [
      { seq: 7, at: '2026-12-11T10:00:00.000Z', raw: 'GET /api/boom 500', parsed: { status: 500 } },
    ],
  };
  const instance = render(React.createElement(OverviewView, { snapshot }));
  await flush();
  const frame = instance.lastFrame() ?? '';
  assert.ok(frame.includes('running'));
  assert.ok(frame.includes('uptime 1m 05s'));
  assert.ok(frame.includes('127.0.0.1:3000'));
  assert.ok(frame.includes('production'));
  assert.ok(frame.includes('/srv/wire/data.db'));
  assert.ok(frame.includes('1.5 kB'));
  assert.ok(frame.includes('3'), 'user count');
  assert.ok(frame.includes('behind'), 'clock drift shown');
  assert.ok(frame.includes('GET /api/boom 500'), 'recent error shown');
  instance.unmount();
});

test('OverviewView degrades to unavailable instead of crashing', async () => {
  const instance = render(React.createElement(OverviewView, {
    snapshot: {
      status: 'stopped', running: false, uptimeMs: 0, host: null, port: null,
      exitInfo: { code: 1, signal: null }, mode: 'development', dbPath: null,
      dbSizeBytes: null, userCount: null, folderCount: null, clock: null, lastErrors: [],
    },
  }));
  await flush();
  const frame = instance.lastFrame() ?? '';
  assert.ok(frame.includes('unavailable'));
  assert.ok(frame.includes('exit 1'));
  assert.ok(frame.includes('none since the TUI started'));
  instance.unmount();
});

test('typing in the Logs search box does not switch tabs', async () => {
  const logStream = makeStream([requestLine('/api/me')]);
  const screens = [
    { key: 'overview', label: 'Overview', hints: '', render: () => React.createElement(Text, null, 'Overview body') },
    { key: 'logs', label: 'Logs', hints: '', render: () => React.createElement(LogsScreen, { logStream, exportDir: null }) },
  ];
  const instance = render(React.createElement(App, { supervisor: fakeSupervisor('running'), screens }));
  await flush();
  instance.stdin.write('2');
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('/api/me'));

  instance.stdin.write('/');
  await flush();
  instance.stdin.write('4');
  await flush();
  const frame = instance.lastFrame() ?? '';
  assert.ok(frame.includes('/api/me'), 'still on the Logs screen while typing');
  assert.ok(!frame.includes('Overview body'));
  instance.unmount();
});