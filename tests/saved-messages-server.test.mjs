// tests/saved-messages-server.test.mjs
//
// Roadmap R6.7 (docs/SAVED_MESSAGES_DESIGN.md): Saved messages are an
// encrypted self-conversation — sender_id === recipient_id === own id —
// gated on the server-wide saved_messages_enabled flag. This test drives
// the REAL handlers and services against a real temporary database and a
// real Socket.IO server:
//
//   - the flag OFF restores the permanent self-send refusal (same wording)
//   - the flag ON accepts a self-send, envelope rules unchanged (v1/v2
//     refused, non-v3 refused, valid v3 stored)
//   - the self-conversation shows up in the conversations summary
//   - saved messages count as unread until the conversation is opened
//     (markRead clears them)
//   - conversation timers still refuse self-conversations (saved messages
//     persist — the refusal is the product behaviour, not a gap)
//   - the FCM push is suppressed for self-conversations (a notification
//     about your own message is noise; other devices sync on load)
//
// The push spy works by swapping services/push.service's exported
// sendDmPush BEFORE requiring services/socket.service — socket.service
// destructures it at load time, so the swap is picked up.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-saved-'));
Object.assign(process.env, {
  NODE_ENV: 'development',
  HOST: '127.0.0.1',
  DB_PATH: path.join(tmp, 'test.db'),
  USER_DATA_ROOT: path.join(tmp, 'user-data'),
  CHAT_UPLOAD_DIR: path.join(tmp, 'chat'),
  DM_UPLOAD_DIR: path.join(tmp, 'dm'),
  AVATAR_DIR: path.join(tmp, 'avatars'),
  BANNER_DIR: path.join(tmp, 'banners'),
  GROUP_UPLOAD_DIR: path.join(tmp, 'group'),
});
delete process.env.JWT_SECRET;

// Push spy: swap before socket.service destructures it.
const pushService = require(path.join(ROOT, 'services', 'push.service.js'));
const pushCalls = [];
pushService.sendDmPush = (message) => {
  pushCalls.push(message);
  return Promise.resolve();
};

const { initDatabase, getDb } = require(path.join(ROOT, 'config', 'database.js'));
const { setupSocketIO } = require(path.join(ROOT, 'config', 'socket.js'));
const { sendMessage } = require(path.join(ROOT, 'controllers', 'dm.controller.js'));
const { emitNewDirectMessage } = require(path.join(ROOT, 'services', 'socket.service.js'));
const { getConversationsSummary } = require(path.join(ROOT, 'services', 'dm.service.js'));
const conversationTimers = require(path.join(ROOT, 'services', 'conversationTimers.service.js'));
const serverSettings = require(path.join(ROOT, 'services', 'serverSettings.service.js'));

const HASH = 'x'.repeat(60);
const KDF_SALT = Buffer.alloc(16, 1).toString('base64');

let httpServer;
let io;
let aliceId;

const validV3Envelope = () => JSON.stringify({
  encryption: {
    version: 3,
    algorithm: 'AES-GCM',
    iv: Buffer.alloc(12).toString('base64'),
    ciphertext: Buffer.from('aabbcc', 'hex').toString('base64'),
    senderFp: Buffer.alloc(32).toString('base64'),
    keyMaterial: { scheme: 'ecdh-v2' },
  },
});

before(async () => {
  initDatabase();
  aliceId = Number(getDb().prepare(`
    INSERT INTO users (username, email, password_hash, auth_scheme, kdf_salt, kdf_iterations, is_admin, is_active, email_verified)
    VALUES ('sm_alice', 'sm_alice@example.test', ?, 2, ?, 600000, 0, 1, 1)
  `).run(HASH, KDF_SALT).lastInsertRowid);

  httpServer = http.createServer();
  io = setupSocketIO(httpServer);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
});

