// tests/tui/format.test.mjs
//
// Pure formatting helpers used by the Overview (bytes, uptime, timestamps,
// signed deltas). No ink involved.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatBytes,
  formatUptime,
  formatClockTime,
  formatDateTime,
  formatDelta,
} from '../../scripts/tui/lib/format.mjs';

test('formatBytes uses binary units with one decimal', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1536), '1.5 kB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5.0 MB');
  assert.equal(formatBytes(2.25 * 1024 * 1024 * 1024), '2.3 GB');
  assert.equal(formatBytes(null), '?');
  assert.equal(formatBytes(-4), '?');
});

test('formatUptime is compact and stable', () => {
  assert.equal(formatUptime(0), '0s');
  assert.equal(formatUptime(12_400), '12s');
  assert.equal(formatUptime(3 * 60_000 + 12_000), '3m 12s');
  assert.equal(formatUptime(2 * 3_600_000 + 5 * 60_000), '2h 05m');
  assert.equal(formatUptime(3 * 86_400_000 + 4 * 3_600_000), '3d 04h');
});

test('formatClockTime renders HH:MM:SS and degrades safely', () => {
  assert.match(formatClockTime('2026-12-11T10:00:00.000Z'), /^\d{2}:\d{2}:\d{2}$/);
  assert.equal(formatClockTime(''), '--:--:--');
  assert.equal(formatClockTime('not-a-date'), 'not-a-date');
});

test('formatDateTime renders a readable timestamp', () => {
  assert.match(formatDateTime('2026-12-11T10:00:00.000Z'), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.equal(formatDateTime(null), '(none)');
});

test('formatDelta signs the value and switches to seconds above 1s', () => {
  assert.equal(formatDelta(0), '0');
  assert.equal(formatDelta(350), '+350ms');
  assert.equal(formatDelta(-350), '-350ms');
  assert.equal(formatDelta(2000), '+2.0s');
  assert.equal(formatDelta(-2000), '-2.0s');
});