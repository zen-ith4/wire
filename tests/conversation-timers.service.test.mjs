// tests/conversation-timers.service.test.mjs
//
// Unit tests for services/conversationTimers.service.js (roadmap
// R6.3, step 2): the per-conversation disappearing-message timer
// setting. Real better-sqlite3 over a temp file, real schema (the
// table is registered in database/tables/index.js), real effective
// clock with a fake time source — no app modules mocked.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---- isolate every on-disk location before any app module loads ----------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-timers-unit-'));
process.env.NODE_ENV = 'development';
process.env.HOST = '127.0.0.1';
process.env.DB_PATH = path.join(tmp, 'timers.db');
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

const T0 = Date.parse('2026-06-01T12:00:00.000Z');
let now = T0;

initDatabase();

// Idempotent on purpose: tests share one database across cases and a
// re-seeded id must not throw.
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

function dmMessage(sender, recipient, content = 'hi') {
    getDb()
        .prepare('INSERT INTO direct_messages (sender_id, recipient_id, content) VALUES (?, ?, ?)')
        .run(sender, recipient, content);
}

function resetTime() {
    now = T0;
    clock._resetClockForTests();
    clock._setTimeSourceForTests({ nowMs: () => now, monoMs: () => 0 });
}

before(() => {
    resetTime();
});

after(() => {
    getDb().close();
    fs.rmSync(tmp, { recursive: true, force: true });
});

test('getTimer treats an absent row and ttl 0 alike: both mean OFF', () => {
    resetTime();
    assert.equal(timers.getTimer('dm', 99), null, 'no row = off');

    timers.setTimer('dm', 5, timers.OFF, 1);
    assert.equal(timers.getTimer('dm', 5), null, 'explicitly-off reads as off');
});

test('setTimer stores, upserts, and stamps the effective clock', () => {
    resetTime();
    user(1); user(2);

    const first = timers.setTimer('dm', 2, 3_600_000, 1);
    assert.equal(first.ttlMs, 3_600_000);
    assert.equal(first.updatedBy, 1);
    assert.equal(first.updatedAtMs, T0, 'stamped from the effective clock, not raw Date.now');

    now = T0 + 60_000;
    const second = timers.setTimer('dm', 2, 86_400_000, 1);
    assert.equal(second.ttlMs, 86_400_000, 'upsert replaces');
    assert.equal(second.updatedAtMs, T0 + 60_000);

    assert.equal(
        getDb().prepare('SELECT COUNT(*) AS n FROM conversation_timers WHERE conversation_kind = ? AND conversation_id = ?').get('dm', 2).n,
        1,
        'one row per key (the upsert replaced, it did not append)'
    );
    assert.deepEqual(timers.getTimer('dm', 2), second);

    // Symmetry: a DM conversation is ONE setting seen by both sides,
    // addressed by either participant's peer id — the setter's own key
    // resolves to a row carrying the identical value (its own
    // conversationId differs by design: each side looks itself up by
    // its peer's id).
    const mirror = timers.getTimer('dm', 1);
    assert.ok(mirror, 'the setter\'s own key resolves');
    assert.equal(mirror.ttlMs, second.ttlMs);
    assert.equal(mirror.updatedBy, second.updatedBy);
    assert.equal(mirror.updatedAtMs, second.updatedAtMs);
    assert.equal(mirror.conversationId, 1);
});

test('setTimer rejects nonsense input', () => {
    resetTime();
    user(1); user(2);

    assert.throws(() => timers.setTimer('channel', 1, 1000, 1), /kind must be/);
    assert.throws(() => timers.setTimer('dm', 0, 1000, 1), /positive integer/);
    assert.throws(() => timers.setTimer('dm', 1.5, 1000, 1), /positive integer/);
    assert.throws(() => timers.setTimer('dm', 1, -1, 1), /non-negative integer/);
    assert.throws(() => timers.setTimer('dm', 1, 500, 1), /out of range/, 'below MIN_TTL_MS');
    assert.throws(() => timers.setTimer('dm', 1, timers.MAX_TTL_MS + 1, 1), /out of range/, 'above MAX_TTL_MS');

    // 0 (off) and the bounds themselves are valid.
    timers.setTimer('dm', 1, timers.OFF, 1);
    timers.setTimer('dm', 1, timers.MIN_TTL_MS, 1);
    timers.setTimer('dm', 1, timers.MAX_TTL_MS, 1);
});

test('canManageTimer: DM either participant, never self, peer must exist', () => {
    resetTime();
    user(1); user(2); user(3);

    assert.deepEqual(timers.canManageTimer(1, 'dm', 2), { ok: true }, 'sender may set');
    assert.deepEqual(timers.canManageTimer(2, 'dm', 1), { ok: true }, 'recipient may set');
    assert.deepEqual(timers.canManageTimer(1, 'dm', 1), { ok: false, reason: 'cannot_time_self' });
    assert.deepEqual(timers.canManageTimer(1, 'dm', 999), { ok: false, reason: 'peer_not_found' });
});

test('canManageTimer: group owner/admin only, members see but cannot set', () => {
    resetTime();
    user(1); user(2); user(3);
    group(10);
    membership(10, 1, 'owner');
    membership(10, 2, 'admin');
    membership(10, 3, 'member');

    assert.deepEqual(timers.canManageTimer(1, 'group', 10), { ok: true });
    assert.deepEqual(timers.canManageTimer(2, 'group', 10), { ok: true });
    assert.deepEqual(timers.canManageTimer(3, 'group', 10), { ok: false, reason: 'not_authorized' });
    assert.deepEqual(timers.canManageTimer(99, 'group', 10), { ok: false, reason: 'not_member' });
    assert.deepEqual(timers.canManageTimer(1, 'bogus', 10), { ok: false, reason: 'unknown_conversation_kind' });
});

test('getTimersForUser: only conversations the user is in, off timers excluded', () => {
    resetTime();
    user(1); user(2); user(3);
    group(10); group(11);
    membership(10, 1, 'member');
    membership(11, 2, 'member');

    // 1<->2 has messages; 1<->3 does not.
    dmMessage(1, 2);
    dmMessage(2, 1);

    timers.setTimer('dm', 2, 3_600_000, 1);
    timers.setTimer('dm', 3, timers.OFF, 1);      // off — excluded
    timers.setTimer('group', 10, 86_400_000, 1);
    timers.setTimer('group', 11, 3_600_000, 2);   // user 2's group, not 1's
    timers.setTimer('group', 999, 3_600_000, 1);  // conversation 1 is not in — excluded

    const mine = timers.getTimersForUser(1);
    const sorted = mine.sort((a, b) => `${a.kind}:${a.conversationId}`.localeCompare(`${b.kind}:${b.conversationId}`));
    assert.deepEqual(
        sorted.map((t) => `${t.kind}:${t.conversationId}:${t.ttlMs}`),
        ['dm:2:3600000', 'group:10:86400000'],
        'exactly the active timers of user 1\'s conversations'
    );
});