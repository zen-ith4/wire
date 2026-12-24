// tests/blocks.test.mjs
//
// Unit tests for the R4.1 block surface: services/block.service.js,
// services/user.service.js's listUsersExcept exclusion and
// services/socket.service.js's DM delivery guard. Real better-sqlite3
// over a temp file, real schema (the `blocks` table is registered in
// database/tables/index.js) — no app modules mocked except the Socket.IO
// instance the guard is tested against (setIo, which the service
// already exposes for exactly this).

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
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-blocks-unit-'));
process.env.NODE_ENV = 'development';
process.env.HOST = '127.0.0.1';
process.env.DB_PATH = path.join(tmp, 'blocks.db');
process.env.JWT_SECRET = 'e'.repeat(48);
process.env.USER_DATA_ROOT = path.join(tmp, 'user-data');
process.env.CHAT_UPLOAD_DIR = path.join(tmp, 'chat');
process.env.DM_UPLOAD_DIR = path.join(tmp, 'dm');
process.env.GROUP_UPLOAD_DIR = path.join(tmp, 'group');
process.env.AVATAR_DIR = path.join(tmp, 'avatars');
process.env.BANNER_DIR = path.join(tmp, 'banners');

const { initDatabase, getDb } = require(path.join(ROOT, 'config/database.js'));
const blocks = require(path.join(ROOT, 'services/block.service.js'));
const users = require(path.join(ROOT, 'services/user.service.js'));
const sockets = require(path.join(ROOT, 'services/socket.service.js'));
const { sendMessage: dmSendMessage } = require(path.join(ROOT, 'controllers/dm.controller.js'));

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
    getDb()
        .prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)')
        .run(id, `u${id}`, 'x');
    return id;
}

before(() => {
    initDatabase();
});

// Every test starts from an empty user table; deleting the users
// cascades the `blocks` rows that reference them, so no test can be
// polluted by the previous one's accounts or blocks.
beforeEach(() => {
    getDb().prepare('DELETE FROM users').run();
});

after(() => {
    getDb().close();
    fs.rmSync(tmp, { recursive: true, force: true });
});

test('a block is directional — blocking someone does not block them from blocking back', () => {
    user(1);
    user(2);

    assert.equal(blocks.isBlocked(1, 2), false);

    blocks.blockUser(1, 2);

    assert.equal(blocks.isBlocked(1, 2), true, 'the blocker sees the block');
    assert.equal(
        blocks.isBlocked(2, 1),
        false,
        'the blocked person does NOT gain a block — blocking is one-directional'
    );
});

test('blocking is idempotent; unblocking reports whether a row existed', () => {
    user(3);
    user(4);

    blocks.blockUser(3, 4);
    blocks.blockUser(3, 4); // second call changes nothing (INSERT OR IGNORE)

    assert.equal(
        getDb().prepare('SELECT COUNT(*) AS c FROM blocks').get().c,
        1,
        'a double block stored two rows'
    );

    assert.equal(blocks.unblockUser(3, 4), true, 'the first unblock removed a row');
    assert.equal(blocks.unblockUser(3, 4), false, 'unblocking an unknown pair is not an error');
    assert.equal(blocks.isBlocked(3, 4), false);
});

test('non-integer ids never match a block', () => {
    user(5);
    user(6);
    blocks.blockUser(5, 6);

    assert.equal(blocks.isBlocked('5', 6), false, 'a string blocker id is not the blocker');
    assert.equal(blocks.isBlocked(5, '6'), false, 'a string blocked id is not the blocked');
    assert.equal(blocks.isBlocked(null, undefined), false);
});

test('the block list is the blocker’s own, and the reverse lookup lists who blocked whom', () => {
    user(1);
    user(2);
    user(3);
    user(4);
    user(5);

    blocks.blockUser(1, 3); // 1 blocks 3
    blocks.blockUser(1, 2); // 1 blocks 2
    blocks.blockUser(4, 1); // 4 blocks 1

    // Forward direction: the blocker's own list, ordered by username.
    assert.deepEqual(
        blocks.listBlocks(1),
        [{ id: 2, username: 'u2' }, { id: 3, username: 'u3' }],
        'the list is the blocker’s own, ordered by username'
    );
    assert.deepEqual(blocks.listBlocks(4), [{ id: 1, username: 'u1' }]);
    assert.deepEqual(blocks.listBlocks(5), [], 'a user who blocked no one has an empty list');

    // Reverse direction: who blocked whom — used by listUsersExcept
    // to hide people who blocked the viewer from the viewer's picker.
    assert.deepEqual(blocks.listBlockedBy(1), [4]);
    assert.deepEqual(blocks.listBlockedBy(2), [1]);
    assert.deepEqual(blocks.listBlockedBy(3), [1]);
    assert.deepEqual(blocks.listBlockedBy(5), []);
});

