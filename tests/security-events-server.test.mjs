// tests/security-events-server.test.mjs
//
// Roadmap 11.3 server side: the account holder's own security-event log
// (table `user_security_events`, services/securityEvents.service.js,
// GET /api/me/security-events) on the REAL server with a fresh throwaway
// database.
//
// Covered here:
//   * the read endpoint: auth required, own rows only, exact shape, no
//     write path, rate limiter;
//   * every allowlisted kind is recorded by the action that owns it
//     (recovery-key set/replace/remove, password change, identity rotation);
//   * an action that fails or rolls back leaves NO event (same-transaction
//     atomicity, both directions: the action rolls back when the event write
//     fails, and the event disappears when the action fails);
//   * the allowlist and the schema CHECK reject unknown / malformed kinds;
//   * the per-kind cap keeps the newest 20 and one kind cannot evict
//     another; reads are capped; rows cascade away with the user;
//   * no IP / user agent / free text is stored, and `created_at` is the
//     server's effective-clock timestamp (same value the action used).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { Database, assertFixtureUntouched, cleanupTmp, tmpDir, openRaw, columns } from './credentials/_fixture.mjs';
import { bootServer, cred } from './credentials/_server.mjs';
import { scheme3Credentials, scheme3Identity, KDF_ITERATIONS, IDENTITY_KDF_NAME } from './helpers/scheme3.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const securityEvents = require(path.join(ROOT, 'services/securityEvents.service.js'));

let srv, dbPath, workDir, registerCount = 0;

before(async () => {
    workDir = tmpDir();
    dbPath = path.join(workDir, 'fresh.db');
    srv = await bootServer(dbPath, workDir);
});

// The register endpoint allows 5 registrations per IP per 15 minutes per
// server process (middleware/rateLimiter.js:registerRateLimiter); reboot on
// the SAME database to reset the in-memory counters.
async function maybeRebootForRegister() {
    if (registerCount < 4) return;
    await srv.stop();
    srv = await bootServer(dbPath, workDir);
    registerCount = 0;
}

async function registerCounted(call) {
    await maybeRebootForRegister();
    registerCount++;
    return call();
}

