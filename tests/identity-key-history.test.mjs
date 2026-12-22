// tests/identity-key-history.test.mjs
//
// STEP A: the read side of the identity-key archive.
//
// The premise this file was written against was "rotation destroys the old public
// key". It does not. me.controller.js writes the outgoing key into
// identity_key_rotations in the SAME transaction as the UPDATE that replaces it,
// and the table is append-only. What was actually missing is that nothing ever
// READ it — the repo had exactly two references to identity_key_rotations, the
// CREATE TABLE and the INSERT.
//
// So these tests pin down two things that could both silently regress:
//   1. the outgoing key really is preserved, survives being read, and comes back
//      in the right order after more than one rotation;
//   2. the table exists on a fresh database without a manual step, and creating
//      it twice is harmless.
//
// Scheme-3 clean break: fresh scheme-3 accounts, no legacy fixture booted.
// Nothing here touches how a message is encrypted or decrypted.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

import {
    assertFixtureUntouched,
    cleanupTmp,
    tmpDir,
    ROOT,
    Database,
} from './credentials/_fixture.mjs';
import { bootServer } from './credentials/_server.mjs';
import {
    scheme3Credentials,
    scheme3Identity,
    KDF_ITERATIONS,
    IDENTITY_KDF_NAME,
} from './helpers/scheme3.mjs';

const require = createRequire(import.meta.url);
// Read from the middleware rather than hardcoding, so bumping GROUP_PROTOCOL_MIN
// cannot silently make every group call below a 426.
const { GROUP_PROTOCOL_MIN } = require(path.join(ROOT, 'middleware', 'groupProtocol.js'));

// These tests only need a DM to exist, and the server only checks a v3
// envelope's shape (isDmV3EnvelopeShape in controllers/dm.controller.js);
// v1/v2 envelopes are refused outright, so the fixture must be v3-shaped.
// The bytes are dummy shape filler, never decrypted by anything here.
const ANY_DM_ENVELOPE = JSON.stringify({
    encryption: {
        version: 3,
        algorithm: 'AES-GCM',
        iv: Buffer.alloc(12).toString('base64'),
        ciphertext: Buffer.from('aabbcc', 'hex').toString('base64'),
        senderFp: Buffer.alloc(32).toString('base64'),
        keyMaterial: { scheme: 'ecdh-v2' },
    },
});

/** A fresh X25519 pair, in the same shape the browser hands the rotate endpoint. */
function newX25519() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
    const pkcs8 = privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
    const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
    return { pkcs8, publicKeyB64: raw.toString('base64') };
}

function tableExists(db, name) {
    return !!db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name = ?").get(name);
}

function fingerprint(publicKey) {
    return crypto.createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest('base64');
}

/** One shared server: these tests each need a fresh scheme-3 session. */
let srv = null;
let dbPath = null;

after(async () => {
    if (srv) await srv.stop().catch(() => {});
    cleanupTmp();
    assertFixtureUntouched();
});

// ---------------------------------------------------------------- migration

test('the archive table is created on a fresh database, and creating the schema twice is harmless', async () => {
    const freshPath = path.join(tmpDir(), 'archive.db');
    const db = new Database(freshPath, { readonly: false });
    const { ensureSchema } = require(path.join(ROOT, 'database/schema.js'));

    try {
        assert.equal(tableExists(db, 'identity_key_rotations'), false,
            'an empty database has no archive table before ensureSchema()');

        ensureSchema(db);

        assert.equal(tableExists(db, 'identity_key_rotations'), true,
            'ensureSchema() must create the archive');

        const cols = db.prepare('PRAGMA table_info(identity_key_rotations)').all().map((c) => c.name);
        for (const c of ['user_id', 'old_public_key', 'new_public_key', 'at']) {
            assert.ok(cols.includes(c), `archive must keep ${c}; got ${cols.join(', ')}`);
        }

        // Idempotent: every later boot runs this again. It must not throw, must
        // not duplicate the table and must not drop rows.
        const userId = Number(db.prepare(
            "INSERT INTO users (username, password_hash, auth_scheme, kdf_salt, kdf_iterations) VALUES ('archiveuser', 'x', 3, 's', 600000)"
        ).run().lastInsertRowid);
        db.prepare('INSERT INTO identity_key_rotations (user_id, old_public_key, new_public_key) VALUES (?,?,?)')
            .run(userId, 'OLD', 'NEW');
        const before = db.prepare('SELECT COUNT(*) AS n FROM identity_key_rotations').get().n;
        assert.equal(before, 1);

        ensureSchema(db);

        assert.equal(tableExists(db, 'identity_key_rotations'), true);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM identity_key_rotations').get().n, before,
            'a second ensureSchema() must not lose rows');
    } finally {
        db.close();
    }
});

