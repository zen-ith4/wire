// Unit tests for the main-process server endpoint validator (design §5.5, §6).
// The case table mirrors validateBareOrigin() in public/js/core/server.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { validateServerEndpoint } = require('../server-endpoint.js');

test('endpoint: https origin is accepted and normalized', () => {
  assert.equal(validateServerEndpoint('https://wire.example.com'), 'https://wire.example.com');
  assert.equal(validateServerEndpoint('https://wire.example.com/'), 'https://wire.example.com');
  assert.equal(validateServerEndpoint('https://wire.example.com:8443'), 'https://wire.example.com:8443');
});

test('endpoint: http loopback is accepted only unpackaged', () => {
  assert.equal(validateServerEndpoint('http://127.0.0.1:3000', { isPackaged: false }), 'http://127.0.0.1:3000');
  assert.equal(validateServerEndpoint('http://localhost:3000', { isPackaged: false }), 'http://localhost:3000');
  assert.equal(validateServerEndpoint('http://[::1]:3000', { isPackaged: false }), 'http://[::1]:3000');
  assert.throws(() => validateServerEndpoint('http://127.0.0.1:3000', { isPackaged: true }), /http only allowed/);
});

test('endpoint: http non-loopback is rejected', () => {
  assert.throws(() => validateServerEndpoint('http://example.com', { isPackaged: false }), /http only allowed on loopback/);
});

test('endpoint: userinfo, path, query, hash are rejected', () => {
  assert.throws(() => validateServerEndpoint('https://user:pass@wire.example.com'), /userinfo/);
  assert.throws(() => validateServerEndpoint('https://wire.example.com/app'), /path/);
  assert.throws(() => validateServerEndpoint('https://wire.example.com/?a=b'), /query/);
  assert.throws(() => validateServerEndpoint('https://wire.example.com/#x'), /hash/);
});

test('endpoint: non-string, empty, and non-http schemes are rejected', () => {
  assert.throws(() => validateServerEndpoint(undefined), /missing or invalid/);
  assert.throws(() => validateServerEndpoint(''), /missing or invalid/);
  assert.throws(() => validateServerEndpoint('not a url'), /invalid server endpoint URL/);
  assert.throws(() => validateServerEndpoint('ftp://wire.example.com'), /unsupported protocol/);
});