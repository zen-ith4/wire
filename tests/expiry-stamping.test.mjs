// tests/expiry-stamping.test.mjs
//
// Roadmap R6.3 (step 3): every message insert stamps expires_at from
// the conversation's disappearing-message timer (services/
// conversationTimers.service.js expiresAtForNewMessage), and the
// SELECTs surface the column so clients can hide rows at expiry. Real
// better-sqlite3 over a temp file, real effective clock — no mocks.

import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-stamping-'));
process.env.NODE_ENV = 'development';
process.env.HOST = '127.0.0.1';
process.env.DB_PATH = path.join(tmp, 'stamping.db');
process.env.JWT_SECRET = 'e'.repeat(48);
process.env.USER_DATA_ROOT = path.join(tmp, 'user-data');
process.env.CHAT_UPLOAD_DIR = path.join(tmp, 'chat');
process.env.DM_UPLOAD_DIR = path.join(tmp, 'dm');
process.env.GROUP_UPLOAD_DIR = path.join(tmp, 'group');
process.env.AVATAR_DIR = path.join(tmp, 'avatars');
process.env.BANNER_DIR = path.join(tmp, 'banners');

const { initDatabase, getDb } = require(path.join(ROOT, 'config/database.js'));
const clock = require(path.join(ROOT, 'utils/clock.js'));
const timers = require(path.join(ROOT, 'services/conversationTimers.service.js'));
const dm = require(path.join(ROOT, 'services/dm.service.js'));
const groupMessages = require(path.join(ROOT, 'services/groupMessages.service.js'));

const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const HOUR = 3_600_000;
let now = T0;

initDatabase();

function resetTime() {
    now = T0;
    clock._resetClockForTests();
    clock._setTimeSourceForTests({ nowMs: () => now, monoMs: () => 0 });
}

function user(id) {
    getDb().prepare('INSERT OR IGNORE INTO users (id, username, password_hash) VALUES (?, ?, ?)').run(id, `u${id}`, 'x');
    return id;
}

function group(id) {
    getDb().prepare('INSERT OR IGNORE INTO groups (id, name) VALUES (?, ?)').run(id, `g${id}`);
    return id;
}

function membership(groupId, userId, role = 'member') {
    getDb()
        .prepare(
            `INSERT INTO group_members (group_id, user_id, role) VALUES (?, ?, ?)
             ON CONFLICT (group_id, user_id) DO UPDATE SET role = excluded.role`
        )
        .run(groupId, userId, role);
}

function rowOf(table, id) {
    return getDb().prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
}

before(() => {
    resetTime();
});

beforeEach(() => {
    // Fresh conversation state per case; messages cascade from users,
    // timer rows are cleared explicitly (updated_by has no FK by design).
    getDb().prepare('DELETE FROM users').run();
    getDb().prepare('DELETE FROM conversation_timers').run();
    resetTime();
});

after(() => {
    getDb().close();
    fs.rmSync(tmp, { recursive: true, force: true });
});

test('a DM without a timer inserts with expires_at NULL', () => {
    resetTime();
    user(1); user(2);
    const info = dm.insertDmMessage(1, 2, 'hello', '2026-06-01T12:00:00.000Z');
    assert.equal(rowOf('direct_messages', info.lastInsertRowid).expires_at, null, 'no timer, no expiry');
});

test('a DM in a timed conversation stamps expires_at = send time + ttl', () => {
    resetTime();
    user(1); user(2);
    timers.setTimer('dm', 2, HOUR, 1);

    now = T0 + 5_000; // the message is sent 5s "after" the timer was set
    const info = dm.insertDmMessage(1, 2, 'hello', '2026-06-01T12:00:05.000Z');
    const row = rowOf('direct_messages', info.lastInsertRowid);
    assert.equal(row.expires_at, T0 + 5_000 + HOUR, 'expiry is the effective send time plus the ttl');

    // The recipient side sees the same setting (symmetric storage).
    now = T0 + 10_000;
    const reply = dm.insertDmMessage(2, 1, 'hi back', '2026-06-01T12:00:10.000Z');
    assert.equal(rowOf('direct_messages', reply.lastInsertRowid).expires_at, T0 + 10_000 + HOUR);
});

