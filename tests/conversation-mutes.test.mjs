// tests/conversation-mutes.test.mjs
//
// Unit tests for services/conversationMutes.service.js (roadmap R2.3):
// the server-side mirror of the client's chat/mute.js store that the
// push path consults. Real better-sqlite3 over a temp file, real
// schema (the table is registered in database/tables/index.js), real
// effective clock with a fake time source — no app modules mocked.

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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-mutes-unit-'));
process.env.NODE_ENV = 'development';
process.env.HOST = '127.0.0.1';
process.env.DB_PATH = path.join(tmp, 'mutes.db');
process.env.JWT_SECRET = 'e'.repeat(48);
process.env.USER_DATA_ROOT = path.join(tmp, 'user-data');
process.env.CHAT_UPLOAD_DIR = path.join(tmp, 'chat');
process.env.DM_UPLOAD_DIR = path.join(tmp, 'dm');
process.env.GROUP_UPLOAD_DIR = path.join(tmp, 'group');
process.env.AVATAR_DIR = path.join(tmp, 'avatars');
process.env.BANNER_DIR = path.join(tmp, 'banners');

const { initDatabase, getDb } = require(path.join(ROOT, 'config/database.js'));
const clock = require(path.join(ROOT, 'utils/clock.js'));
const mutes = require(path.join(ROOT, 'services/conversationMutes.service.js'));

const T0 = Date.parse('2026-06-01T12:00:00.000Z');
let now = T0;

initDatabase();

function user(id) {
    getDb()
        .prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)')
        .run(id, `u${id}`, 'x');
    return id;
}

function resetTime() {
    // _resetClockForTests() clears the high-water mark too: tests jump
    // the fake clock BACKWARDS between cases, and the effective clock
    // deliberately never runs backwards — without the reset, an entry
    // created against T0 in a later test would look already-expired
    // against the previous test's far-future high-water mark.
    now = T0;
    clock._resetClockForTests();
    clock._setTimeSourceForTests({ nowMs: () => now, monoMs: () => 0 });
}

before(() => {
    clock._resetClockForTests();
    resetTime();
});

after(() => {
    clock._resetClockForTests();
    getDb().close();
    fs.rmSync(tmp, { recursive: true, force: true });
});

test('mutes are scoped per user — one user cannot see or lose another’s', () => {
    resetTime();
    user(1);
    user(2);

    mutes.replaceConversationMutes(1, [
        { kind: 'group', conversationId: 7, expiresAtMs: null, updatedAtMs: now },
    ]);

    assert.deepEqual(
        mutes.getConversationMutes(2),
        [],
        'user 2 sees user 1’s mutes'
    );
    assert.equal(
        mutes.isConversationMuted(2, 'group', 7),
        false,
        'user 2 is treated as muted by user 1’s preference'
    );
    assert.equal(mutes.isConversationMuted(1, 'group', 7), true);
});

test('dm and group conversations with the same id are distinct rows', () => {
    resetTime();
    user(3);

    mutes.replaceConversationMutes(3, [
        { kind: 'dm', conversationId: 9, expiresAtMs: null, updatedAtMs: now },
        { kind: 'group', conversationId: 9, expiresAtMs: null, updatedAtMs: now },
    ]);

    assert.equal(mutes.isConversationMuted(3, 'dm', 9), true);
    assert.equal(mutes.isConversationMuted(3, 'group', 9), true);

    mutes.replaceConversationMutes(3, [
        { kind: 'group', conversationId: 9, expiresAtMs: null, updatedAtMs: now },
    ]);

    assert.equal(mutes.isConversationMuted(3, 'dm', 9), false, 'replacing the group mute removed the dm mute too');
    assert.equal(mutes.isConversationMuted(3, 'group', 9), true);
});

test('expiry is evaluated on read, never by a timer', () => {
    resetTime();
    user(4);

    mutes.replaceConversationMutes(4, [
        { kind: 'group', conversationId: 1, expiresAtMs: now + 60 * 60 * 1000, updatedAtMs: now },
    ]);

    assert.equal(mutes.isConversationMuted(4, 'group', 1), true, 'mute before expiry');

    // One minute into the future — no timer ran, nothing was pruned
    // by anything but the read itself.
    now = T0 + 61 * 60 * 1000;
    assert.equal(
        mutes.isConversationMuted(4, 'group', 1),
        false,
        'a mute expired mid-flight still blocks pushes after it'
    );

    // The next write for this user prunes the dead row.
    mutes.replaceConversationMutes(4, [
        { kind: 'dm', conversationId: 2, expiresAtMs: now + 60 * 1000, updatedAtMs: now },
    ]);
    assert.equal(
        getDb().prepare('SELECT COUNT(*) AS c FROM conversation_mutes WHERE user_id = 4').get().c,
        1,
        'the expired row survived the next write'
    );
});