test('the committed fixture is byte-identical after all of that', () => {
    assertFixtureUntouched();
});

// ---------------------------------------------------------------- rotation

/**
 * Boot the shared server once on a fresh database. A boot failure throws.
 *
 * A missing server here is a broken environment, not a reason to skip.
 */
async function ensureServer() {
    if (srv) return srv;

    const dir = tmpDir();
    dbPath = path.join(dir, 'wire.db');
    // GROUPS_ENABLED: the group routes answer 404 without it, and one of the
    // authorization branches below is reached only by sharing a group.
    srv = await bootServer(dbPath, dir, { GROUPS_ENABLED: 'true' });
    return srv;
}

function dbRead(sql, ...params) {
    const d = new Database(dbPath, { readonly: true });
    try { return d.prepare(sql).get(...params); } finally { d.close(); }
}

const sessions = new Map();

async function session(user, { withIdentity = true } = {}) {
    if (sessions.has(user)) return sessions.get(user);
    await ensureServer();

    const password = `${user}-password-1`;
    const c = scheme3Credentials(password);
    const reg = await srv.call('POST', '/api/auth/register', {
        body: {
            username: user,
            email: `${user}@x.invalid`,
            auth_key: c.authKey,
            kdf_salt: c.salt,
            kdf_iterations: KDF_ITERATIONS,
        },
    });
    assert.equal(reg.status, 201, `register ${user}: ${reg.status} ${JSON.stringify(reg.body)}`);
    const login = await srv.call('POST', '/api/auth/login', { body: { username: user, auth_key: c.authKey } });
    assert.equal(login.status, 200, `login ${user}: ${login.status} ${JSON.stringify(login.body)}`);
    const token = login.body.token;
    const userId = dbRead('SELECT id FROM users WHERE username = ?', user).id;

    if (withIdentity) {
        const k = newX25519();
        // The wrapper must be bound to the account's kdf_salt (validateIdentityV3).
        const identity = scheme3Identity(k.pkcs8, k.publicKeyB64, password, IDENTITY_KDF_NAME, null, c.salt);
        const put = await srv.call('PUT', '/api/me/identity-key', { token, body: identity });
        assert.equal(put.status, 200, `put identity ${user}: ${put.status} ${JSON.stringify(put.body)}`);
    }

    const created = { id: userId, username: user, token, password, authKey: c.authKey, salt: c.salt, iterations: c.iterations };
    sessions.set(user, created);
    return created;
}

/**
 * Rotate `session`'s account to a brand new identity key, through the real
 * endpoint, exactly as the browser does: the CURRENT authKey stays the authKey and
 * only the wrapped identity changes.
 */
async function rotate(session) {
    const before = await srv.call('GET', '/api/me/identity-key', { token: session.token });
    assert.equal(before.status, 200, `read identity-key: ${before.status} ${JSON.stringify(before.body)}`);

    const fresh = newX25519();
    const identity = scheme3Identity(
        fresh.pkcs8, fresh.publicKeyB64, session.password,
        IDENTITY_KDF_NAME, null, session.salt,
    );

    const res = await srv.call('POST', '/api/me/identity-key/rotate', {
        token: session.token,
        body: {
            current_auth_key: session.authKey,
            expected_public_key: before.body.publicKey,
            expected_updated_at: before.body.updatedAt,
            identity,
        },
    });

    assert.equal(res.status, 200, `rotate: ${res.status} ${JSON.stringify(res.body)}`);
    return { retired: before.body.publicKey, installed: fresh.publicKeyB64 };
}

