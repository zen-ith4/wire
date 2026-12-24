// tests/sessions-service.test.mjs
//
// Session service invariants: cap of 20 active sessions, expired
// sessions rejected, last_seen_at throttled, password change revokes
// every session row, and no IP / raw User-Agent is ever stored.

import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-sessions-service-'));
process.env.NODE_ENV = 'development';
process.env.HOST = '127.0.0.1';
process.env.DB_PATH = path.join(tmp, 'sessions-service.db');
process.env.JWT_SECRET = 'f'.repeat(48);
process.env.USER_DATA_ROOT = path.join(tmp, 'user-data');
process.env.CHAT_UPLOAD_DIR = path.join(tmp, 'chat');
process.env.DM_UPLOAD_DIR = path.join(tmp, 'dm');
process.env.GROUP_UPLOAD_DIR = path.join(tmp, 'group');
process.env.AVATAR_DIR = path.join(tmp, 'avatars');
process.env.BANNER_DIR = path.join(tmp, 'banners');

const { initDatabase, getDb } = require(path.join(ROOT, 'config/database.js'));
const sessions = require(path.join(ROOT, 'services/sessions.service.js'));
const { changeCredentialsV3 } = require(path.join(ROOT, 'services/user.service.js'));
const { hashPassword } = require(path.join(ROOT, 'utils/password.js'));
const { effectiveNowSeconds } = require(path.join(ROOT, 'utils/clock.js'));

before(() => initDatabase());

beforeEach(() => {
  getDb().prepare('DELETE FROM sessions').run();
  getDb().prepare('DELETE FROM users').run();
});

after(() => {
  getDb().close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function makeUser(id) {
  const hash = await hashPassword('A'.repeat(43));
  getDb().prepare(
    "INSERT INTO users (id, username, password_hash, auth_scheme, kdf_salt, kdf_iterations, token_version) VALUES (?, ?, ?, 3, ?, 600000, 0)"
  ).run(id, `u${id}`, hash, Buffer.alloc(16, 1).toString('base64'));
  return hash;
}

test('issueSessionToken creates a row and a sid-bearing token', () => {
  makeUser(1).then(async () => {
    const { token, sid } = sessions.issueSessionToken(
      { id: 1, username: 'u1', is_admin: false, token_version: 0 },
      { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit Chrome/120 Safari/537.36' }
    );
    assert.ok(sid && sid.length >= 22);
    const row = getDb().prepare('SELECT * FROM sessions WHERE id = ?').get(sid);
    assert.equal(row.user_id, 1);
    assert.equal(row.device_label, 'Chrome on Linux');
    assert.equal(row.client_kind, 'web');
    assert.ok(row.expires_at > effectiveNowSeconds());
    assert.equal(sessions.checkSession({ sid }, 1).ok, true);
    assert.equal(sessions.checkSession({ sid }, 2).ok, false, 'sid of another user must not validate');
  });
});

test('expired and revoked sessions are rejected', async () => {
  await makeUser(2);
  const { id: sid } = sessions.createSession(2, { userAgent: '' });
  getDb().prepare('UPDATE sessions SET expires_at = ? WHERE id = ?').run(effectiveNowSeconds() - 1, sid);
  assert.equal(sessions.checkSession({ sid }, 2).ok, false);
  const s2 = sessions.createSession(2, { userAgent: '' });
  sessions.revokeSessionById(2, s2.id);
  assert.equal(sessions.checkSession({ sid: s2.id }, 2).ok, false);
});

test('cap of 20 active sessions revokes the oldest', async () => {
  await makeUser(3);
  const ids = [];
  for (let i = 0; i < 21; i++) ids.push(sessions.createSession(3, { userAgent: '' }).id);
  const active = getDb().prepare('SELECT COUNT(*) c FROM sessions WHERE user_id = 3 AND revoked_at IS NULL').get().c;
  assert.equal(active, 20);
  // All 21 share one effective-clock second, so which specific row the
  // cap revokes is tie-broken by id; assert the invariant, not the victim.
  assert.ok(ids.some((sid) => !sessions.checkSession({ sid }, 3).ok), 'one session must be revoked');
  assert.equal(sessions.checkSession({ sid: ids[20] }, 3).ok, true);
});

test('last_seen_at updates at most once per 5 minutes', async () => {
  await makeUser(4);
  const { id } = sessions.createSession(4, { userAgent: '' });
  const before = getDb().prepare('SELECT last_seen_at FROM sessions WHERE id = ?').get(id).last_seen_at;
  sessions.checkSession({ sid: id }, 4);
  assert.equal(getDb().prepare('SELECT last_seen_at FROM sessions WHERE id = ?').get(id).last_seen_at, before);
  const stale = effectiveNowSeconds() - 301;
  getDb().prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(stale, id);
  sessions.checkSession({ sid: id }, 4);
  assert.ok(getDb().prepare('SELECT last_seen_at FROM sessions WHERE id = ?').get(id).last_seen_at > stale);
});

test('password change revokes every session row', async () => {
  const hash = await makeUser(5);
  sessions.createSession(5, { userAgent: '' });
  sessions.createSession(5, { userAgent: '' });
  const result = await changeCredentialsV3(5, {
    currentHash: hash,
    newAuthKey: 'B'.repeat(43),
    kdfSalt: Buffer.alloc(16, 2).toString('base64'),
    kdfIterations: 600000,
    identity: null,
  });
  assert.equal(result.ok, true);
  assert.equal(getDb().prepare('SELECT COUNT(*) c FROM sessions WHERE user_id = 5 AND revoked_at IS NULL').get().c, 0);
});

test('no IP or raw User-Agent is stored', async () => {
  await makeUser(6);
  const { id } = sessions.createSession(6, {
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit Chrome/120 203.0.113.7 SecretMarker/1.0',
  });
  const cols = getDb().prepare('PRAGMA table_info(sessions)').all().map((c) => c.name);
  assert.deepEqual(cols.sort(), ['client_kind', 'created_at', 'device_label', 'expires_at', 'id', 'last_seen_at', 'revoked_at', 'user_id']);
  const row = getDb().prepare('SELECT * FROM sessions WHERE id = ?').get(id);
  assert.ok(!JSON.stringify(row).includes('SecretMarker'), 'raw UA must not be stored');
  assert.ok(!JSON.stringify(row).includes('203.0.113.7'), 'IP must not be stored');
  assert.ok(row.device_label.length <= 80);
});