test('forever (null expiry) never expires', () => {
    resetTime();
    user(5);

    mutes.replaceConversationMutes(5, [
        { kind: 'group', conversationId: 3, expiresAtMs: null, updatedAtMs: now },
    ]);

    now = T0 + 100 * 24 * 60 * 60 * 1000; // 100 days later
    assert.equal(mutes.isConversationMuted(5, 'group', 3), true, 'a forever mute expired');
});

test('replace is a full replacement: entries not sent are gone', () => {
    resetTime();
    user(6);

    mutes.replaceConversationMutes(6, [
        { kind: 'group', conversationId: 4, expiresAtMs: now + 60 * 1000, updatedAtMs: now },
        { kind: 'dm', conversationId: 5, expiresAtMs: now + 60 * 1000, updatedAtMs: now },
    ]);

    mutes.replaceConversationMutes(6, [
        { kind: 'dm', conversationId: 5, expiresAtMs: null, updatedAtMs: now },
    ]);

    assert.equal(mutes.isConversationMuted(6, 'group', 4), false, 'the omitted group mute survived a replace');
    assert.equal(mutes.isConversationMuted(6, 'dm', 5), true);
    assert.equal(mutes.getConversationMutes(6).length, 1);
});

test('duplicate keys: the last one wins, like the client store', () => {
    resetTime();
    user(7);

    mutes.replaceConversationMutes(7, [
        { kind: 'group', conversationId: 6, expiresAtMs: now + 60 * 1000, updatedAtMs: now },
        { kind: 'group', conversationId: 6, expiresAtMs: null, updatedAtMs: now + 1 },
    ]);

    const stored = mutes.getConversationMutes(7);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].expiresAtMs, null, 'the first (shorter) duplicate won');
});

test('already-expired entries are dropped, not stored', () => {
    resetTime();
    user(8);

    mutes.replaceConversationMutes(8, [
        { kind: 'group', conversationId: 7, expiresAtMs: now - 1000, updatedAtMs: now },
    ]);

    assert.equal(mutes.getConversationMutes(8).length, 0);
});

test('invalid entries are rejected with a 400, not stored', () => {
    resetTime();
    user(9);

    const bad = [
        [{ kind: 'team', conversationId: 1, expiresAtMs: null }],
        [{ kind: 'group', conversationId: 0, expiresAtMs: null }],
        [{ kind: 'group', conversationId: -3, expiresAtMs: null }],
        [{ kind: 'group', conversationId: 1.5, expiresAtMs: null }],
        [{ kind: 'group', conversationId: 1, expiresAtMs: 'soon' }],
        [{ kind: 'group', conversationId: 1, expiresAtMs: -5 }],
        { kind: 'group' }, // not an array
    ];

    for (const payload of bad) {
        assert.throws(
            () => mutes.replaceConversationMutes(9, payload),
            (e) => e.statusCode === 400,
            `accepted invalid payload: ${JSON.stringify(payload)}`
        );
    }

    assert.equal(mutes.getConversationMutes(9).length, 0, 'an invalid sync stored something');
});

test('the entry cap bounds what a hostile client can make the server write', () => {
    resetTime();
    user(10);

    const tooMany = Array.from({ length: mutes.MAX_ENTRIES_PER_USER + 1 }, (_, i) => ({
        kind: 'group',
        conversationId: i + 1,
        expiresAtMs: now + 60 * 1000,
        updatedAtMs: now,
    }));

    assert.throws(
        () => mutes.replaceConversationMutes(10, tooMany),
        (e) => e.statusCode === 400,
        'the cap was not enforced'
    );

    // Exactly at the cap is fine.
    const atCap = tooMany.slice(0, mutes.MAX_ENTRIES_PER_USER);
    assert.equal(mutes.replaceConversationMutes(10, atCap).length, mutes.MAX_ENTRIES_PER_USER);
});

test('deleting a user cascades their mutes away', () => {
    resetTime();
    user(11);

    mutes.replaceConversationMutes(11, [
        { kind: 'group', conversationId: 8, expiresAtMs: null, updatedAtMs: now },
    ]);

    getDb().prepare('DELETE FROM users WHERE id = 11').run();

    assert.equal(mutes.getConversationMutes(11).length, 0, 'orphaned mute rows survived the user');
});