test('rotating twice keeps BOTH old keys, oldest first, with the current one separate', async () => {
    await ensureServer();

    const bob = await session('bob');
    const original = (await srv.call('GET', '/api/me/identity-key', { token: bob.token })).body.publicKey;

    const first = await rotate(bob);
    assert.equal(first.retired, original, 'rotation #1 must retire the original key');

    const second = await rotate(bob);
    assert.equal(second.retired, first.installed, 'rotation #2 must retire what rotation #1 installed');

    const seen = await srv.call('GET', `/api/me/identity-key-history/${bob.id}`, { token: bob.token });
    assert.equal(seen.status, 200, `own history: ${seen.status} ${JSON.stringify(seen.body)}`);

    assert.equal(seen.body.current.publicKey, second.installed, 'current must be the newest key');
    assert.equal(seen.body.current.retiredAt, null, 'the current key is not retired');

    assert.deepEqual(
        seen.body.history.map((k) => k.publicKey),
        [original, first.installed],
        'history must hold both retired keys, oldest first'
    );

    for (const k of [seen.body.current, ...seen.body.history]) {
        assert.equal(k.fingerprint, fingerprint(k.publicKey),
            'fingerprint must be SHA-256 over the raw key bytes');
    }
    const fps = [seen.body.current, ...seen.body.history].map((k) => k.fingerprint);
    assert.equal(new Set(fps).size, fps.length, 'fingerprints must be distinct');

    const retiredAts = seen.body.history.map((k) => k.retiredAt);
    assert.ok(retiredAts.every(Boolean), 'every archived key has a retirement time');
    assert.deepEqual([...retiredAts].sort(), retiredAts, 'history must be ordered oldest retired first');

    // The rotation log itself must be untouched by all of that reading.
    const direct = await srv.call('GET', `/api/me/identity-key-history/${bob.id}`, { token: bob.token });
    assert.deepEqual(direct.body, seen.body, 'reads must be side-effect free');
});

// ---------------------------------------------------------- authorization

test('a user who exists but has NO identity key answers the same 404 as a user who does not exist', async () => {
    await ensureServer();

    // carol has an active account and no identity_keys row: the "exists but has
    // no key" case.
    const carol = await session('carol', { withIdentity: false });

    const herKey = await srv.call('GET', '/api/me/identity-key', { token: carol.token });
    assert.equal(herKey.status, 200, `carol must have a session: ${herKey.status}`);
    assert.equal(herKey.body.exists, false, 'carol must genuinely have no identity key');

    // Carol asks for her OWN history. She IS a contact of herself, so the
    // authorization check passes and the failure is the missing key - which must
    // still be the generic 404, not a 200 with an empty list and not a 500.
    const own = await srv.call('GET', `/api/me/identity-key-history/${carol.id}`, { token: carol.token });
    assert.equal(own.status, 404, `a user with no identity key must be 404, got ${own.status}`);
    assert.equal(own.body.error, 'Not found', 'and it must be the generic body');

    // And a contact of hers asking about her gets the identical body, so the
    // caller cannot tell "no key" from "no such user" from "not your contact".
    const bob = await session('bob');
    const dmed = await srv.call('POST', '/api/dm/messages', {
        token: bob.token,
        body: { recipient_id: carol.id, content: ANY_DM_ENVELOPE },
    });
    assert.ok(dmed.status === 200 || dmed.status === 201, `dm to carol: ${dmed.status}`);

    const asContact = await srv.call('GET', `/api/me/identity-key-history/${carol.id}`, { token: bob.token });
    const nobody = await srv.call('GET', '/api/me/identity-key-history/999999', { token: bob.token });

    assert.equal(asContact.status, 404, `a keyless user must be 404, got ${asContact.status}`);
    assert.deepEqual(asContact.body, nobody.body,
        '"that user has no identity key" must be indistinguishable from "no such user"');
});