after(async () => {
  io.close();
  await new Promise((resolve) => httpServer.close(resolve));
  getDb().close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function sendToSelf(content) {
  let status = 200;
  let body;
  const res = {
    status(code) { status = code; return this; },
    json(payload) { body = payload; return this; },
  };
  sendMessage({ body: { recipient_id: aliceId, content }, user: { id: aliceId } }, res);
  return { status, body };
}

function selfRowCount() {
  return getDb().prepare(
    'SELECT COUNT(*) AS n FROM direct_messages WHERE sender_id = ? AND recipient_id = ?'
  ).get(aliceId, aliceId).n;
}

function setFlag(on) {
  serverSettings.setSavedMessagesEnabled(on);
}

// =====================================================================
// The flag gates the capability
// =====================================================================

test('with the flag OFF, messaging yourself is refused with the historical wording', () => {
  setFlag(false);

  const result = sendToSelf(validV3Envelope());

  assert.equal(result.status, 400);
  assert.equal(result.body.error, "You can't message yourself");
  assert.equal(selfRowCount(), 0, 'no row is written');
});

test('with the flag ON (the default), a self-send is accepted', async () => {
  setFlag(true);
  assert.equal(serverSettings.getSavedMessagesEnabled(), true);

  const before = selfRowCount();
  const result = sendToSelf(validV3Envelope());

  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(selfRowCount(), before + 1, 'the saved row landed');
  assert.equal(result.body.sender_id, aliceId);
  assert.equal(result.body.recipient_id, aliceId);
});

test('the flag defaults to ON on a fresh database', () => {
  // No row has been touched since the fresh insertDatabase() above except
  // the send tests; the default is whatever a brand-new server ships with.
  assert.equal(serverSettings.DEFAULT_SAVED_MESSAGES_ENABLED, true);
});

// =====================================================================
// Envelope rules are unchanged for self-sends
// =====================================================================

test('a v1 envelope to yourself is still refused', () => {
  const result = sendToSelf(JSON.stringify({
    encryption: { version: 1, algorithm: 'AES-GCM', iv: 'AAA', ciphertext: 'AAA', senderFp: 'AAA' },
  }));

  assert.equal(result.status, 400);
  assert.equal(result.body.code, 'DM_V1_REJECTED');
});

test('a v2 envelope to yourself is still refused', () => {
  const result = sendToSelf(JSON.stringify({
    encryption: { version: 2, algorithm: 'AES-GCM', iv: 'AAA', ciphertext: 'AAA', senderFp: 'AAA' },
  }));

  assert.equal(result.status, 400);
  assert.equal(result.body.code, 'DM_V2_REJECTED');
});

test('plaintext to yourself is still refused (v3 envelope shape required)', () => {
  const result = sendToSelf('just words');

  assert.equal(result.status, 400);
  assert.equal(result.body.code, 'DM_NOT_ENCRYPTED');
});

// =====================================================================
// Conversation list + unread accounting
// =====================================================================

test('the self-conversation shows up in the conversations summary', () => {
  setFlag(true);
  sendToSelf(validV3Envelope());

  const conversations = getConversationsSummary(aliceId);
  const selfRow = conversations.find((c) => Number(c.peer_id) === aliceId);

  assert.ok(selfRow, 'a saved message produces a list row');
  assert.equal(selfRow.username, 'sm_alice', 'the peer resolves to yourself');
  assert.ok(selfRow.unreadCount >= 1, 'saved messages count as unread');
});

test('opening the conversation marks the saved messages read', () => {
  const { markRead } = require(path.join(ROOT, 'services', 'dm.service.js'));
  markRead(aliceId, aliceId);

  const conversations = getConversationsSummary(aliceId);
  const selfRow = conversations.find((c) => Number(c.peer_id) === aliceId);

  assert.ok(selfRow, 'the row still exists after opening');
  assert.equal(selfRow.unreadCount, 0, 'opened means read');
});

// =====================================================================
// Timers: saved messages persist on purpose
// =====================================================================

test('conversation timers still refuse self-conversations', () => {
  const permission = conversationTimers.canManageTimer(aliceId, 'dm', aliceId);

  assert.equal(permission.ok, false, 'a self-conversation cannot carry a timer');
  assert.equal(permission.reason, 'cannot_time_self');
});

// =====================================================================
// Push suppression
// =====================================================================

test('a self-conversation emits no FCM push', async () => {
  pushCalls.length = 0;

  emitNewDirectMessage({
    id: 1,
    sender_id: aliceId,
    recipient_id: aliceId,
    content: validV3Envelope(),
    timestamp: new Date().toISOString(),
  });

  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(pushCalls.length, 0, 'no push for a message sent to yourself');
});

test('an ordinary DM still emits an FCM push (the guard is self-only)', async () => {
  const peerId = Number(getDb().prepare(`
    INSERT INTO users (username, email, password_hash, auth_scheme, kdf_salt, kdf_iterations, is_admin, is_active, email_verified)
    VALUES ('sm_bob', 'sm_bob@example.test', ?, 2, ?, 600000, 0, 1, 1)
  `).run(HASH, KDF_SALT).lastInsertRowid);

  pushCalls.length = 0;

  emitNewDirectMessage({
    id: 2,
    sender_id: aliceId,
    recipient_id: peerId,
    content: validV3Envelope(),
    timestamp: new Date().toISOString(),
  });

  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(pushCalls.length, 1, 'ordinary DM pushes still fire');
  assert.equal(Number(pushCalls[0].recipient_id), peerId);
});