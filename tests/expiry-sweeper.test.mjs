// tests/expiry-sweeper.test.mjs
//
// Roadmap R6.3 (step 4): services/expirySweeper.js deletes message
// rows whose expires_at has passed — reactions and attachment files
// with them — and emits the EXISTING deletion events so old clients
// converge without knowing about timers. Real better-sqlite3 over a
// temp file, real filesystem under DM/GROUP upload dirs, real effective
// clock with a fake time source, fake Socket.IO via setIo (the
// blocks.test.mjs shape).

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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-sweeper-unit-'));
process.env.NODE_ENV = 'development';
process.env.HOST = '127.0.0.1';
process.env.DB_PATH = path.join(tmp, 'sweeper.db');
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
const sockets = require(path.join(ROOT, 'services/socket.service.js'));
const sweeper = require(path.join(ROOT, 'services/expirySweeper.js'));

const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const HOUR = 3_600_000;
let now = T0;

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

function reaction(messageType, messageId, userId, emoji) {
    getDb()
        .prepare(
            `INSERT INTO message_reactions (message_type, message_id, user_id, emoji) VALUES (?, ?, ?, ?)
             ON CONFLICT (message_type, message_id, user_id, emoji) DO NOTHING`
        )
        .run(messageType, messageId, userId, emoji);
}

function writeFile(dir, name, content = 'x') {
    fs.writeFileSync(path.join(dir, name), content);
    return path.join(dir, name);
}

function resetTime() {
    now = T0;
    clock._resetClockForTests();
    clock._setTimeSourceForTests({ nowMs: () => now, monoMs: () => 0 });
}

initDatabase();

before(() => {
    resetTime();
    resetIo();
});

beforeEach(() => {
    // Fresh conversation state per case; timer rows are cleared
    // explicitly (updated_by has no FK by design).
    getDb().prepare('DELETE FROM users').run();
    getDb().prepare('DELETE FROM conversation_timers').run();
    resetTime();
    resetIo();
    for (const dir of [process.env.DM_UPLOAD_DIR, process.env.GROUP_UPLOAD_DIR]) {
        fs.rmSync(dir, { recursive: true, force: true });
        fs.mkdirSync(dir, { recursive: true });
    }
});

after(() => {
    getDb().close();
    fs.rmSync(tmp, { recursive: true, force: true });
});

test('nothing expired yet — the sweep deletes nothing and emits nothing', () => {
    user(1); user(2);
    timers.setTimer('dm', 2, HOUR, 1);
    const info = dm.insertDmMessage(1, 2, 'hello', 't');
    const id = info.lastInsertRowid;

    const result = sweeper.sweepExpiredMessages(() => {});
    assert.deepEqual(result, { dm: 0, group: 0 });
    assert.equal(emitted.length, 0);
    assert.ok(getDb().prepare('SELECT 1 FROM direct_messages WHERE id = ?').get(id), 'the message survives');
});

