// Unit tests for the app-enforced CSP builder (design §8).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildCsp } = require('../csp.js');

const directives = (csp) => Object.fromEntries(
  csp.split('; ').map((d) => {
    const [name, ...rest] = d.trim().split(' ');
    return [name, rest.join(' ')];
  })
);

test('csp: https server lists the server origin in connect/img/media and the wss origin', () => {
  const csp = buildCsp('https://wire.example.com');
  const d = directives(csp);
  assert.equal(d['default-src'], "'self'");
  assert.equal(d['script-src'], "'self'");
  assert.equal(d['style-src'], "'self'");
  assert.equal(d['font-src'], "'self'");
  assert.ok(d['img-src'].includes('https://wire.example.com'));
  assert.ok(d['media-src'].includes('https://wire.example.com'));
  assert.ok(d['connect-src'].includes('https://wire.example.com'));
  assert.ok(d['connect-src'].includes('wss://wire.example.com'));
  assert.equal(d['object-src'], "'none'");
  assert.equal(d['base-uri'], "'self'");
  assert.equal(d['frame-ancestors'], "'none'");
});

test('csp: no wildcard https:/wss: and no unsafe-inline', () => {
  const csp = buildCsp('https://wire.example.com');
  assert.ok(!/(^|[\s;])(https:|wss:)([\s;]|$)/.test(csp), 'no bare https:/wss: wildcard');
  assert.ok(!csp.includes('*'), 'no * wildcard');
  assert.ok(!csp.includes('unsafe-inline'), 'no unsafe-inline');
});

test('csp: port is preserved', () => {
  const csp = buildCsp('https://wire.example.com:8443');
  assert.ok(csp.includes('https://wire.example.com:8443'));
  assert.ok(csp.includes('wss://wire.example.com:8443'));
});

test('csp: http loopback unpackaged uses http and ws origins', () => {
  const csp = buildCsp('http://127.0.0.1:3000', { isPackaged: false });
  const d = directives(csp);
  assert.ok(d['connect-src'].includes('http://127.0.0.1:3000'));
  assert.ok(d['connect-src'].includes('ws://127.0.0.1:3000'));
  assert.ok(d['img-src'].includes('http://127.0.0.1:3000'));
  assert.ok(d['media-src'].includes('http://127.0.0.1:3000'));
});

test('csp: http loopback localhost and [::1] unpackaged', () => {
  assert.ok(buildCsp('http://localhost:3000', { isPackaged: false }).includes('ws://localhost:3000'));
  assert.ok(buildCsp('http://[::1]:3000', { isPackaged: false }).includes('ws://[::1]:3000'));
});

test('csp: http loopback is rejected when packaged', () => {
  assert.throws(() => buildCsp('http://127.0.0.1:3000', { isPackaged: true }), /http only allowed on loopback/);
});

test('csp: http non-loopback is rejected even unpackaged', () => {
  assert.throws(() => buildCsp('http://example.com', { isPackaged: false }), /http only allowed on loopback/);
});

test('csp: userinfo, path, query, hash and non-http schemes are rejected', () => {
  assert.throws(() => buildCsp('https://user:pass@wire.example.com'), /userinfo/);
  assert.throws(() => buildCsp('https://wire.example.com/app'), /path/);
  assert.throws(() => buildCsp('https://wire.example.com/?a=b'), /query/);
  assert.throws(() => buildCsp('https://wire.example.com/#x'), /hash/);
  assert.throws(() => buildCsp('ftp://wire.example.com'), /unsupported protocol/);
  assert.throws(() => buildCsp(''), /required/);
});