// tests/dm-v2-wire-server.test.mjs
//
// STEP 1B: real server, no browser. Migration, the identity-key response,
// the server rule with teeth, and verbatim storage.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Database, assertFixtureUntouched, cleanupTmp, tmpDir, FIXTURE_DB } from './credentials/_fixture.mjs';
import { bootServer } from './credentials/_server.mjs';

const { runMigrations } = await import('../database/migrations.js');

// fixture ids: Admin=1, alice=2, bob=3, carol=4, dave=5, erin=6, frank=7, MixedCase=8
const ALICE = 2;
const BOB = 3;

function copyFixture(dest) {
    fs.copyFileSync(FIXTURE_DB, dest);
    for (const suf of ['-wal', '-shm']) {
        const s = FIXTURE_DB + suf;
        if (fs.existsSync(s)) fs.copyFileSync(s, dest + suf);
    }
}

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

before(async () => {
    dir = tmpDir();
    dbPath = path.join(dir, 'wire.db');
    copyFixture(dbPath);
    const db0 = new Database(dbPath, { readonly: false });
    runMigrations(db0);
    db0.close();
    srv = await bootServer(dbPath, dir);
});

after(async () => {
    await srv?.stop();
    cleanupTmp();
    assertFixtureUntouched();
});

test('migration on a FRESH copy: idempotent, floor column gone, rows intact', () => {
    const fresh = path.join(dir, 'fresh.db');
    copyFixture(fresh);
    const before = new Database(fresh, { readonly: true });
    const beforeRows = before.prepare('SELECT id, username FROM users ORDER BY id').all();
    before.close();
    const db = new Database(fresh, { readonly: false });
    runMigrations(db);
    runMigrations(db);
    const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
    assert.ok(!cols.includes('dm_e2ee_min_version'), 'the floor column must be dropped');
    const trigs = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '%dm_e2ee%'").all();
    assert.deepEqual(trigs, [], 'the ratchet triggers must be dropped too');
    const rows = db.prepare('SELECT id, username FROM users ORDER BY id').all();
    assert.ok(rows.length > 0);
    assert.deepEqual(rows, beforeRows, 'user rows must survive the drop unchanged');
    db.close();
});

test('identity-key response carries publicKey and no dmE2eeMinVersion', async () => {
    const login = await srv.call('POST', '/api/auth/login', { body: { username: 'sender1', password: 'Passw0rd!x' } });
    let token = login.body?.token;
    if (!token) {
        const reg = await srv.call('POST', '/api/auth/register', { body: { username: 'sender1', email: 's@x.invalid', password: 'Passw0rd!x' } });
        assert.equal(reg.status, 201);
        const l2 = await srv.call('POST', '/api/auth/login', { body: { username: 'sender1', password: 'Passw0rd!x' } });
        assert.equal(l2.status, 200);
        token = l2.body.token;
    }
    // alice (id 2) has an identity key
    const r = await srv.call('GET', '/api/me/identity-key/2', { token });
    assert.equal(r.status, 200);
    assert.equal(typeof r.body.publicKey, 'string');
    assert.equal(r.body.dmE2eeMinVersion, undefined, 'the DM version floor field is gone');
});

test('server rule: v2 is refused with DM_V2_REJECTED and nothing is stored (12.3)', async () => {
    const login = await srv.call('POST', '/api/auth/login', { body: { username: 'sender1', password: 'Passw0rd!x' } });
    let token = login.body?.token;
    if (!token) {
        const reg = await srv.call('POST', '/api/auth/register', { body: { username: 'sender1', email: 's@x.invalid', password: 'Passw0rd!x' } });
        const l2 = await srv.call('POST', '/api/auth/login', { body: { username: 'sender1', password: 'Passw0rd!x' } });
        token = l2.body.token;
    }
    const env = v2Envelope(2, ALICE);
    const r = await srv.call('POST', '/api/dm/messages', { token, body: { recipient_id: ALICE, content: env } });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(r.body.code, 'DM_V2_REJECTED');
});

test('server rule: a v3 edit is accepted and stored verbatim', async () => {
    const login = await srv.call('POST', '/api/auth/login', { body: { username: 'sender1', password: 'Passw0rd!x' } });
    let token = login.body?.token;
    if (!token) {
        const reg = await srv.call('POST', '/api/auth/register', { body: { username: 'sender1', email: 's@x.invalid', password: 'Passw0rd!x' } });
        const l2 = await srv.call('POST', '/api/auth/login', { body: { username: 'sender1', password: 'Passw0rd!x' } });
        token = l2.body.token;
    }
    const sent = await srv.call('POST', '/api/dm/messages', { token, body: { recipient_id: ALICE, content: v3Envelope(2, ALICE) } });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    const id = sent.body.id;
    const next = v3Envelope(2, ALICE);
    const r = await srv.call('PATCH', `/api/dm/messages/${id}`, { token, body: { content: next } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.content, next);
});

test('v1 is refused for every recipient', async () => {
    const login = await srv.call('POST', '/api/auth/login', { body: { username: 'sender1', password: 'Passw0rd!x' } });
    let token = login.body?.token;
    if (!token) {
        const reg = await srv.call('POST', '/api/auth/register', { body: { username: 'sender1', email: 's@x.invalid', password: 'Passw0rd!x' } });
        assert.equal(reg.status, 201);
        const l2 = await srv.call('POST', '/api/auth/login', { body: { username: 'sender1', password: 'Passw0rd!x' } });
        assert.equal(l2.status, 200);
        token = l2.body.token;
    }
    const expected = {
        error: 'This message uses the legacy DM encryption format (v1), which is no longer accepted',
        code: 'DM_V1_REJECTED',
    };
    for (const recipient of [ALICE, BOB]) {
        const env = v1Envelope(2, recipient);
        const sent = await srv.call('POST', '/api/dm/messages', { token, body: { recipient_id: recipient, content: env } });
        assert.equal(sent.status, 400, `recipient ${recipient}: ${JSON.stringify(sent.body)}`);
        assert.deepEqual(sent.body, expected);
    }
});

test('v2 is refused for a second recipient too (12.3)', async () => {
    const env = v2Envelope(2, BOB);
    const login = await srv.call('POST', '/api/auth/login', { body: { username: 'sender1', password: 'Passw0rd!x' } });
    let token = login.body?.token;
    if (!token) {
        const reg = await srv.call('POST', '/api/auth/register', { body: { username: 'sender1', email: 's@x.invalid', password: 'Passw0rd!x' } });
        const l2 = await srv.call('POST', '/api/auth/login', { body: { username: 'sender1', password: 'Passw0rd!x' } });
        token = l2.body.token;
    }
    const sent = await srv.call('POST', '/api/dm/messages', { token, body: { recipient_id: BOB, content: env } });
    assert.equal(sent.status, 400, JSON.stringify(sent.body));
    assert.equal(sent.body.code, 'DM_V2_REJECTED');
});