test('an expired DM is deleted — row, reactions, and the attachment file — and both participants are told', () => {
    user(1); user(2);
    timers.setTimer('dm', 2, HOUR, 1);

    // A real attachment file on disk.
    writeFile(process.env.DM_UPLOAD_DIR, 'secret.enc');
    const info = dm.insertDmMessageWithEncryptedAttachment(1, 2, 'look', 't', 'secret.enc', 3, null, '{}', 'dm9oY2V=');
    const id = info.lastInsertRowid;

    // Rows that reference the message: the reaction must die with it.
    reaction('dm', id, 1, '👍');
    reaction('dm', id, 2, '👍');

    // An unrelated message stays — inserted while the timer is OFF so
    // its expires_at stays NULL and it can never be swept.
    timers.setTimer('dm', 2, timers.OFF, 1);
    const keep = dm.insertDmMessage(1, 2, 'keep', 't');
    reaction('dm', keep.lastInsertRowid, 1, '👍');

    now = T0 + HOUR + 1000; // one second past expiry
    const result = sweeper.sweepExpiredMessages(() => {});
    assert.deepEqual(result, { dm: 1, group: 0 });

    assert.equal(getDb().prepare('SELECT 1 FROM direct_messages WHERE id = ?').get(id), undefined, 'row is gone');
    assert.ok(keep.lastInsertRowid && getDb().prepare('SELECT 1 FROM direct_messages WHERE id = ?').get(keep.lastInsertRowid), 'the sibling survives');
    assert.equal(
        getDb().prepare("SELECT COUNT(*) AS n FROM message_reactions WHERE message_id = ? AND message_type = 'dm'").get(id).n,
        0,
        'reactions of the deleted message go with it'
    );
    assert.ok(
        getDb().prepare("SELECT COUNT(*) AS n FROM message_reactions WHERE message_id = ? AND message_type = 'dm'").get(keep.lastInsertRowid).n,
        1,
        'the sibling reaction survives'
    );

    // File removed.
    assert.equal(fs.existsSync(path.join(process.env.DM_UPLOAD_DIR, 'secret.enc')), false, 'ciphertext file unlinked');

    // The EXISTING deletion event, to both participants, payload matching
    // the manual-delete shape.
    const events = emitted.filter((e) => e.event === 'dm-message-deleted');
    assert.deepEqual(events.map((e) => e.room).sort(), ['user:1', 'user:2'], 'both participants notified');
    for (const e of events) {
        assert.equal(e.payload.id, id);
        assert.equal(e.payload.sender_id, 1);
        assert.equal(e.payload.recipient_id, 2);
    }
});

test('a not-yet-expired message is untouched, and NULL expires_at is never swept', () => {
    user(1); user(2);
    timers.setTimer('dm', 2, HOUR, 1);
    const a = dm.insertDmMessage(1, 2, 'a', 't');
    // The second message goes out with the timer turned OFF — expires_at
    // NULL and it must NEVER sweep regardless of the clock.
    timers.setTimer('dm', 2, timers.OFF, 1);
    const b = dm.insertDmMessage(1, 2, 'b', 't');

    now = T0 + HOUR - 1; // one millisecond before expiry
    sweeper.sweepExpiredMessages(() => {});
    assert.equal(emitted.length, 0, 'one ms early: nothing swept');

    now = T0 + 2 * HOUR; // long past
    sweeper.sweepExpiredMessages(() => {});
    assert.equal(getDb().prepare('SELECT 1 FROM direct_messages WHERE id = ?').get(a.lastInsertRowid), undefined, 'expired row deleted');
    assert.ok(getDb().prepare('SELECT 1 FROM direct_messages WHERE id = ?').get(b.lastInsertRowid), 'NULL-expiry row is immune');
});

test('an expired group message is deleted — row, reactions, file — and every current member is told', () => {
    user(1); user(2); user(3); user(4);
    group(10);
    membership(10, 1, 'owner');
    membership(10, 2, 'member');
    membership(10, 3, 'member');
    timers.setTimer('group', 10, HOUR, 1);

    writeFile(process.env.GROUP_UPLOAD_DIR, 'clip.bin');
    const info = groupMessages.insertGroupMessageWithAttachment(10, 1, 'watch this', 't', 'clip.bin', 'clip.bin', 10, 'video/mp4', null, false, null, null, 'aXZ=');
    const id = info.lastInsertRowid;
    reaction('group', id, 2, '🎬');

    // A member leaves right after posting — members at SWEEP time get the
    // event (leaving members already lost access; that is their problem).
    getDb().prepare('DELETE FROM group_members WHERE group_id = ? AND user_id = ?').run(10, 3);
    membership(10, 4, 'member'); // and a new member joined

    now = T0 + HOUR + 500;
    const result = sweeper.sweepExpiredMessages(() => {});
    assert.deepEqual(result, { dm: 0, group: 1 });

    assert.equal(getDb().prepare('SELECT 1 FROM group_messages WHERE id = ?').get(id), undefined);
    assert.equal(fs.existsSync(path.join(process.env.GROUP_UPLOAD_DIR, 'clip.bin')), false);

    const events = emitted.filter((e) => e.event === 'group-message-deleted');
    assert.deepEqual(events.map((e) => e.room).sort(), ['user:1', 'user:2', 'user:4'], 'current members at sweep time, not ex-members');
    for (const e of events) {
        assert.equal(e.payload.id, id);
        assert.equal(e.payload.group_id, 10);
    }
    assert.equal(emitted.filter((e) => e.event === 'group-message-deleted' && e.room === 'user:3').length, 0, 'the ex-member is NOT notified');
});

