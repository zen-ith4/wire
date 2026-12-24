// tests/conversation-timers-http.test.mjs
//
// Controller-level tests for the R6.3 disappearing-message timer
// surface: controllers/settings.controller.js's getDisappearing /
// updateDisappearing behind routes/settings.routes.js. Real
// better-sqlite3 over a temp file, real schema, fake Socket.IO via
// sockets.setIo — the same shape as tests/blocks.test.mjs, no HTTP
// stack in the loop.

import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---- isolate every on-disk location before any app module loads ----------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-timers-http-'));
process.env.NODE_ENV = 'development';
process.env.HOST = '127.0.0.1';
process.env.DB_PATH = path.join(tmp, 'timers-http.db');
process.env.JWT_SECRET = 'e'.repeat(48);
process.env.USER_DATA_ROOT = path.join(tmp, 'user-data');
process.env.CHAT_UPLOAD_DIR = path.join(tmp, 'chat');
process.env.DM_UPLOAD_DIR = path.join(tmp, 'dm');
process.env.GROUP_UPLOAD_DIR = path.join(tmp, 'group');
process.env.AVATAR_DIR = path.join(tmp, 'avatars');
process.env.BANNER_DIR = path.join(tmp, 'banners');

const { initDatabase, getDb } = require(path.join(ROOT, 'config/database.js'));
const sockets = require(path.join(ROOT, 'services/socket.service.js'));
const { getDisappearing, updateDisappearing } = require(path.join(ROOT, 'controllers/settings.controller.js'));

let fakeIo = null;
let emitted = [];

function resetIo() {
    emitted = [];
    fakeIo = {
        to: (room) => ({
            emit: (event, payload) => emitted.push({ room, event, payload }),
        }),
    };
    sockets.setIo(fakeIo);
}

