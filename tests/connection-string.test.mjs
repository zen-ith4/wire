// tests/connection-string.test.mjs
//
// Roadmap 10.3: the server-side connection-string format. Every valid/invalid
// case is shared with the Electron client copy through
// tests/fixtures/connection-string-vectors.json (see also
// tests/connection-string-crosscheck.test.mjs).
//
// The format is:
//   https://<host>[:<port>]/#pin=<percent-encoded sha256/base64>[&invite=<code>]
//
// Security surface pinned here: fragment-only parameters, canonical
// percent-encoding of the pin, exact pin/invite shapes, https required with a
// pin, no userinfo/path/query, unknown/duplicate keys rejected, bounded length,
// and no invite value in error messages.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import cs from '../utils/connectionString.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const vectors = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'tests/fixtures/connection-string-vectors.json'), 'utf8')
);
const PIN_A = vectors.pins.a;
const PIN_B = vectors.pins.b;
const INVITE_A = vectors.invites.a;

test('connection-string vectors: every valid case parses and rebuilds canonically', () => {
  assert.ok(vectors.valid.length >= 8);
  for (const c of vectors.valid) {
    const parsed = cs.parseConnectionString(c.input);
    assert.equal(parsed.origin, c.origin, `${c.name}: origin`);
    assert.equal(parsed.pin, c.pin, `${c.name}: pin`);
    assert.equal(parsed.invite, c.invite, `${c.name}: invite`);
    assert.equal(parsed.connectionString, c.canonical, `${c.name}: canonical string`);
    assert.equal(
      cs.buildConnectionString({ origin: parsed.origin, pin: parsed.pin, invite: parsed.invite }),
      c.canonical,
      `${c.name}: builder agrees`
    );
  }
});

test('connection-string vectors: every invalid case is rejected with its precise code', () => {
  assert.ok(vectors.invalid.length >= 20);
  for (const c of vectors.invalid) {
    assert.throws(
      () => cs.parseConnectionString(c.input),
      (err) => {
        assert.equal(err.code, c.code, `${c.name}: ${err.message}`);
        assert.ok(err.message.length > 0, `${c.name}: has a message`);
        return true;
      },
      c.name
    );
  }
});

test('connection-string: builder never emits a non-canonical or non-https pinned string', () => {
  assert.throws(() => cs.buildConnectionString({ origin: 'http://127.0.0.1:3000', pin: PIN_A }), /https/i);
  assert.throws(() => cs.buildConnectionString({ origin: 'https://wire.example.com' }), /no pin or invite/i);
  assert.throws(() => cs.buildConnectionString({ origin: 'https://wire.example.com', pin: 'sha256/nope' }), /pin/i);
  assert.throws(() => cs.buildConnectionString({ origin: 'https://wire.example.com', invite: 'short' }), /invite/i);

  const built = cs.buildConnectionString({ origin: 'https://wire.example.com:8443', pin: PIN_A, invite: INVITE_A });
  assert.equal(
    built,
    'https://wire.example.com:8443/#pin=sha256%2Fn4bQgYhMfWWaL%2BqgxVrQFaO%2FTxsrC4Is0V1sFbDwCgg%3D&invite=' + INVITE_A
  );
  assert.ok(built.includes('%2F') && built.includes('%2B') && built.includes('%3D'), 'pin is percent-encoded');
  assert.ok(!built.slice(0, built.indexOf('#')).includes('invite'), 'invite is only in the fragment');
});

test('connection-string: no invite value ever appears in an error message', () => {
  const secret = INVITE_A;
  const badInputs = [
    `https://wire.example.com/#invite=${secret}&invite=${secret}`,
    `https://wire.example.com/#invite=${secret}&foo=bar`,
    `https://wire.example.com/#invite=${secret}&pin=sha256%2Fbad`,
    `https://wire.example.com/chat/#invite=${secret}`,
  ];
  for (const input of badInputs) {
    try {
      cs.parseConnectionString(input);
      assert.fail('must throw');
    } catch (err) {
      assert.equal(err.message.includes(secret), false, `error leaked the invite: ${err.message}`);
    }
  }
});

test('connection-string: parseServerInput accepts a plain address or a connection string', () => {
  const plain = cs.parseServerInput('192.168.1.100:3000');
  assert.equal(plain.origin, 'https://192.168.1.100:3000');
  assert.equal(plain.pin, null);
  assert.equal(plain.invite, null);
  assert.equal(plain.connectionString, null);

  const withSlash = cs.parseServerInput('https://wire.example.com/');
  assert.equal(withSlash.origin, 'https://wire.example.com');

  const full = cs.parseServerInput(`https://wire.example.com/#pin=${encodeURIComponent(PIN_A)}`);
  assert.equal(full.origin, 'https://wire.example.com');
  assert.equal(full.pin, PIN_A);
  assert.equal(full.connectionString, `https://wire.example.com/#pin=${encodeURIComponent(PIN_A)}`);

  assert.throws(() => cs.parseServerInput('https://wire.example.com/#invite=short'), /invite/i);
  assert.throws(() => cs.parseServerInput(''), /address/i);
  assert.throws(() => cs.parseServerInput('ftp://wire.example.com/#invite=' + INVITE_A), /https/i);
});

test('readable SPKI fingerprint: 8 uppercase hex groups over two lines, and it round-trips', () => {
  for (const pin of [PIN_A, PIN_B]) {
    const readable = cs.formatReadableSpkiPin(pin);
    assert.match(readable.hex, /^[0-9A-F]{64}$/);
    assert.equal(readable.lines.length, 2);
    for (const line of readable.lines) {
      assert.match(line, /^[0-9A-F]{8} [0-9A-F]{8} [0-9A-F]{8} [0-9A-F]{8}$/);
    }
    assert.equal(readable.grouped, readable.lines.join('\n'));
    assert.equal(cs.spkiPinFromReadableHex(readable.hex), pin);
    assert.equal(cs.spkiPinFromReadableHex(readable.grouped), pin, 'spacing/line breaks are ignored');
    assert.equal(cs.spkiPinFromReadableHex(readable.hex.toLowerCase()), pin, 'case is ignored');
  }
  // The readable form is a rendering of the same bytes, not a second secret.
  assert.equal(
    cs.formatReadableSpkiPin(PIN_B).hex,
    Buffer.from(PIN_B.slice('sha256/'.length), 'base64').toString('hex').toUpperCase()
  );
});