test('a DM contact may read it; a stranger may not, and cannot tell "no" from "does not exist"', async () => {
    await ensureServer();

    const bob = await session('bob');
    const bobId = bob.id;
    const alice = await session('alice');   // DM contact
    const dave = await session('dave');     // no contact with bob

    const dm = await srv.call('POST', '/api/dm/messages', {
        token: alice.token,
        body: { recipient_id: bobId, content: ANY_DM_ENVELOPE },
    });
    assert.ok(dm.status === 200 || dm.status === 201, `dm send: ${dm.status} ${JSON.stringify(dm.body)}`);

    const asContact = await srv.call('GET', `/api/me/identity-key-history/${bobId}`, { token: alice.token });
    assert.equal(asContact.status, 200,
        `a DM contact must be allowed: ${asContact.status} ${JSON.stringify(asContact.body)}`);
    assert.ok(asContact.body.current.publicKey, 'the contact sees the current key');

    const asStranger = await srv.call('GET', `/api/me/identity-key-history/${bobId}`, { token: dave.token });
    const nobody = await srv.call('GET', '/api/me/identity-key-history/999999', { token: dave.token });

    assert.equal(asStranger.status, 404, `a stranger must be refused: ${asStranger.status}`);
    assert.deepEqual(asStranger.body, nobody.body,
        'the "not a contact" answer must be indistinguishable from "no such user"');

    const leaked = JSON.stringify(asStranger.body);
    for (const key of [asContact.body.current.publicKey, ...asContact.body.history.map((k) => k.publicKey)]) {
        assert.ok(!leaked.includes(key), 'no key may leak to a stranger');
    }

    const anon = await srv.call('GET', `/api/me/identity-key-history/${bobId}`);
    assert.equal(anon.status, 401, `unauthenticated must be refused: ${anon.status}`);

    for (const bad of ['abc', '0', '-1', '1.5']) {
        const r = await srv.call('GET', `/api/me/identity-key-history/${bad}`, { token: alice.token });
        assert.equal(r.status, 400, `id ${bad} must be a 400, got ${r.status}`);
    }
});

test('a shared-group member with no DM still gets the history', async () => {
    await ensureServer();

    const bob = await session('bob');
    const bobId = bob.id;
    const frank = await session('frank');

    // No DM between frank and bob at this point.
    const before = await srv.call('GET', `/api/me/identity-key-history/${bobId}`, { token: frank.token });
    assert.equal(before.status, 404, 'frank is a stranger until they share a group');

    const created = await srv.call('POST', '/api/groups', {
        token: frank.token,
        headers: { 'X-Wire-Group-Proto': String(GROUP_PROTOCOL_MIN) },
        body: { name: 'KeyHistoryTest' },
    });
    assert.equal(created.status, 201, `create group: ${created.status} ${JSON.stringify(created.body)}`);
    const groupId = created.body.id ?? created.body.group?.id;

    // Add bob. Read the members endpoint to find the shape rather than assume it.
    const added = await srv.call('POST', `/api/groups/${groupId}/members`, {
        token: frank.token,
        headers: { 'X-Wire-Group-Proto': String(GROUP_PROTOCOL_MIN) },
        body: { user_id: bobId },
    });
    assert.ok(added.status === 200 || added.status === 201,
        `add member: ${added.status} ${JSON.stringify(added.body)}`);

    const after = await srv.call('GET', `/api/me/identity-key-history/${bobId}`, { token: frank.token });
    assert.equal(after.status, 200,
        `a shared-group member must be allowed: ${after.status} ${JSON.stringify(after.body)}`);
    assert.ok(after.body.current.publicKey, 'the group member sees the current key');
});