test('the directory/picker excludes both directions of a block — neither side can discover who blocked whom', () => {
    user(1);
    user(2);
    user(3);

    blocks.blockUser(1, 2); // 1 blocks 2
    blocks.blockUser(3, 1); // 3 blocks 1

    // User 1's own list: 2 is gone (1 blocked them) and 3 is gone too
    // (3 blocked 1 — a person who blocked you is hidden from YOUR
    // list, or they would learn the block the moment the list
    // rendered). What remains is nobody.
    assert.deepEqual(
        users.listUsersExcept(1).map((u) => u.id),
        [],
        'user 1 sees nobody: 2 is the person they blocked, 3 is the person who blocked them'
    );

    // User 3's own list: 1 is gone (3 blocked them — the block is
    // 3's, so seeing 1 missing reveals nothing to 1). User 2 stays:
    // 1's block of 2 carries no information visible to 3.
    assert.deepEqual(
        users.listUsersExcept(3).map((u) => u.id),
        [2],
        'the person user 3 blocked is gone from their own list; 1’s block of 2 leaks nothing'
    );

    // User 2's own list: 1 is gone — 1 blocked them — while 3 stays.
    // User 2 learns only that "1 is not available", which is exactly
    // as ambiguous as a deleted or deactivated account.
    assert.deepEqual(
        users.listUsersExcept(2).map((u) => u.id),
        [3],
        'a person who blocked them is hidden from their picker'
    );
});

test('deleting a user takes their blocks with them (foreign-key cascade)', () => {
    user(7);
    user(8);
    user(9);

    blocks.blockUser(7, 8);
    blocks.blockUser(9, 7); // 9 blocks 7

    users.deleteUser(7);

    assert.equal(blocks.isBlocked(7, 8), false, 'the blocker’s own block went with the account');
    assert.equal(blocks.isBlocked(9, 7), false, 'a block ON the deleted account went too');
    assert.deepEqual(blocks.listBlocks(9), []);
});

test('the socket delivery guard hands a blocked recipient nothing — not the event, not the push path’s caller', () => {
    resetIo();
    user(1);
    user(2);

    // 1 blocks 2; 2 "sends" (the send paths refuse earlier — this is
    // the defence-in-depth layer).
    blocks.blockUser(1, 2);

    sockets.emitNewDirectMessage({
        id: 100,
        sender_id: 2,
        recipient_id: 1,
        content: 'x',
    });

    const rooms = emitted.map((e) => e.room);

    assert.ok(
        rooms.includes('user:2'),
        'the sender still gets their own echo (blocking never hides the blocker’s own outgoing messages)'
    );
    assert.ok(
        !rooms.includes('user:1'),
        'the blocked recipient’s room received the DM'
    );

    // And the unblocked pair still gets both rooms — the guard must
    // never swallow a legitimate delivery.
    blocks.unblockUser(1, 2);

    emitted = [];
    sockets.emitNewDirectMessage({
        id: 101,
        sender_id: 2,
        recipient_id: 1,
        content: 'y',
    });

    assert.ok(emitted.some((e) => e.room === 'user:2'));
    assert.ok(emitted.some((e) => e.room === 'user:1'));
});

test('the real DM send controller refuses a blocked recipient with the same generic 404 a missing account gets — and writes no row', () => {
    resetIo();
    user(1);
    user(2);
    user(3);

    blocks.blockUser(1, 2);

    // A v2 envelope for the refusal cases — the refusal must fire
    // regardless of the envelope, and must fire BEFORE the encryption
    // check, or a blocked sender could probe the block by sending
    // plaintext. (Since 12.3 v2 itself is refused; the block check
    // still precedes that rejection.)
    const v2Envelope = JSON.stringify({
        encryption: {
            version: 2,
            algorithm: 'AES-GCM',
            iv: Buffer.alloc(12).toString('base64'),
            ciphertext: Buffer.from('aabbcc', 'hex').toString('base64'),
            senderFp: Buffer.alloc(32).toString('base64'),
            msgId: '0123456789abcdef',
        },
    });
    // A valid v3 envelope for the positive control: only v3 is stored.
    const v3Envelope = JSON.stringify({
        encryption: {
            version: 3,
            algorithm: 'AES-GCM',
            iv: Buffer.alloc(12).toString('base64'),
            ciphertext: Buffer.from('aabbcc', 'hex').toString('base64'),
            senderFp: Buffer.alloc(32).toString('base64'),
            keyMaterial: { scheme: 'ecdh-v2' },
        },
    });

    const call = (recipientId, envelope = v2Envelope) => {
        let status = 200;
        let body = null;
        const res = {
            status(code) { status = code; return this; },
            json(payload) { body = payload; return this; },
        };
        dmSendMessage(
            { body: { recipient_id: recipientId, content: envelope }, user: { id: 1 } },
            res
        );
        return { status, body };
    };

    const blockedResult = call(2);
    const missingResult = call(987654); // an account that never existed

    assert.equal(blockedResult.status, 404);
    assert.deepEqual(
        blockedResult,
        missingResult,
        'a block must be indistinguishable from a missing/deactivated account'
    );
    assert.equal(blockedResult.body.error, 'User not found');

    assert.equal(
        getDb().prepare(
            'SELECT COUNT(*) AS c FROM direct_messages WHERE sender_id = 1 AND recipient_id = 2'
        ).get().c,
        0,
        'a refused send must not write a DM row'
    );

    // Positive control: an unblocked recipient with the same valid
    // envelope still gets the message (the guard must not swallow
    // legitimate sends).
    emitted = [];
    const allowedResult = call(3, v3Envelope);

    assert.equal(allowedResult.status, 200, JSON.stringify(allowedResult.body));
    assert.ok(emitted.some((e) => e.room === 'user:3'), 'the recipient never got the DM');
    assert.ok(
        emitted.some((e) => e.room === 'user:1'),
        'the sender got no echo of their own message'
    );
});