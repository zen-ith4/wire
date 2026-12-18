// tests/dm-v1-refusal.test.mjs
//
// STEP 05 "done when": the server refuses to store a DM envelope that is not v2.
//
// A v1 envelope is a well-formed encrypted payload, so it passes the "is this
// encrypted at all" shape check. It has no AAD, though: a server can relabel its
// sender/recipient, re-point a reply or reflect it back, and the receiver has no
// way to notice. The server therefore refuses it outright, on every path that
// stores DM text: a new message, an edit, and (covered in
// dm-v2-attachments-server.test.mjs) an attachment's meta and caption.
//
// The error body is pinned here byte for byte because the client shows it and
// docs/SECURITY_CLAIMS.md cites this test. A different message is a contract
// change, not a wording change.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { Database, assertFixtureUntouched, cleanupTmp, tmpDir, FIXTURE_DB } from './credentials/_fixture.mjs';
import { bootServer } from './credentials/_server.mjs';
import { PASSWORD } from './_acceptance-harness.mjs';

const { runMigrations } = await import('../database/migrations.js');

const V1_REJECTED = {
    error: 'This message uses the legacy DM encryption format (v1), which is no longer accepted',
    code: 'DM_V1_REJECTED',
};

function v1Envelope(from, to) {
    return JSON.stringify({
        encryption: {
            version: 1,
            algorithm: 'AES-GCM',
            iv: Buffer.alloc(12, 1).toString('base64'),
            ciphertext: Buffer.from('aabbccddee', 'hex').toString('base64'),
        },
        senderId: from,
        recipientId: to,
    });
}

function v3Envelope(from, to) {
    return JSON.stringify({
        encryption: {
            version: 3,
            algorithm: 'AES-GCM',
            iv: Buffer.alloc(12, 4).toString('base64'),
            ciphertext: Buffer.from('aabbccddee', 'hex').toString('base64'),
            senderFp: Buffer.alloc(32, 5).toString('base64'),
            keyMaterial: { scheme: 'ecdh-v2' },
        },
        senderId: from,
        recipientId: to,
    });
}

function v2Envelope(from, to) {
    return JSON.stringify({
        encryption: {
            version: 2,
            algorithm: 'AES-GCM',
            iv: Buffer.alloc(12, 2).toString('base64'),
            ciphertext: Buffer.from('aabbccddee', 'hex').toString('base64'),
            senderFp: Buffer.alloc(32, 3).toString('base64'),
            msgId: '0123456789abcdef',
        },
        senderId: from,
        recipientId: to,
    });
}

let srv;
let dbPath;
let dir;
let alice;
let bob;

function readRow(id) {
    const db = new Database(dbPath, { readonly: true });
    try {
        return db.prepare('SELECT id, content, edited_at FROM direct_messages WHERE id = ?').get(id);
    } finally {
        db.close();
    }
}

function rowCount() {
    const db = new Database(dbPath, { readonly: true });
    try {
        return db.prepare('SELECT COUNT(*) AS n FROM direct_messages').get().n;
    } finally {
        db.close();
    }
}

async function registered(username) {
    const reg = await srv.call('POST', '/api/auth/register', {
        body: { username, email: `${username}@x.invalid`, password: PASSWORD },
    });
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    const login = await srv.call('POST', '/api/auth/login', { body: { username, password: PASSWORD } });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    return { token: login.body.token, id: login.body.id };
}

const send = (from, to, content) => srv.call('POST', '/api/dm/messages', {
    token: from.token,
    body: { recipient_id: to.id, content },
});

before(async () => {
    dir = tmpDir();
    dbPath = path.join(dir, 'wire.db');
    fs.copyFileSync(FIXTURE_DB, dbPath);
    const db = new Database(dbPath, { readonly: false });
    runMigrations(db);
    db.prepare('DELETE FROM direct_messages').run();
    db.close();
    srv = await bootServer(dbPath, dir);
    alice = await registered('v1refusea');
    bob = await registered('v1refuseb');
});

after(async () => {
    await srv?.stop();
    cleanupTmp();
    assertFixtureUntouched();
});

test('send: a v1-shaped envelope is refused with 400 DM_V1_REJECTED and nothing is stored', async () => {
    const before = rowCount();
    const env = v1Envelope(alice.id, bob.id);

    const res = await send(alice, bob, env);

    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.deepEqual(res.body, V1_REJECTED);
    assert.equal(rowCount(), before, 'a refused envelope must not be stored');
});

test('send: a v2-shaped envelope is refused with 400 DM_V2_REJECTED and nothing is stored (12.3)', async () => {
    const before = rowCount();
    const env = v2Envelope(alice.id, bob.id);

    const res = await send(alice, bob, env);

    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.deepEqual(res.body, {
        error: 'This message uses the legacy DM encryption format (v2), which is no longer accepted',
        code: 'DM_V2_REJECTED',
    });
    assert.equal(rowCount(), before, 'a refused envelope must not be stored');
});

test('edit: a v1-shaped envelope is refused with 400 DM_V1_REJECTED and the row is unchanged', async () => {
    const original = v3Envelope(alice.id, bob.id);
    const sent = await send(alice, bob, original);
    assert.equal(sent.status, 200, JSON.stringify(sent.body));

    const res = await srv.call('PATCH', `/api/dm/messages/${sent.body.id}`, {
        token: alice.token,
        body: { content: v1Envelope(alice.id, bob.id) },
    });

    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.deepEqual(res.body, V1_REJECTED);
    const row = readRow(sent.body.id);
    assert.equal(row.content, original, 'a refused edit must leave the stored row byte-identical');
    assert.equal(row.edited_at, null, 'a refused edit must not mark the row edited');
});
