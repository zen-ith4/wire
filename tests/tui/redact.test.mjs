// tests/tui/redact.test.mjs
//
// Redaction runs at capture time, before anything is stored or rendered, so
// these assertions are about stored text, not about display.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redactLine } from '../../scripts/tui/lib/redact.mjs';

test('a normal logger line passes through untouched', () => {
  const line = '[2026-12-11T10:00:00.123Z] 127.0.0.1 USER:3 GET /api/me 200 12ms';
  assert.equal(redactLine(line), line);
});

test('Bearer tokens are masked', () => {
  const line = 'Authorization sent: Bearer abcdefghijklmnop.token.here.xz';
  const out = redactLine(line);
  assert.ok(out.includes('Bearer ***'));
  assert.ok(!out.includes('abcdefghijklmnop'));
});

test('a bare JWT is masked even without the Bearer prefix', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbGlhY2UifQ.dGhpc25pc2F0dWVs';
  const out = redactLine(`leaked ${jwt} here`);
  assert.ok(out.includes('***JWT***'));
  assert.ok(!out.includes('eyJhbGci'));
});

test('password assignments are masked in both bare and quoted forms', () => {
  assert.equal(redactLine('password=hunter2secret'), 'password=***');
  assert.equal(redactLine('PASSWORD: Secret123456'), 'PASSWORD: ***');
  assert.equal(redactLine('"password": "hunter2secret"'), '"password": "***"');
});

test('secret keys and derived material are masked', () => {
  assert.ok(redactLine('SMTP_PASSWORD=SuperSecret1').includes('SMTP_PASSWORD=***'));
  assert.ok(redactLine('JWT_SECRET: abcdefghijklmnop').includes('JWT_SECRET: ***'));
  assert.ok(redactLine('auth_key=deadbeef').includes('auth_key=***'));
  assert.ok(redactLine('kdf_salt: 0123456789abcdef').includes('kdf_salt: ***'));
});

test('non-string input is coerced, not crashed', () => {
  assert.equal(redactLine(null), '');
  assert.equal(redactLine(42), '42');
});