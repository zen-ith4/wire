// tests/tui/log-parse.test.mjs
//
// The logger-line parser and the status classifier, both pure functions.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseServerLine, statusClass } from '../../scripts/tui/lib/log-parse.mjs';

test('a full logger line parses into structured fields', () => {
  const line = '[2026-12-11T10:00:00.123Z] 127.0.0.1 USER:3 GET /api/me 200 12ms';
  const parsed = parseServerLine(line);
  assert.deepEqual(parsed, {
    ts: '2026-12-11T10:00:00.123Z',
    ip: '127.0.0.1',
    user: 'USER:3',
    method: 'GET',
    path: '/api/me',
    status: 200,
    ms: 12,
  });
});

test('GUEST and every method are recognized', () => {
  for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) {
    const parsed = parseServerLine(`[2026-01-01T00:00:00Z] ::ffff:10.0.0.1 GUEST ${method} /x 204 0ms`);
    assert.equal(parsed.method, method);
    assert.equal(parsed.user, 'GUEST');
    assert.equal(parsed.status, 204);
  }
});

test('timestamps without a fraction of a second parse too', () => {
  const parsed = parseServerLine('[2026-01-01T00:00:00Z] 1.2.3.4 USER:1 POST /a 500 900ms');
  assert.equal(parsed.ts, '2026-01-01T00:00:00Z');
  assert.equal(parsed.ms, 900);
});

test('non-logger output is not forced into a request row', () => {
  for (const line of [
    'wire started successfully',
    '    at startServer (/srv/wire/server.js:45:3)',
    '[2026-01-01T00:00:00Z] incomplete',
    '[2026-01-01T00:00:00Z] 1.2.3.4 USER:1 FETCH /a 200 1ms', // unknown method
    '',
  ]) {
    assert.equal(parseServerLine(line), null, `must not parse: ${line}`);
  }
});

test('status classes map to the colour bands the Logs screen uses', () => {
  assert.equal(statusClass(200), '2xx');
  assert.equal(statusClass(299), '2xx');
  assert.equal(statusClass(301), '3xx');
  assert.equal(statusClass(404), '4xx');
  assert.equal(statusClass(500), '5xx');
  assert.equal(statusClass(99), 'unknown');
});