test('a missing attachment file is tolerated — the row still dies', () => {
    user(1); user(2);
    timers.setTimer('dm', 2, HOUR, 1);
    const info = dm.insertDmMessageWithAttachment(1, 2, 'cap', 't', 'ghost.bin', 'ghost.bin', 1, 'image/png', null, false, null, null);
    const id = info.lastInsertRowid;
    // The file was never written (or already cleaned up elsewhere).

    now = T0 + HOUR + 1;
    sweeper.sweepExpiredMessages(() => {});

    assert.equal(getDb().prepare('SELECT 1 FROM direct_messages WHERE id = ?').get(id), undefined, 'row deleted despite the missing file');
    assert.equal(emitted.filter((e) => e.event === 'dm-message-deleted').length, 2);
});

test('each sweep is bounded by MAX_BATCH — a backlog drains across ticks', () => {
    user(1); user(2);
    timers.setTimer('dm', 2, HOUR, 1);

    const ids = [];
    const over = sweeper.MAX_BATCH + 5;
    for (let i = 0; i < over; i++) {
        ids.push(dm.insertDmMessage(1, 2, `m${i}`, 't').lastInsertRowid);
    }

    now = T0 + HOUR + 1;
    const first = sweeper.sweepExpiredMessages(() => {});
    assert.equal(first.dm, sweeper.MAX_BATCH, 'one bounded batch per tick');
    assert.equal(emitted.length, sweeper.MAX_BATCH * 2);

    const second = sweeper.sweepExpiredMessages(() => {});
    assert.equal(second.dm, 5, 'the remainder drains on the next tick');

    const left = getDb().prepare('SELECT COUNT(*) AS n FROM direct_messages').get().n;
    assert.equal(left, 0);
});

test('startExpirySweeper is idempotent — boot sweep once, repeat calls start nothing', () => {
    user(1); user(2);
    timers.setTimer('dm', 2, HOUR, 1);
    const info = dm.insertDmMessage(1, 2, 'dying', 't');
    now = T0 + HOUR + 1;

    // Suppress the boot sweep's summary line (the real start function
    // logs to console, unlike sweepExpiredMessages' optional sink).
    const origLog = console.log;
    console.log = () => {};
    try {
        sweeper.startExpirySweeper();
        sweeper.startExpirySweeper(); // second call must not re-arm or re-sweep
    } finally {
        console.log = origLog;
    }

    assert.equal(
        getDb().prepare('SELECT 1 FROM direct_messages WHERE id = ?').get(info.lastInsertRowid),
        undefined,
        'swept exactly once on the first call'
    );
});

test('DM events carry the manual-delete payload shape — no attachment details leak through', () => {
    // emitDirectMessageDeleted forwards the payload as-is; the sweeper
    // builds exactly {id, sender_id, recipient_id} like the controller.
    user(1); user(2);
    timers.setTimer('dm', 2, HOUR, 1);
    const info = dm.insertDmMessage(1, 2, 'payload check', 't');
    const id = info.lastInsertRowid;

    now = T0 + HOUR + 1;
    sweeper.sweepExpiredMessages(() => {});

    const ev = emitted.filter((e) => e.event === 'dm-message-deleted');
    assert.equal(ev.length, 2);
    assert.deepEqual(
        Object.keys(ev[0].payload).sort(),
        ['id', 'recipient_id', 'sender_id'],
        'exactly the manual-delete shape - nothing else rides the event'
    );
});