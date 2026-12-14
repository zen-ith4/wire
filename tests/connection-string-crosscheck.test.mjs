// tests/connection-string-crosscheck.test.mjs
//
// Roadmap 10.3 requires the parser/builder to exist twice: the Electron client
// cannot import ../utils at runtime, so utils/connectionString.js and
// electron-client/connection-string.js are independent copies. This test is
// the guard that keeps them byte-for-byte compatible: every shared vector and
// every builder combination must produce exactly the same result, and the
// readable-fingerprint rendering must be identical.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import server from '../utils/connectionString.js';
import client from '../electron-client/connection-string.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const vectors = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'tests/fixtures/connection-string-vectors.json'), 'utf8')
);

test('server and client parser agree on every valid vector', () => {
  for (const c of vectors.valid) {
    assert.deepEqual(
      client.parseConnectionString(c.input),
      server.parseConnectionString(c.input),
      c.name
    );
    assert.equal(
      client.buildConnectionString({
        origin: c.origin,
        pin: c.pin,
        invite: c.invite,
      }),
      server.buildConnectionString({
        origin: c.origin,
        pin: c.pin,
        invite: c.invite,
      }),
      `${c.name}: builder agrees`
    );
  }
});

test('server and client parser agree on every invalid vector (same code, same message)', () => {
  for (const c of vectors.invalid) {
    let serverErr = null;
    let clientErr = null;
    try { server.parseConnectionString(c.input); } catch (e) { serverErr = e; }
    try { client.parseConnectionString(c.input); } catch (e) { clientErr = e; }
    assert.ok(serverErr, `server must reject ${c.name}`);
    assert.ok(clientErr, `client must reject ${c.name}`);
    assert.equal(clientErr.code, serverErr.code, `${c.name}: code`);
    assert.equal(clientErr.message, serverErr.message, `${c.name}: message`);
    assert.equal(serverErr.code, c.code, `${c.name}: expected code`);
  }
});

test('server and client agree on plain-address parsing and builders for every pin/invite combination', () => {
  for (const address of ['192.168.1.100:3000', 'https://wire.example.com/', 'http://localhost:5173']) {
    assert.deepEqual(client.parseServerInput(address), server.parseServerInput(address), address);
  }
  for (const pin of [null, vectors.pins.a, vectors.pins.b]) {
    for (const invite of [null, vectors.invites.a, null]) {
      if (!pin && !invite) continue;
      const opts = { origin: 'https://wire.example.com:8443', pin, invite };
      assert.equal(client.buildConnectionString(opts), server.buildConnectionString(opts));
      const built = server.buildConnectionString(opts);
      assert.deepEqual(client.parseServerInput(built), server.parseServerInput(built));
    }
  }
});

test('server and client readable-fingerprint rendering agree exactly', () => {
  for (const pin of [vectors.pins.a, vectors.pins.b]) {
    assert.deepEqual(client.formatReadableSpkiPin(pin), server.formatReadableSpkiPin(pin));
    assert.equal(
      client.spkiPinFromReadableHex(server.formatReadableSpkiPin(pin).grouped),
      pin
    );
    assert.equal(
      server.spkiPinFromReadableHex(client.formatReadableSpkiPin(pin).grouped),
      pin
    );
  }
});