// Idempotent helpers — tests share one database across cases.
function user(id) {
    getDb()
        .prepare('INSERT OR IGNORE INTO users (id, username, password_hash) VALUES (?, ?, ?)')
        .run(id, `u${id}`, 'x');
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

function asUser(id, body) {
    let status = 200;
    let payload = null;
    const res = {
        status(code) { status = code; return this; },
        json(value) { payload = value; return this; },
    };
    return { res, run: (fn) => fn({ body, user: { id, username: `u${id}` } }, res).then(() => ({ status, payload })) };
}

before(() => {
    initDatabase();
});

beforeEach(() => {
    // Fresh state per case: users cascade their group_members, DM rows
    // and timer rows alike (conversation_timers.updated_by has no FK
    // by design, so its rows are cleared explicitly).
    getDb().prepare('DELETE FROM users').run();
    getDb().prepare('DELETE FROM conversation_timers').run();
    resetIo();
});

after(() => {
    getDb().close();
    fs.rmSync(tmp, { recursive: true, force: true });
});

const HOUR = 3_600_000;

test('PUT a DM timer: 200, stored, event to both participants', async () => {
    user(1); user(2);

    const { res, run } = asUser(1, { kind: 'dm', conversationId: 2, ttlMs: HOUR });
    const { status, payload } = await run(updateDisappearing);

    assert.equal(status, 200);
    assert.equal(payload.timer.ttlMs, HOUR);
    assert.equal(payload.timer.updatedBy, 1);

    // Both participants' rooms receive the event (requester included —
    // their other devices).
    const timerEvents = emitted.filter((e) => e.event === 'conversation-timer-updated');
    assert.deepEqual(
        timerEvents.map((e) => e.room).sort(),
        ['user:1', 'user:2'],
        'exactly both DM participants are notified'
    );
    // DM payloads carry BOTH participant ids (userIds), never a
    // setter-perspective conversationId — the receiving side matches
    // "am I in there?" rather than guessing whose peer id this is.
    assert.deepEqual(timerEvents[0].payload.userIds, [2, 1]);
    assert.equal(timerEvents[0].payload.ttlMs, HOUR);
    assert.equal(timerEvents[0].payload.changedBy, 1);
    assert.equal(timerEvents[0].payload.changedByName, 'u1');
    assert.equal('conversationId' in timerEvents[0].payload, false, 'no asymmetric conversationId on DM events');
});

test('PUT a group timer: event goes to every current member, not just members of the group', async () => {
    user(1); user(2); user(3);
    group(10);
    membership(10, 1, 'owner');
    membership(10, 2, 'member');
    membership(10, 3, 'member');

    const { res, run } = asUser(1, { kind: 'group', conversationId: 10, ttlMs: HOUR });
    const { status } = await run(updateDisappearing);
    assert.equal(status, 200);

    const rooms = emitted
        .filter((e) => e.event === 'conversation-timer-updated')
        .map((e) => e.room)
        .sort();
    assert.deepEqual(rooms, ['user:1', 'user:2', 'user:3'], 'all three members, owner included');
});

test('a plain member cannot change a group timer — 403, nothing stored, nothing emitted', async () => {
    user(1); user(2);
    group(10);
    membership(10, 1, 'owner');
    membership(10, 2, 'member');

    const { res, run } = asUser(2, { kind: 'group', conversationId: 10, ttlMs: HOUR });
    const { status, payload } = await run(updateDisappearing);

    assert.equal(status, 403);
    assert.equal(payload.error, 'not_authorized');
    assert.equal(getDb().prepare('SELECT COUNT(*) AS n FROM conversation_timers').get().n, 0, 'no row written');
    assert.equal(emitted.length, 0, 'no event emitted');
});

test('non-members cannot touch a group timer', async () => {
    user(1);
    group(10);
    membership(10, 1, 'owner');

    const { res, run } = asUser(99, { kind: 'group', conversationId: 10, ttlMs: HOUR });
    const { status, payload } = await run(updateDisappearing);
    assert.equal(status, 403);
    assert.equal(payload.error, 'not_member');
});

test('input validation: bad kind, missing ttl, bad conversationId all 400', async () => {
    user(1); user(2);

    const badKind = await asUser(1, { kind: 'channel', conversationId: 2, ttlMs: HOUR }).run(updateDisappearing);
    assert.equal(badKind.status, 400);

    const missingTtl = await asUser(1, { kind: 'dm', conversationId: 2 }).run(updateDisappearing);
    assert.equal(missingTtl.status, 400, 'ttlMs is required — turning off is an explicit 0');

    const nullTtl = await asUser(1, { kind: 'dm', conversationId: 2, ttlMs: null }).run(updateDisappearing);
    assert.equal(nullTtl.status, 400);

    const badId = await asUser(1, { kind: 'dm', conversationId: 0, ttlMs: HOUR }).run(updateDisappearing);
    assert.equal(badId.status, 400);

    const range = await asUser(1, { kind: 'dm', conversationId: 2, ttlMs: 500 }).run(updateDisappearing);
    assert.equal(range.status, 400, 'below MIN_TTL_MS');
});

test('turning a timer off is ttlMs 0, and GET lists only the caller\'s active timers', async () => {
    user(1); user(2); user(3);
    group(10); group(11);
    membership(10, 1, 'owner');
    membership(11, 2, 'owner');

    // 1 sets a DM timer with peer 2 and a group timer on 10.
    await asUser(1, { kind: 'dm', conversationId: 2, ttlMs: HOUR }).run(updateDisappearing);
    await asUser(1, { kind: 'group', conversationId: 10, ttlMs: 2 * HOUR }).run(updateDisappearing);
    // 2 sets a timer on their own group — user 1 must not see it.
    await asUser(2, { kind: 'group', conversationId: 11, ttlMs: HOUR }).run(updateDisappearing);

    const { res, run } = asUser(1, {});
    const { status, payload } = await run(getDisappearing);
    assert.equal(status, 200);
    const keys = payload.timers
        .map((t) => `${t.kind}:${t.conversationId}:${t.ttlMs}`)
        .sort();
    assert.deepEqual(keys, ['dm:2:3600000', 'group:10:7200000'], 'off timers and other people\'s conversations are absent');

    // Now turn the DM timer off.
    const off = await asUser(1, { kind: 'dm', conversationId: 2, ttlMs: 0 }).run(updateDisappearing);
    assert.equal(off.status, 200);
    assert.equal(off.payload.timer.ttlMs, 0);

    const after = await asUser(1, {}).run(getDisappearing);
    assert.deepEqual(
        after.payload.timers.map((t) => `${t.kind}:${t.conversationId}:${t.ttlMs}`).sort(),
        ['group:10:7200000'],
        'an off timer disappears from the list'
    );
});

test('a DM timer for a non-existent peer is rejected before anything is stored', async () => {
    user(1);

    const { res, run } = asUser(1, { kind: 'dm', conversationId: 999, ttlMs: HOUR });
    const { status, payload } = await run(updateDisappearing);
    assert.equal(status, 403);
    assert.equal(payload.error, 'peer_not_found');
    assert.equal(getDb().prepare('SELECT COUNT(*) AS n FROM conversation_timers').get().n, 0);
});