after(async () => { await srv?.stop(); cleanupTmp(); assertFixtureUntouched(); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function dbRead(sql, ...params) {
    const d = new Database(dbPath, { readonly: true });
    try { return d.prepare(sql).get(...params); } finally { d.close(); }
}
function dbAll(sql, ...params) {
    const d = new Database(dbPath, { readonly: true });
    try { return d.prepare(sql).all(...params); } finally { d.close(); }
}
function dbWrite(fn) {
    const d = openRaw(dbPath);
    try { return fn(d); } finally { d.close(); }
}

async function makeIdentityMaterial() {
    const pair = await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']);
    return {
        pkcs8B64: Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64'),
        publicKeyB64: Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString('base64'),
    };
}

async function makeUser(username) {
    const password = `${username}-password-1`;
    const c = scheme3Credentials(password);
    const salt = c.salt;
    const { authKey } = c;
    const reg = await registerCounted(() => srv.call('POST', '/api/auth/register', {
        body: { username, email: `${username}@x.invalid`, auth_key: authKey, kdf_salt: salt, kdf_iterations: KDF_ITERATIONS },
    }));
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    const login = await srv.call('POST', '/api/auth/login', { body: { username, auth_key: authKey } });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    const session = {
        username, password, salt, authKey,
        token: login.body.token,
        userId: dbRead('SELECT id FROM users WHERE username = ?', username).id,
        publicKeyB64: null, pkcs8B64: null,
    };
    const m = await makeIdentityMaterial();
    session.pkcs8B64 = m.pkcs8B64;
    session.publicKeyB64 = m.publicKeyB64;
    const identity = scheme3Identity(m.pkcs8B64, m.publicKeyB64, password, IDENTITY_KDF_NAME, null, salt);
    const put = await srv.call('PUT', '/api/me/identity-key', { token: session.token, body: identity });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    return session;
}

function recoveryPutBody(session, overrides = {}) {
    return {
        current_auth_key: session.authKey,
        recovery_auth_key: crypto.randomBytes(32).toString('base64'),
        record: {
            version: 1,
            iv: crypto.randomBytes(12).toString('base64'),
            ciphertext: crypto.randomBytes(77).toString('base64'),
        },
        identity_public_key: session.publicKeyB64,
        ...overrides,
    };
}

async function rotateUser(session) {
    const fresh = await makeIdentityMaterial();
    const ident = await srv.call('GET', '/api/me/identity-key', { token: session.token });
    const identity = scheme3Identity(fresh.pkcs8B64, fresh.publicKeyB64, session.password, IDENTITY_KDF_NAME, null, session.salt);
    return srv.call('POST', '/api/me/identity-key/rotate', {
        token: session.token,
        body: {
            current_auth_key: session.authKey,
            expected_public_key: ident.body.publicKey,
            expected_updated_at: ident.body.updatedAt,
            identity,
        },
    });
}

async function getEvents(session) {
    const res = await srv.call('GET', '/api/me/security-events', { token: session.token });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.events;
}

/** Build a scheme-3 PUT /me/password body (with an identity re-wrap). */
function pwBody(session, newPassword) {
    const c = scheme3Credentials(newPassword);
    return {
        current_auth_key: session.authKey,
        new_auth_key: c.authKey,
        new_kdf_salt: c.salt,
        new_kdf_iterations: KDF_ITERATIONS,
        identity: scheme3Identity(session.pkcs8B64, session.publicKeyB64, newPassword, IDENTITY_KDF_NAME, null, c.salt),
    };
}

/* ------------------------------------------------------------ read endpoint */

test('security events: the read endpoint requires auth, returns own rows and nothing else', async () => {
    const a = await makeUser('se-shape-a');
    const b = await makeUser('se-shape-b');

    // No events yet.
    assert.deepEqual(await getEvents(a), []);
    assert.deepEqual(await getEvents(b), []);

    const put = await srv.call('PUT', '/api/me/recovery-key', { token: a.token, body: recoveryPutBody(a) });
    assert.equal(put.status, 200, JSON.stringify(put.body));

    const eventsA = await getEvents(a);
    assert.equal(eventsA.length, 1);
    assert.deepEqual(Object.keys(eventsA[0]).sort(), ['createdAt', 'kind']);
    assert.equal(eventsA[0].kind, 'recovery_key_set');

    // The record's own created_at and the event's createdAt come from the
    // same effective-clock timestamp (one action, one transaction).
    const row = dbRead('SELECT created_at FROM recovery_keys WHERE user_id = ?', a.userId);
    assert.equal(eventsA[0].createdAt, row.created_at);
    assert.match(eventsA[0].createdAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

    // Own rows only: B sees nothing of A's activity.
    assert.deepEqual(await getEvents(b), []);

    // No unauthenticated read, and no write path at all.
    assert.equal((await srv.call('GET', '/api/me/security-events')).status, 401);
    assert.equal((await srv.call('POST', '/api/me/security-events', {
        token: a.token, body: { kind: 'recovered' },
    })).status, 404);
    assert.equal((await srv.call('PUT', '/api/me/security-events', {
        token: a.token, body: { kind: 'recovered' },
    })).status, 404);

    // A failed authenticated mutation records nothing.
    const bad = await srv.call('PUT', '/api/me/recovery-key', {
        token: a.token,
        body: recoveryPutBody(a, { current_auth_key: crypto.randomBytes(32).toString('base64url') }),
    });
    assert.ok([401, 403].includes(bad.status), JSON.stringify(bad.body));
    assert.deepEqual((await getEvents(a)).map((e) => e.kind), ['recovery_key_set']);
});

/* ------------------------------------------------------------ every kind */

test('security events: set/replace/remove are each recorded, a no-op remove is not', async () => {
    const s = await makeUser('se-kinds-rk');
    assert.equal((await srv.call('PUT', '/api/me/recovery-key', { token: s.token, body: recoveryPutBody(s) })).status, 200);
    assert.equal((await srv.call('PUT', '/api/me/recovery-key', { token: s.token, body: recoveryPutBody(s) })).status, 200);
    assert.equal((await srv.call('DELETE', '/api/me/recovery-key', { token: s.token, body: { current_auth_key: s.authKey } })).status, 200);
    assert.equal((await srv.call('DELETE', '/api/me/recovery-key', { token: s.token, body: { current_auth_key: s.authKey } })).status, 200);

    assert.deepEqual(
        (await getEvents(s)).map((e) => e.kind),
        ['recovery_key_removed', 'recovery_key_replaced', 'recovery_key_set'],
    );
});

test('security events: password change is recorded, a wrong current password is not', async () => {
    const s = await makeUser('se-kinds-pw');

    const wrong = await srv.call('PUT', '/api/me/password', {
        token: s.token,
        body: {
            current_auth_key: crypto.randomBytes(32).toString('base64url'),
            new_auth_key: crypto.randomBytes(32).toString('base64url'),
            new_kdf_salt: cred.newKdfSalt(),
            new_kdf_iterations: cred.KDF_ITERATIONS,
        },
    });
    assert.ok(wrong.status >= 400, JSON.stringify(wrong.body));
    assert.deepEqual(await getEvents(s), []);

    const body = pwBody(s, 'se-kinds-pw-new-password');
    const changed = await srv.call('PUT', '/api/me/password', { token: s.token, body });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.deepEqual(
        (await getEvents({ token: changed.body.token })).map((e) => e.kind),
        ['password_changed'],
    );
});

test('security events: identity rotation is recorded in its transaction', async () => {
    const s = await makeUser('se-kinds-rotate');
    const rotated = await rotateUser(s);
    assert.equal(rotated.status, 200, JSON.stringify(rotated.body));
    assert.deepEqual((await getEvents(s)).map((e) => e.kind), ['identity_rotated']);
});

/* ------------------------------------------------------------ atomicity */

test('security events: a rolled-back rotation leaves no identity_rotated event', async () => {
    const s = await makeUser('se-atomic-rotate');

    // Fail the rotation's INSERT, which runs AFTER the identity UPDATE,
    // the recovery DELETE and the event INSERT in the same transaction.
    dbWrite((d) => d.exec(`
        CREATE TRIGGER se_inject_rotation_fail
        BEFORE INSERT ON identity_key_rotations
        BEGIN SELECT RAISE(ABORT, 'injected rotation failure'); END;
    `));
    try {
        const rotated = await rotateUser(s);
        assert.equal(rotated.status, 500, JSON.stringify(rotated.body));
    } finally {
        dbWrite((d) => d.exec('DROP TRIGGER IF EXISTS se_inject_rotation_fail'));
    }

    assert.equal(
        dbRead('SELECT public_key FROM identity_keys WHERE user_id = ?', s.userId).public_key,
        s.publicKeyB64,
        'identity must be unchanged after rollback',
    );
    assert.deepEqual(await getEvents(s), [], 'the event must roll back with the action');
});

test('security events: if the event write fails the action itself rolls back', async () => {
    const s = await makeUser('se-atomic-pw');
    const hashBefore = dbRead('SELECT password_hash FROM users WHERE id = ?', s.userId).password_hash;

    dbWrite((d) => d.exec(`
        CREATE TRIGGER se_inject_event_fail
        BEFORE INSERT ON user_security_events
        WHEN NEW.kind = 'password_changed'
        BEGIN SELECT RAISE(ABORT, 'injected event failure'); END;
    `));
    try {
        const body = pwBody(s, 'se-atomic-pw-new-password');
        const changed = await srv.call('PUT', '/api/me/password', { token: s.token, body });
        assert.equal(changed.status, 500, JSON.stringify(changed.body));
    } finally {
        dbWrite((d) => d.exec('DROP TRIGGER IF EXISTS se_inject_event_fail'));
    }

    assert.equal(
        dbRead('SELECT password_hash FROM users WHERE id = ?', s.userId).password_hash,
        hashBefore,
        'the password change must roll back with the event',
    );
    assert.deepEqual(await getEvents(s), []);

    // And with the fault gone the same change succeeds and records it.
    const body = pwBody(s, 'se-atomic-pw-new-password-2');
    const changed = await srv.call('PUT', '/api/me/password', { token: s.token, body });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.deepEqual(
        (await getEvents({ token: changed.body.token })).map((e) => e.kind),
        ['password_changed'],
    );
});

/* ------------------------------------------------------------ allowlist + schema */

test('security events: the service allowlist rejects unknown and malformed kinds', async () => {
    for (const kind of ['', 'evil', 'Recovered', 'recovered ', 'a'.repeat(41), 'recovered\n', 42, null, undefined]) {
        assert.equal(securityEvents.isKnownSecurityEventKind(kind), false, `must reject ${JSON.stringify(kind)}`);
        // Unknown kind throws BEFORE any DB access (no db needed here).
        assert.throws(() => securityEvents.recordSecurityEvent(null, 1, kind));
    }
    for (const kind of securityEvents.SECURITY_EVENT_KINDS) {
        assert.equal(securityEvents.isKnownSecurityEventKind(kind), true, kind);
        assert.equal(securityEvents.isShapeValidSecurityEventKind(kind), true, kind);
        assert.ok(kind.length <= securityEvents.SECURITY_EVENT_KIND_MAX_LENGTH);
    }

    // The table carries exactly the four columns the service writes: no IP,
    // no user agent, no free text.
    const d = openRaw(dbPath);
    try {
        assert.deepEqual(columns(d, 'user_security_events'), ['id', 'user_id', 'kind', 'created_at']);
        // The schema CHECK rejects malformed kinds even for a raw INSERT.
        const uid = dbRead('SELECT id FROM users LIMIT 1').id;
        for (const bad of ['', 'Recovered', 'with space', 'x'.repeat(41), 'trailing\n']) {
            assert.throws(
                () => d.prepare('INSERT INTO user_security_events (user_id, kind, created_at) VALUES (?, ?, ?)')
                    .run(uid, bad, '2026-01-01 00:00:00'),
                /CHECK|constraint/i,
                `schema must reject ${JSON.stringify(bad)}`,
            );
        }
    } finally {
        d.close();
    }
});

/* ------------------------------------------------------------ cap + limit + cascade */

test('security events: the per-kind cap keeps the newest 20 and cannot evict another kind', async () => {
    const s = await makeUser('se-cap');
    const d = openRaw(dbPath);
    try {
        for (let i = 0; i < 25; i++) {
            securityEvents.recordSecurityEvent(d, s.userId, 'password_changed');
            const n = d.prepare('SELECT COUNT(*) AS n FROM user_security_events WHERE user_id = ? AND kind = ?')
                .get(s.userId, 'password_changed').n;
            assert.equal(n, Math.min(i + 1, securityEvents.SECURITY_EVENT_CAP_PER_KIND), `after insert ${i + 1}`);
        }
        for (let i = 0; i < 3; i++) {
            securityEvents.recordSecurityEvent(d, s.userId, 'recovery_key_removed');
        }
    } finally {
        d.close();
    }

    assert.equal(
        dbRead('SELECT COUNT(*) AS n FROM user_security_events WHERE user_id = ? AND kind = ?', s.userId, 'password_changed').n,
        securityEvents.SECURITY_EVENT_CAP_PER_KIND,
    );
    assert.equal(
        dbRead('SELECT COUNT(*) AS n FROM user_security_events WHERE user_id = ? AND kind = ?', s.userId, 'recovery_key_removed').n,
        3,
        'flooding one kind must not evict another',
    );
    const kinds = (await getEvents(s)).map((e) => e.kind);
    assert.equal(kinds.filter((k) => k === 'password_changed').length, securityEvents.SECURITY_EVENT_CAP_PER_KIND);
    assert.equal(kinds[0], 'recovery_key_removed', 'newest first');
});

test('security events: the read is capped at the read limit', async () => {
    const s = await makeUser('se-readcap');
    const d = openRaw(dbPath);
    try {
        // Per-kind cap is 20, so the account can hold up to 7 kinds x 20 =
        // 140 rows; write 60 across three kinds so the read limit (50) can
        // actually bite.
        const kinds = ['password_changed', 'identity_rotated', 'recovery_key_set'];
        for (let i = 0; i < 60; i++) {
            securityEvents.recordSecurityEvent(
                d, s.userId, kinds[i % kinds.length],
                `2026-01-01 00:00:${String(i % 60).padStart(2, '0')}`,
            );
        }
    } finally {
        d.close();
    }
    const events = await getEvents(s);
    assert.equal(events.length, securityEvents.SECURITY_EVENT_READ_LIMIT);
});

test('security events: rows cascade away with the user', async () => {
    const s = await makeUser('se-cascade');
    dbWrite((d) => securityEvents.recordSecurityEvent(d, s.userId, 'password_changed'));
    assert.equal(dbRead('SELECT COUNT(*) AS n FROM user_security_events WHERE user_id = ?', s.userId).n, 1);
    dbWrite((d) => d.prepare('DELETE FROM users WHERE id = ?').run(s.userId));
    assert.equal(dbRead('SELECT COUNT(*) AS n FROM user_security_events WHERE user_id = ?', s.userId).n, 0);
});

/* ------------------------------------------------------------ limiter */

test('security events: the read endpoint has its own rate limiter', async () => {
    const s = await makeUser('se-limited');
    let last = null;
    for (let i = 0; i < 121; i++) {
        last = await srv.call('GET', '/api/me/security-events', { token: s.token });
        if (last.status === 429) break;
    }
    assert.equal(last.status, 429, 'the limiter must engage within its budget');
});