test('turning the timer off stops stamping new messages', () => {
    resetTime();
    user(1); user(2);
    timers.setTimer('dm', 2, HOUR, 1);
    const timed = dm.insertDmMessage(1, 2, 'a', 't');
    assert.ok(rowOf('direct_messages', timed.lastInsertRowid).expires_at);

    timers.setTimer('dm', 2, timers.OFF, 1);
    const untimed = dm.insertDmMessage(1, 2, 'b', 't');
    assert.equal(rowOf('direct_messages', untimed.lastInsertRowid).expires_at, null);
});

test('attachment DM inserts stamp too (plain and encrypted variants)', () => {
    resetTime();
    user(1); user(2);
    timers.setTimer('dm', 2, HOUR, 1);

    const plain = dm.insertDmMessageWithAttachment(1, 2, 'cap', 't', 'photo.jpg', 'photo.jpg', 100, 'image/jpeg', null, false, 10, 20);
    assert.equal(rowOf('direct_messages', plain.lastInsertRowid).expires_at, T0 + HOUR);

    const enc = dm.insertDmMessageWithEncryptedAttachment(1, 2, 'cap', 't', 'enc.bin', 200, null, '{"k":"v"}', 'bm9uY2V=');
    assert.equal(rowOf('direct_messages', enc.lastInsertRowid).expires_at, T0 + HOUR);
});

test('group inserts stamp from the group timer, NULL otherwise', () => {
    resetTime();
    user(1); user(2);
    group(10);
    membership(10, 1, 'owner');
    membership(10, 2, 'member');

    const untimed = groupMessages.insertGroupMessage(10, 1, 'envelope', 't');
    assert.equal(rowOf('group_messages', untimed.lastInsertRowid).expires_at, null);

    timers.setTimer('group', 10, HOUR, 1);
    const timed = groupMessages.insertGroupMessage(10, 1, 'envelope', 't');
    assert.equal(rowOf('group_messages', timed.lastInsertRowid).expires_at, T0 + HOUR);

    const timedAtt = groupMessages.insertGroupMessageWithAttachment(10, 2, 'cap', 't', 'f.bin', 'f.bin', 10, 'application/octet-stream', null, false, null, null, 'aXZ=');
    assert.equal(rowOf('group_messages', timedAtt.lastInsertRowid).expires_at, T0 + HOUR);
});

test('the SELECTs surface expires_at so clients can hide at expiry', () => {
    resetTime();
    user(1); user(2);
    group(10);
    membership(10, 1, 'owner');
    timers.setTimer('dm', 2, HOUR, 1);
    timers.setTimer('group', 10, HOUR, 1);

    const dmInfo = dm.insertDmMessage(1, 2, 'hello', 't');
    const dmRow = dm.findDmMessageWithUser(dmInfo.lastInsertRowid);
    assert.equal(dmRow.expires_at, T0 + HOUR, 'DM_SELECT carries expires_at');

    const gInfo = groupMessages.insertGroupMessage(10, 1, 'hi', 't');
    const gRow = groupMessages.findGroupMessageWithUser(gInfo.lastInsertRowid);
    assert.equal(gRow.expires_at, T0 + HOUR, 'GROUP_MESSAGE_SELECT carries expires_at');
});

test('editing a message never re-stamps its expiry', () => {
    resetTime();
    user(1); user(2);
    timers.setTimer('dm', 2, HOUR, 1);

    const info = dm.insertDmMessage(1, 2, 'original', 't');
    const id = info.lastInsertRowid;
    const stamped = rowOf('direct_messages', id).expires_at;
    assert.ok(stamped);

    now = T0 + 3_600_000; // an hour later — the original is exactly at expiry
    dm.updateDmMessageContent(id, 'edited', clock.effectiveIso());

    assert.equal(rowOf('direct_messages', id).expires_at, stamped, 'expiry stays anchored to the original send');
});