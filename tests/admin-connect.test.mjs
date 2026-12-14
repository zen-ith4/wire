// tests/admin-connect.test.mjs
//
// Roadmap 10.3: the admin-only "Connect" card API (GET /api/admin/connect)
// and the pin-bearing invite link created by POST /api/admin/invites.
//
// Real server, real HTTP, temp dirs. Two TLS modes are covered:
//   * self-signed -> the response carries the SPKI pin, the readable
//     fingerprint, the certificate SHA-256 and a locally generated QR; an
//     invite link created in that mode carries the same pin;
//   * domain/public-CA (no tls/cert.pem) -> no pin is advertised and the
//     invite link is the old fragment-only link.
//
// Also pinned: the endpoint is admin-only, and the response never contains an
// invite code or any private key material.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import {
  startRealServer,
  registerUser,
  restLogin,
} from './_acceptance-harness.mjs';
import { Database } from './credentials/_fixture.mjs';

const require = createRequire(import.meta.url);
const tls = require('../utils/tlsSetup.js');
const connectionString = require('../utils/connectionString.js');

const tempDirs = [];
const servers = [];

function tmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(async () => {
  for (const server of servers) await server.stop();
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

async function startServerWithTls({ selfSigned }) {
  let tlsDir;
  let made = null;
  if (selfSigned) {
    tlsDir = path.join(tmpDir('wire-connect-tls-'), 'tls');
    made = await tls.generateSelfSignedCert('127.0.0.1', { tlsDir });
  } else {
    tlsDir = path.join(tmpDir('wire-connect-notls-'), 'missing-tls');
  }
  const server = await startRealServer({
    extraEnv: {
      WIRE_TLS_DIR: tlsDir,
      PUBLIC_BASE_URL: 'https://wire.example.com',
    },
  });
  servers.push(server);
  return { server, made };
}

/** Register two users, promote the first to admin, return REST sessions. */
async function makeUsers(server) {
  await registerUser(server.origin, 'connect_admin');
  await registerUser(server.origin, 'connect_plain');

  const db = new Database(path.join(server.dirs.db, 'wire.db'));
  try {
    db.prepare('UPDATE users SET is_admin = 1 WHERE username = ?').run('connect_admin');
  } finally {
    db.close();
  }

  const admin = await restLogin(server.origin, 'connect_admin');
  const plain = await restLogin(server.origin, 'connect_plain');
  return { admin, plain };
}

test('admin connect card: self-signed server advertises pin + readable fingerprint + cert SHA-256 + local QR', async () => {
  const { server, made } = await startServerWithTls({ selfSigned: true });
  const { admin } = await makeUsers(server);

  const res = await admin.api('/api/admin/connect');
  assert.equal(res.status, 200, JSON.stringify(res.body));

  assert.equal(res.body.self_signed, true);
  assert.equal(res.body.mode, 'self-signed');
  assert.equal(res.body.origin, 'https://wire.example.com');
  assert.equal(res.body.pin, made.spki.base64);
  assert.deepEqual(res.body.pin_readable, connectionString.formatReadableSpkiPin(made.spki.base64).lines);
  assert.equal(res.body.cert_sha256, made.fingerprint);
  assert.equal(
    res.body.connection_string,
    connectionString.buildConnectionString({ origin: 'https://wire.example.com', pin: made.spki.base64 })
  );
  assert.ok(res.body.connection_string.startsWith('https://wire.example.com/#pin='));
  assert.ok(res.body.qr_data_url.startsWith('data:image/svg+xml;base64,'), 'QR is generated locally as a data URL');

  // Never an invite code; never private key material.
  const serialized = JSON.stringify(res.body);
  assert.equal(/invite/.test(serialized), false, 'connect card must not contain an invite code');
  assert.equal(/BEGIN (RSA )?PRIVATE KEY/.test(serialized), false);
  assert.equal(/private/i.test(serialized), false);
  assert.match(res.body.source_of_truth, /server/i);
});

test('admin connect card: domain (public-CA) server advertises no pin', async () => {
  const { server } = await startServerWithTls({ selfSigned: false });
  const { admin } = await makeUsers(server);

  const res = await admin.api('/api/admin/connect');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.self_signed, false);
  assert.equal(res.body.pin, null);
  assert.equal(res.body.pin_readable, null);
  assert.equal(res.body.connection_string, 'https://wire.example.com');
  assert.ok(res.body.qr_data_url.startsWith('data:image/svg+xml;base64,'));
});

test('admin connect card: non-admin is refused and gets no connection data', async () => {
  const { server, made } = await startServerWithTls({ selfSigned: true });
  const { plain } = await makeUsers(server);

  const res = await plain.api('/api/admin/connect');
  assert.equal(res.status, 403, JSON.stringify(res.body));
  const serialized = JSON.stringify(res.body);
  assert.equal(serialized.includes(made.spki.base64), false, 'refused response leaks the pin');
  assert.equal(serialized.includes('connection_string'), false);
});

test('invite create: self-signed server puts the pin in the link and QR', async () => {
  const { server, made } = await startServerWithTls({ selfSigned: true });
  const { admin } = await makeUsers(server);

  const res = await admin.api('/api/admin/invites', {
    method: 'POST',
    body: JSON.stringify({ label: 'pinned', max_uses: 1, link_base: 'https://wire.example.com' }),
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.match(res.body.code, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(res.body.self_signed, true);
  assert.equal(res.body.pin, made.spki.base64);
  assert.deepEqual(res.body.pin_readable, connectionString.formatReadableSpkiPin(made.spki.base64).lines);

  const parsed = connectionString.parseConnectionString(res.body.invite_link);
  assert.equal(parsed.origin, 'https://wire.example.com');
  assert.equal(parsed.pin, made.spki.base64);
  assert.equal(parsed.invite, res.body.code);
  assert.ok(res.body.qr_data_url.startsWith('data:image/svg+xml;base64,'));
});

test('invite create: domain server keeps the fragment-only link and adds no pin', async () => {
  const { server } = await startServerWithTls({ selfSigned: false });
  const { admin } = await makeUsers(server);

  const res = await admin.api('/api/admin/invites', {
    method: 'POST',
    body: JSON.stringify({ label: 'domain', max_uses: 1, link_base: 'https://wire.example.com' }),
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.self_signed, false);
  assert.equal(res.body.pin, null);
  assert.equal(res.body.invite_link, `https://wire.example.com/#invite=${res.body.code}`);
  assert.equal(res.body.invite_link.includes('pin='), false);
});
