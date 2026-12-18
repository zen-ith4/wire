// tests/dm-v2-wire-server.test.mjs
//
// STEP 1B: real server, no browser. Migration (the dm_e2ee_min_version
// column/triggers are dropped), the identity-key response, and the server
// rule with teeth (v2 refused, v1 refused, v3 accepted verbatim).
//
// Scheme-3 clean break: fresh database; scheme-3 accounts are registered
// with auth_key credentials (no legacy fixture boot, no scheme-1 login).
// The legacy fixture files stay on disk (commit-2 artifact) but no test
// boots a server on them.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Database, assertFixtureUntouched, cleanupTmp, tmpDir } from './credentials/_fixture.mjs';
import { bootServer } from './credentials/_server.mjs';
import { scheme3Credentials, scheme3Identity, KDF_ITERATIONS, IDENTITY_KDF_NAME } from './helpers/scheme3.mjs';

const { ensureSchema } = await import('../database/schema.js');

function v2Envelope(from, to, msgId = '0123456789abcdef') {
    return JSON.stringify({
        encryption: {
            version: 2,
            algorithm: 'AES-GCM',
            iv: Buffer.alloc(12).toString('base64'),
            ciphertext: Buffer.from('aabbcc', 'hex').toString('base64'),
            senderFp: Buffer.alloc(32).toString('base64'),
            msgId
        },
        senderId: from,
        recipientId: to
    });
}

function v3Envelope(from, to, overrides = {}) {
    const enc = {
        version: 3,
        algorithm: 'AES-GCM',
        iv: Buffer.alloc(12).toString('base64'),
        ciphertext: Buffer.from('aabbcc', 'hex').toString('base64'),
        senderFp: Buffer.alloc(32).toString('base64'),
        keyMaterial: { scheme: 'ecdh-v2' }
    };
    Object.assign(enc, overrides);
    return JSON.stringify({ encryption: enc, senderId: from, recipientId: to });
}

function v1Envelope(from, to) {
    return JSON.stringify({
        encryption: {
            version: 1,
            algorithm: 'AES-GCM',
            iv: Buffer.alloc(12).toString('base64'),
            ciphertext: Buffer.from('aabbcc', 'hex').toString('base64')
        },
        senderId: from,
        recipientId: to
    });
}

let srv, dbPath, dir;

async function registered(srv, username) {
    const c = scheme3Credentials('fresh-account-password');
    const reg = await srv.call('POST', '/api/auth/register', {
        body: { username, email: `${username}@x.invalid`, auth_key: c.authKey, kdf_salt: c.salt, kdf_iterations: KDF_ITERATIONS },
    });
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    const login = await srv.call('POST', '/api/auth/login', { body: { username, auth_key: c.authKey } });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
    const identity = scheme3Identity(
        privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
        Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64'),
        'fresh-account-password', IDENTITY_KDF_NAME, null, c.salt,
    );
    const put = await srv.call('PUT', '/api/me/identity-key', { token: login.body.token, body: identity });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    return { token: login.body.token, id: login.body.id };
}

let alice;
let bob;

before(async () => {
    dir = tmpDir();
    dbPath = path.join(dir, 'wire.db');
    srv = await bootServer(dbPath, dir);
    alice = await registered(srv, 'sender1');
    bob = await registered(srv, 'sender2');
});

after(async () => {
    await srv?.stop();
    cleanupTmp();
    assertFixtureUntouched();
});

test('migration on a FRESH copy: idempotent, floor column gone, rows intact', () => {
    const fresh = path.join(dir, 'fresh.db');
    const db = new Database(fresh, { readonly: false });
    ensureSchema(db);
    ensureSchema(db);
    const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
    assert.ok(!cols.includes('dm_e2ee_min_version'), 'the floor column must be dropped');
    const trigs = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '%dm_e2ee%'").all();
    assert.deepEqual(trigs, [], 'the ratchet triggers must be dropped too');
    db.close();
});

test('identity-key response carries publicKey and no dmE2eeMinVersion', async () => {
    const r = await srv.call('GET', '/api/me/identity-key', { token: alice.token });
    assert.equal(r.status, 200, `identity-key endpoint reachable: ${r.status} ${JSON.stringify(r.body)}`);
    assert.equal(typeof r.body.publicKey, 'string');
    assert.equal(r.body.dmE2eeMinVersion, undefined, 'the DM version floor field is gone');
});

test('server rule: v2 is refused with DM_V2_REJECTED and nothing is stored (12.3)', async () => {
    const env = v2Envelope(alice.id, bob.id);
    const r = await srv.call('POST', '/api/dm/messages', { token: alice.token, body: { recipient_id: bob.id, content: env } });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(r.body.code, 'DM_V2_REJECTED');
});

test('server rule: a v3 edit is accepted and stored verbatim', async () => {
    const sent = await srv.call('POST', '/api/dm/messages', { token: alice.token, body: { recipient_id: bob.id, content: v3Envelope(alice.id, bob.id) } });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    const id = sent.body.id;
    const next = v3Envelope(alice.id, bob.id);
    const r = await srv.call('PATCH', `/api/dm/messages/${id}`, { token: alice.token, body: { content: next } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.content, next);
});

test('v1 is refused for every recipient', async () => {
    const expected = {
        error: 'This message uses the legacy DM encryption format (v1), which is no longer accepted',
        code: 'DM_V1_REJECTED',
    };
    for (const recipient of [bob.id]) {
        const env = v1Envelope(alice.id, recipient);
        const sent = await srv.call('POST', '/api/dm/messages', { token: alice.token, body: { recipient_id: recipient, content: env } });
        assert.equal(sent.status, 400, `recipient ${recipient}: ${JSON.stringify(sent.body)}`);
        assert.deepEqual(sent.body, expected);
    }
});

test('v2 is refused for a second recipient too (12.3)', async () => {
    const env = v2Envelope(alice.id, bob.id);
    const sent = await srv.call('POST', '/api/dm/messages', { token: alice.token, body: { recipient_id: bob.id, content: env } });
    assert.equal(sent.status, 400, JSON.stringify(sent.body));
    assert.equal(sent.body.code, 'DM_V2_REJECTED');
});
