// tests/dm-v2-refusal-server.test.mjs
//
// Roadmap 12.3 commit 2: the server refuses v2 DM envelopes on send and
// edit with the frozen DM_V2_REJECTED body (mirroring DM_V1_REJECTED),
// unconditionally — the server is booted with the leftover env var
// DM_E2EE_TEXT_ENFORCED=false to prove the removed rollback switch has
// no effect any more. Upload refusal (meta/caption) is pinned in
// tests/dm-v3-server.test.mjs. Plaintext is refused (DM_NOT_ENCRYPTED),
// v1 still gets DM_V1_REJECTED, and a valid v3 envelope is accepted.
//
// Scheme-3 clean break: fresh database, accounts registered with scheme-3
// auth_key credentials (no legacy fixture, no scheme-1 login).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Database, assertFixtureUntouched, cleanupTmp, tmpDir } from './credentials/_fixture.mjs';
import { bootServer } from './credentials/_server.mjs';
import { scheme3Credentials, KDF_ITERATIONS } from './helpers/scheme3.mjs';


const V2_REJECTED = {
    error: 'This message uses the legacy DM encryption format (v2), which is no longer accepted',
    code: 'DM_V2_REJECTED',
};

function envelope(version, from, to) {
    const encryption = {
        version,
        algorithm: 'AES-GCM',
        iv: Buffer.alloc(12, version).toString('base64'),
        ciphertext: Buffer.from('aabbccddee', 'hex').toString('base64'),
    };
    if (version === 2) {
        encryption.senderFp = Buffer.alloc(32, 3).toString('base64');
        encryption.msgId = '0123456789abcdef';
    }
    if (version === 3) {
        encryption.senderFp = Buffer.alloc(32, 3).toString('base64');
        encryption.keyMaterial = { scheme: 'ecdh-v2' };
    }
    return JSON.stringify({ encryption, senderId: from, recipientId: to });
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
    const c = scheme3Credentials('fresh-account-password');
    const reg = await srv.call('POST', '/api/auth/register', {
        body: { username, email: `${username}@x.invalid`, auth_key: c.authKey, kdf_salt: c.salt, kdf_iterations: KDF_ITERATIONS },
    });
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    const login = await srv.call('POST', '/api/auth/login', { body: { username, auth_key: c.authKey } });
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
    // Leftover rollback flag from a pre-12.3 deployment: must be ignored.
    srv = await bootServer(dbPath, dir, { DM_E2EE_TEXT_ENFORCED: 'false' });
    alice = await registered('v2refusea');
    bob = await registered('v2refuseb');
});

after(async () => {
    await srv?.stop();
    cleanupTmp();
    assertFixtureUntouched();
});

test('send: v2 is refused with the frozen DM_V2_REJECTED body even with DM_E2EE_TEXT_ENFORCED=false set', async () => {
    const before = rowCount();
    const res = await send(alice, bob, envelope(2, alice.id, bob.id));
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.deepEqual(res.body, V2_REJECTED);
    assert.equal(rowCount(), before, 'a refused v2 send must store nothing');
});

test('send: plaintext is still refused (DM_NOT_ENCRYPTED) and v1 still gets DM_V1_REJECTED', async () => {
    const before = rowCount();
    const plain = await send(alice, bob, 'hello bob');
    assert.equal(plain.status, 400, JSON.stringify(plain.body));
    assert.equal(plain.body.code, 'DM_NOT_ENCRYPTED');

    const v1 = await send(alice, bob, envelope(1, alice.id, bob.id));
    assert.equal(v1.status, 400, JSON.stringify(v1.body));
    assert.equal(v1.body.code, 'DM_V1_REJECTED');
    assert.equal(rowCount(), before);
});

test('send: a valid v3 envelope is accepted and stored verbatim', async () => {
    const env = envelope(3, alice.id, bob.id);
    const res = await send(alice, bob, env);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(readRow(res.body.id).content, env);
});

test('edit: v2 is refused with DM_V2_REJECTED and the row is unchanged; plaintext refused too', async () => {
    const original = envelope(3, alice.id, bob.id);
    const sent = await send(alice, bob, original);
    assert.equal(sent.status, 200, JSON.stringify(sent.body));

    const res = await srv.call('PATCH', `/api/dm/messages/${sent.body.id}`, {
        token: alice.token,
        body: { content: envelope(2, alice.id, bob.id) },
    });
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.deepEqual(res.body, V2_REJECTED);
    let row = readRow(sent.body.id);
    assert.equal(row.content, original, 'a refused v2 edit must leave the stored row byte-identical');
    assert.equal(row.edited_at, null, 'a refused edit must not mark the row edited');

    const plain = await srv.call('PATCH', `/api/dm/messages/${sent.body.id}`, {
        token: alice.token,
        body: { content: 'plain edit' },
    });
    assert.equal(plain.status, 400, JSON.stringify(plain.body));
    assert.equal(plain.body.code, 'DM_NOT_ENCRYPTED');
    row = readRow(sent.body.id);
    assert.equal(row.content, original);
    assert.equal(row.edited_at, null);
});
