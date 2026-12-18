// tests/recovery-login-server.test.mjs
//
// Roadmap 11.3 server side: the UNAUTHENTICATED Recovery Key recovery login
// on the REAL server with a throwaway database:
//   POST /api/auth/recovery/start
//   POST /api/auth/recovery/verify-2fa
//   POST /api/auth/recovery/complete
//
// Covered here: the one-generic-401 rule for unknown user / no record / wrong
// key, malformed requests, the no-second-factor happy path (password + identity
// re-wrap together, old password/token dead, Recovery Key spent), ticket
// single-use + expiry, salt-reuse refusal that does not consume the ticket,
// a Replace during the flow (CAS keeps the newer record), the public-key
// refusal, TOTP second factor including the SEPARATE recovery guard namespace
// (recovery lockout must not lock login, login lockout must not block
// recovery), recovery codes as second factor, Email 2FA delivery + binding +
// fail-closed with email off, a second start replacing the old ticket, the
// account cascade, and the dedicated rate limiter.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { Database, assertFixtureUntouched, cleanupTmp, tmpDir, openRaw } from './credentials/_fixture.mjs';
import { bootServer, cred } from './credentials/_server.mjs';
import { scheme3Credentials, scheme3Identity, unwrapScheme3Identity, KDF_ITERATIONS, IDENTITY_KDF_NAME } from './helpers/scheme3.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const totp = require(path.join(ROOT, 'services/totp.service.js'));

const EMAIL_2FA_SECRET = 'e'.repeat(32);

let srv, dbPath, workDir, registerCount = 0;

before(async () => {
    workDir = tmpDir();
    dbPath = path.join(workDir, 'fresh.db');
    srv = await bootServer(dbPath, workDir);
});

after(async () => { await srv?.stop(); cleanupTmp(); assertFixtureUntouched(); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Every limiter is an in-process Map, and this file makes far more than one
// limiter budget of calls. Rebooting on the SAME database (never on the
// committed fixture) resets them without losing accounts, recovery records or
// in-flight tickets.
async function reboot(extraEnv = {}) {
    await srv.stop();
    srv = await bootServer(dbPath, workDir, extraEnv);
    registerCount = 0;
}

// Moves the server's effective clock to `lastSeenMs` (the persisted
// server_clock anchor), then boots again. Used only by the 30-minute ticket
// expiry test; the caller restores it to the raw clock afterwards.
async function setServerClock(lastSeenMs) {
    await srv.stop();
    const stamp = new Date(lastSeenMs).toISOString().slice(0, 19).replace('T', ' ');
    dbWrite((d) => d.prepare(`
        INSERT INTO server_clock (id, last_seen, updated_at) VALUES (1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen, updated_at = excluded.updated_at
    `).run(lastSeenMs, stamp));
    srv = await bootServer(dbPath, workDir);
    registerCount = 0;
}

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

// The register endpoint allows 5 registrations per IP per 15 minutes per
// server process; reboot before going over that, like the 11.2 tests do.
async function makeUser(username) {
    if (registerCount >= 4) await reboot();
    registerCount++;
    const password = `${username}-password-1`;
    const c = scheme3Credentials(password);
    const salt = c.salt;
    const { authKey } = c;
    const reg = await srv.call('POST', '/api/auth/register', {
        body: { username, email: `${username}@x.invalid`, auth_key: authKey, kdf_salt: salt, kdf_iterations: KDF_ITERATIONS },
    });
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    const login = await srv.call('POST', '/api/auth/login', { body: { username, auth_key: authKey } });
    assert.equal(login.status, 200, JSON.stringify(login.body));

    const m = await makeIdentityMaterial();
    const identity = scheme3Identity(m.pkcs8B64, m.publicKeyB64, password, IDENTITY_KDF_NAME, null, salt);
    const put = await srv.call('PUT', '/api/me/identity-key', { token: login.body.token, body: identity });
    assert.equal(put.status, 200, JSON.stringify(put.body));

    return {
        username, password, salt, authKey,
        token: login.body.token,
        userId: dbRead('SELECT id FROM users WHERE username = ?', username).id,
        pkcs8B64: m.pkcs8B64,
        publicKeyB64: m.publicKeyB64,
    };
}

// Enrols a random Recovery Key (fake opaque record: the server cannot and
// must not interpret it) and returns the key text the flow needs.
async function enrolRecovery(session) {
    const recoveryKey = crypto.randomBytes(32).toString('base64');
    const put = await srv.call('PUT', '/api/me/recovery-key', {
        token: session.token,
        body: {
            current_auth_key: session.authKey,
            recovery_auth_key: recoveryKey,
            record: {
                version: 1,
                iv: crypto.randomBytes(12).toString('base64'),
                ciphertext: crypto.randomBytes(77).toString('base64'),
            },
            identity_public_key: session.publicKeyB64,
        },
    });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    return recoveryKey;
}

async function makeRecoverableUser(username, { totp: withTotp = false } = {}) {
    const session = await makeUser(username);
    session.recoveryKey = await enrolRecovery(session);
    if (withTotp) session.totp = await enableTotp(session);
    return session;
}

function start(session, key = session.recoveryKey) {
    return srv.call('POST', '/api/auth/recovery/start', {
        body: { username: session.username, recovery_auth_key: key },
    });
}

async function freshCode(secretBytes, usedStepRef) {
    for (let i = 0; i < 200; i++) {
        const s = totp.totpStepAt(Date.now());
        if (s > usedStepRef.value) {
            usedStepRef.value = s;
            return totp.hotpCode(secretBytes, s);
        }
        await sleep(250);
    }
    throw new Error('timed out waiting for next TOTP step');
}

async function enableTotp(session) {
    const begin = await srv.call('POST', '/api/settings/2fa/totp/enable', {
        token: session.token, body: { current_auth_key: session.authKey },
    });
    assert.equal(begin.status, 200, JSON.stringify(begin.body));
    const secretBytes = totp.base32Decode(begin.body.secretBase32);
    const usedStep = { value: totp.totpStepAt(Date.now()) };
    const confirm = await srv.call('POST', '/api/settings/2fa/totp/confirm', {
        token: session.token, body: { code: totp.totpCode(secretBytes, Date.now()) },
    });
    assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
    return { secretBytes, usedStep, recoveryCodes: confirm.body.recoveryCodes };
}

function identityRowAsWrapper(userId) {
    const row = dbRead(
        'SELECT encrypted_private_key, kdf, kdf_params, salt, iv, version FROM identity_keys WHERE user_id = ?',
        userId
    );
    return {
        encryptedPrivateKey: row.encrypted_private_key,
        kdf: row.kdf,
        kdfParams: JSON.parse(row.kdf_params),
        salt: row.salt,
        iv: row.iv,
        version: row.version,
    };
}

// The client-side half of step 3: a brand-new password + salt, and the SAME
// identity private key re-wrapped under the new wrap key, plus the new
// Recovery Key record that atomically replaces the consumed one (roadmap
// 11.4). `opts` lets a test omit or corrupt the new_recovery_key.
function makeNewRecoveryKey(identityPublicKey, overrides = {}) {
    return {
        recovery_auth_key: overrides.recovery_auth_key || crypto.randomBytes(32).toString('base64'),
        record: overrides.record || {
            version: 1,
            iv: crypto.randomBytes(12).toString('base64'),
            ciphertext: crypto.randomBytes(77).toString('base64'),
        },
        identity_public_key: overrides.identity_public_key || identityPublicKey,
    };
}

function completeBody(session, ticket, newPassword = `${session.username}-new-password-1`, opts = {}) {
    const c = scheme3Credentials(newPassword);
    const newSalt = c.salt;
    const identity = scheme3Identity(session.pkcs8B64, session.publicKeyB64, newPassword, IDENTITY_KDF_NAME, null, newSalt);
    const body = {
        ticket,
        new_auth_key: c.authKey,
        new_kdf_salt: newSalt,
        new_kdf_iterations: KDF_ITERATIONS,
        identity,
    };
    if (opts.new_recovery_key !== undefined) {
        if (opts.new_recovery_key !== null) body.new_recovery_key = opts.new_recovery_key;
    } else {
        body.new_recovery_key = makeNewRecoveryKey(session.publicKeyB64);
    }
    return {
        newPassword,
        newSalt,
        body,
    };
}

/* --------------------------------------------------- one generic failure */

test('recovery login: unknown user, no record and a wrong key are one identical generic 401', async () => {
    await reboot();
    const withRecord = await makeRecoverableUser('rl-generic-a');
    const withoutRecord = await makeUser('rl-generic-b');

    const unknown = await srv.call('POST', '/api/auth/recovery/start', {
        body: { username: 'rl-nobody-here', recovery_auth_key: withRecord.recoveryKey },
    });
    const noRecord = await start(withoutRecord, withRecord.recoveryKey);
    const wrongKey = await start(withRecord, crypto.randomBytes(32).toString('base64'));

    for (const res of [unknown, noRecord, wrongKey]) {
        assert.equal(res.status, 401);
        assert.deepEqual(res.body, {
            error: 'Recovery failed. Check the username and the Recovery Key.',
            code: 'recovery_failed',
        });
    }
    // Same status and byte-identical body: the response cannot be used to
    // tell "no such account" from "no Recovery Key" from "wrong key".
    assert.equal(JSON.stringify(unknown.body), JSON.stringify(noRecord.body));
    assert.equal(JSON.stringify(noRecord.body), JSON.stringify(wrongKey.body));

    // A failed start never creates flow state and never touches the guard.
    assert.equal(dbRead('SELECT COUNT(*) AS n FROM recovery_attempts').n, 0);
    assert.equal(dbRead('SELECT COUNT(*) AS n FROM totp_login_guard').n, 0);
});

test('recovery login: malformed requests are 400 and never reveal account state', async () => {
    await reboot();
    const session = await makeRecoverableUser('rl-malformed');

    for (const body of [
        {},
        { username: '', recovery_auth_key: session.recoveryKey },
        { username: session.username },
        { username: session.username, recovery_auth_key: 'not-base64' },
        { username: session.username, recovery_auth_key: crypto.randomBytes(31).toString('base64') },
    ]) {
        const res = await srv.call('POST', '/api/auth/recovery/start', { body });
        assert.equal(res.status, 400);
        assert.deepEqual(res.body, { error: 'Invalid recovery request', code: 'invalid_request' });
    }
});

/* ------------------------------------------------------- no second factor */

test('recovery login: no second factor completes in one transaction and spends the key', async () => {
    await reboot();
    const session = await makeRecoverableUser('rl-happy');
    const rowBefore = dbRead('SELECT public_key, ciphertext FROM recovery_keys WHERE user_id = ?', session.userId);
    assert.ok(rowBefore);

    const began = await start(session);
    assert.equal(began.status, 200, JSON.stringify(began.body));
    assert.equal(began.body.status, 'ticket');
    assert.match(began.body.ticket, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(began.body.userId, session.userId);
    assert.equal(began.body.identityPublicKey, session.publicKeyB64);
    assert.deepEqual(Object.keys(began.body.record).sort(), ['ciphertext', 'iv', 'version']);
    assert.equal(began.body.record.version, 1);

    const ticketRow = dbRead('SELECT * FROM recovery_attempts WHERE user_id = ?', session.userId);
    assert.equal(ticketRow.challenge_hash, null);
    assert.equal(ticketRow.ticket_hash, crypto.createHash('sha256').update(began.body.ticket).digest('hex'));
    assert.ok(ticketRow.ticket_expires_at_ms > Date.now());
    assert.equal(ticketRow.recovery_auth_hash, dbRead('SELECT recovery_auth_hash FROM recovery_keys WHERE user_id = ?', session.userId).recovery_auth_hash);
    const oldHash = ticketRow.recovery_auth_hash;

    const completion = completeBody(session, began.body.ticket);
    const done = await srv.call('POST', '/api/auth/recovery/complete', { body: completion.body });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(done.body.id, session.userId);
    assert.equal(done.body.username, session.username);
    assert.equal(done.body.auth_scheme, 3);
    assert.ok(done.body.token, 'completion returns a session token');

    // The new token is a full session; the pre-recovery token is revoked.
    assert.equal((await srv.call('GET', '/api/me', { token: done.body.token })).status, 200);
    assert.equal((await srv.call('GET', '/api/me', { token: session.token })).status, 401);

    // Old password dead, new one works.
    assert.equal((await srv.call('POST', '/api/auth/login', { body: { username: session.username, auth_key: session.authKey } })).status, 401);
    const relogin = await srv.call('POST', '/api/auth/login', {
        body: { username: session.username, auth_key: completion.body.new_auth_key },
    });
    assert.equal(relogin.status, 200, JSON.stringify(relogin.body));

    // The identity is the SAME key pair, re-wrapped under the new password.
    const identity = identityRowAsWrapper(session.userId);
    assert.equal(unwrapScheme3Identity(identity, completion.newPassword), session.pkcs8B64);
    assert.equal(dbRead('SELECT public_key FROM identity_keys WHERE user_id = ?', session.userId).public_key, session.publicKeyB64);

    // The old recovery key is spent and the record now holds the NEW key:
    // the old key no longer starts a flow, the new one does.
    assert.equal((await start(session)).status, 401);
    const newKey = completion.body.new_recovery_key;
    const newRow = dbRead('SELECT * FROM recovery_keys WHERE user_id = ?', session.userId);
    assert.equal(newRow.recovery_auth_hash, crypto.createHash('sha256').update(Buffer.from(newKey.recovery_auth_key, 'base64')).digest('hex'));
    assert.notEqual(newRow.recovery_auth_hash, oldHash);
    assert.equal(newRow.public_key, session.publicKeyB64);
    assert.equal(newRow.ciphertext, newKey.record.ciphertext);
    assert.equal(dbRead('SELECT COUNT(*) AS n FROM recovery_attempts WHERE user_id = ?', session.userId).n, 0);
    assert.equal((await start(session, newKey.recovery_auth_key)).status, 200);

    // The recovery is in the account's own event log.
    const events = await srv.call('GET', '/api/me/security-events', { token: done.body.token });
    assert.equal(events.status, 200);
    assert.equal(events.body.events[0].kind, 'recovered');

    // Nothing secret appears in the server log.
    const log = srv.log();
    for (const secret of [session.recoveryKey, completion.body.new_auth_key, began.body.ticket, session.pkcs8B64]) {
        assert.ok(!log.includes(secret), 'the server log must not contain secrets');
    }
});

test('recovery login: a ticket is single-use', async () => {
    await reboot();
    const session = await makeRecoverableUser('rl-single');
    const began = await start(session);
    assert.equal(began.status, 200, JSON.stringify(began.body));

    const first = completeBody(session, began.body.ticket);
    assert.equal((await srv.call('POST', '/api/auth/recovery/complete', { body: first.body })).status, 200);

    const second = completeBody(session, began.body.ticket, 'rl-single-other-password-1');
    const replay = await srv.call('POST', '/api/auth/recovery/complete', { body: second.body });
    assert.equal(replay.status, 401);
    assert.deepEqual(replay.body, {
        error: 'This recovery has expired or was already used. Start again.',
        code: 'invalid_ticket',
    });
});

test('recovery login: a ticket past its expiry is refused', async () => {
    await reboot();
    const session = await makeRecoverableUser('rl-expired');
    const began = await start(session);
    assert.equal(began.status, 200, JSON.stringify(began.body));
    dbWrite((d) => d.prepare('UPDATE recovery_attempts SET ticket_expires_at_ms = 1 WHERE user_id = ?').run(session.userId));

    const completion = completeBody(session, began.body.ticket);
    const res = await srv.call('POST', '/api/auth/recovery/complete', { body: completion.body });
    assert.equal(res.status, 401);
    assert.equal(res.body.code, 'invalid_ticket');
    // Nothing changed.
    assert.equal(dbRead('SELECT COUNT(*) AS n FROM recovery_keys WHERE user_id = ?', session.userId).n, 1);
    assert.equal((await srv.call('POST', '/api/auth/login', { body: { username: session.username, auth_key: session.authKey } })).status, 200);
});

test('recovery login: a ticket lasts 30 minutes on the effective clock (valid at 29, expired at 31)', async () => {
    await reboot();
    const startedAt = Date.now();
    const a = await makeRecoverableUser('rl-ttl-a');
    const beganA = await start(a);
    assert.equal(beganA.status, 200, JSON.stringify(beganA.body));
    assert.equal(beganA.body.status, 'ticket');

    // Roadmap 11.4: the TTL is 30 minutes, not 10.
    const ttlMs = beganA.body.expiresAtMs - startedAt;
    assert.ok(
        ttlMs > 29 * 60 * 1000 && ttlMs <= 30 * 60 * 1000 + 5000,
        `ticket TTL must be 30 minutes, got ${ttlMs} ms`
    );

    // 29 minutes after issue the ticket is still valid.
    await setServerClock(beganA.body.expiresAtMs - 60_000);
    const completionA = completeBody(a, beganA.body.ticket);
    const doneA = await srv.call('POST', '/api/auth/recovery/complete', { body: completionA.body });
    assert.equal(doneA.status, 200, JSON.stringify(doneA.body));

    // A second ticket issued now; 31 minutes after its issue it is expired.
    const b = await makeRecoverableUser('rl-ttl-b');
    const beganB = await start(b);
    assert.equal(beganB.status, 200, JSON.stringify(beganB.body));
    await setServerClock(beganB.body.expiresAtMs + 60_000);
    const completionB = completeBody(b, beganB.body.ticket);
    const expiredB = await srv.call('POST', '/api/auth/recovery/complete', { body: completionB.body });
    assert.equal(expiredB.status, 401);
    assert.equal(expiredB.body.code, 'invalid_ticket');
    assert.equal(dbRead('SELECT COUNT(*) AS n FROM recovery_keys WHERE user_id = ?', b.userId).n, 1);
    assert.equal((await srv.call('POST', '/api/auth/login', { body: { username: b.username, auth_key: b.authKey } })).status, 200);

    // Restore the effective clock for any later test in this file.
    await setServerClock(Date.now());
});

/* --------------------------------------------------------- completion CAS */

test('recovery login: reusing the current salt is refused without consuming the ticket', async () => {
    await reboot();
    const session = await makeRecoverableUser('rl-salt');
    const began = await start(session);
    assert.equal(began.status, 200, JSON.stringify(began.body));

    // Build a *valid* wrapper under the CURRENT salt: the request is
    // well-formed, it is only the reused salt that must be refused.
    const newPassword = `${session.username}-salt-new-password-1`;
    const underCurrentSalt = scheme3Identity(session.pkcs8B64, session.publicKeyB64, newPassword, IDENTITY_KDF_NAME, null, session.salt);
    const reuse = {
        body: {
            ticket: began.body.ticket,
            new_auth_key: underCurrentSalt.authKey,
            new_kdf_salt: underCurrentSalt.salt,
            new_kdf_iterations: cred.KDF_ITERATIONS,
            identity: underCurrentSalt,
            new_recovery_key: makeNewRecoveryKey(session.publicKeyB64),
        },
    };
    const refused = await srv.call('POST', '/api/auth/recovery/complete', { body: reuse.body });
    assert.equal(refused.status, 400);
    assert.equal(refused.body.code, 'salt_reuse');

    // The ticket is still usable: the refusal rolled back cleanly.
    const retry = completeBody(session, began.body.ticket);
    const done = await srv.call('POST', '/api/auth/recovery/complete', { body: retry.body });
    assert.equal(done.status, 200, JSON.stringify(done.body));
});

test('recovery login: replacing the Recovery Key mid-flow keeps the newer record and refuses the stale ticket', async () => {
    await reboot();
    const session = await makeRecoverableUser('rl-replace');
    const began = await start(session);
    assert.equal(began.status, 200, JSON.stringify(began.body));

    const secondKey = crypto.randomBytes(32).toString('base64');
    const replace = await srv.call('PUT', '/api/me/recovery-key', {
        token: session.token,
        body: {
            current_auth_key: session.authKey,
            recovery_auth_key: secondKey,
            record: { version: 1, iv: crypto.randomBytes(12).toString('base64'), ciphertext: crypto.randomBytes(77).toString('base64') },
            identity_public_key: session.publicKeyB64,
        },
    });
    assert.equal(replace.status, 200, JSON.stringify(replace.body));
    const newerHash = dbRead('SELECT recovery_auth_hash FROM recovery_keys WHERE user_id = ?', session.userId).recovery_auth_hash;

    const completion = completeBody(session, began.body.ticket);
    const stale = await srv.call('POST', '/api/auth/recovery/complete', { body: completion.body });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'stale_ticket');

    // The NEWER Recovery Key is untouched and the newer flow can still start.
    const row = dbRead('SELECT recovery_auth_hash, ciphertext FROM recovery_keys WHERE user_id = ?', session.userId);
    assert.equal(row.recovery_auth_hash, newerHash);
    assert.equal(row.recovery_auth_hash, crypto.createHash('sha256').update(Buffer.from(secondKey, 'base64')).digest('hex'));
    assert.equal((await srv.call('POST', '/api/auth/login', { body: { username: session.username, auth_key: session.authKey } })).status, 200);
    assert.equal((await start(session, secondKey)).status, 200);
});

test('recovery login: the identity public key cannot be changed by recovery', async () => {
    await reboot();
    const session = await makeRecoverableUser('rl-pubkey');
    const began = await start(session);
    assert.equal(began.status, 200, JSON.stringify(began.body));

    const completion = completeBody(session, began.body.ticket);
    const withKey = {
        ...completion.body,
        identity: { ...completion.body.identity, publicKey: crypto.randomBytes(32).toString('base64') },
        identity_public_key: session.publicKeyB64,
    };
    const refused = await srv.call('POST', '/api/auth/recovery/complete', { body: withKey });
    assert.equal(refused.status, 400);
    assert.equal(refused.body.code, 'public_key_not_accepted');

    // Refused before consuming: the same ticket still completes.
    const done = await srv.call('POST', '/api/auth/recovery/complete', { body: completion.body });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal(dbRead('SELECT public_key FROM identity_keys WHERE user_id = ?', session.userId).public_key, session.publicKeyB64);
});

test('recovery login: new_recovery_key is required and malformed/reused/mismatched values are refused without consuming the ticket', async () => {
    await reboot();
    const session = await makeRecoverableUser('rl-newkey');
    const began = await start(session);
    assert.equal(began.status, 200, JSON.stringify(began.body));
    const before = dbRead('SELECT * FROM recovery_keys WHERE user_id = ?', session.userId);
    const userBefore = dbRead('SELECT password_hash, kdf_salt, token_version FROM users WHERE id = ?', session.userId);

    const oldHash = crypto.createHash('sha256').update(Buffer.from(session.recoveryKey, 'base64')).digest('hex');
    const validRecord = {
        version: 1,
        iv: crypto.randomBytes(12).toString('base64'),
        ciphertext: crypto.randomBytes(77).toString('base64'),
    };
    const cases = [
        {
            name: 'missing',
            newKey: null,
            status: 400,
            code: 'recovery_key_record_required',
        },
        {
            name: 'empty object',
            newKey: {},
            status: 400,
            code: 'invalid_request',
        },
        {
            name: 'malformed auth key',
            newKey: makeNewRecoveryKey(session.publicKeyB64, { recovery_auth_key: 'bad' }),
            status: 400,
            code: 'invalid_request',
        },
        {
            name: 'malformed record',
            newKey: makeNewRecoveryKey(session.publicKeyB64, { record: { version: 1, iv: 'bad', ciphertext: 'bad' } }),
            status: 400,
            code: 'invalid_request',
        },
        {
            name: 'malformed public key',
            newKey: makeNewRecoveryKey(session.publicKeyB64, { identity_public_key: 'bad' }),
            status: 400,
            code: 'invalid_request',
        },
        {
            name: 'public key mismatch',
            newKey: makeNewRecoveryKey(crypto.randomBytes(32).toString('base64')),
            status: 409,
            code: 'public_key_mismatch',
        },
        {
            name: 'reused spent key',
            newKey: makeNewRecoveryKey(session.publicKeyB64, {
                recovery_auth_key: session.recoveryKey,
                record: validRecord,
            }),
            status: 400,
            code: 'recovery_key_reuse',
        },
    ];

    for (const c of cases) {
        const completion = completeBody(session, began.body.ticket, undefined, {
            new_recovery_key: c.newKey,
        });
        const res = await srv.call('POST', '/api/auth/recovery/complete', { body: completion.body });
        assert.equal(res.status, c.status, `${c.name}: ${JSON.stringify(res.body)}`);
        assert.equal(res.body.code, c.code, c.name);

        // None of the refusals may change the account, the record or the ticket.
        const row = dbRead('SELECT * FROM recovery_keys WHERE user_id = ?', session.userId);
        assert.equal(row.recovery_auth_hash, before.recovery_auth_hash, `${c.name}: record hash unchanged`);
        assert.equal(row.ciphertext, before.ciphertext, `${c.name}: record bytes unchanged`);
        assert.equal(row.public_key, before.public_key, `${c.name}: record public key unchanged`);
        assert.deepEqual(
            dbRead('SELECT password_hash, kdf_salt, token_version FROM users WHERE id = ?', session.userId),
            userBefore,
            `${c.name}: credentials unchanged`
        );
        assert.equal(
            dbRead('SELECT ticket_used_at_ms FROM recovery_attempts WHERE user_id = ?', session.userId).ticket_used_at_ms,
            null,
            `${c.name}: ticket not consumed`
        );
        assert.equal(
            dbRead('SELECT recovery_auth_hash FROM recovery_keys WHERE user_id = ?', session.userId).recovery_auth_hash,
            oldHash,
            `${c.name}: old recovery key still valid`
        );
    }
    assert.equal(
        (await srv.call('POST', '/api/auth/login', { body: { username: session.username, auth_key: session.authKey } })).status,
        200,
        'old password still works after all refusals'
    );

    // The same ticket now completes with a valid new key.
    const valid = completeBody(session, began.body.ticket);
    const done = await srv.call('POST', '/api/auth/recovery/complete', { body: valid.body });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal((await start(session)).status, 401);
    assert.equal((await start(session, valid.body.new_recovery_key.recovery_auth_key)).status, 200);
});

test('recovery login: a failed replacement write rolls back password, wrapper, ticket and old record', async () => {
    await reboot();
    const session = await makeRecoverableUser('rl-rollback');
    const began = await start(session);
    assert.equal(began.status, 200, JSON.stringify(began.body));

    const rowBefore = dbRead('SELECT * FROM recovery_keys WHERE user_id = ?', session.userId);
    const identBefore = dbRead('SELECT * FROM identity_keys WHERE user_id = ?', session.userId);
    const userBefore = dbRead('SELECT password_hash, kdf_salt, token_version FROM users WHERE id = ?', session.userId);

    // Inject a failure at the recovery_keys replacement, the LAST write in
    // the completion transaction.
    dbWrite((d) => d.exec(`
        CREATE TRIGGER rk_inject_replace_fail
        BEFORE UPDATE ON recovery_keys
        BEGIN SELECT RAISE(ABORT, 'injected replacement failure'); END;
    `));
    let completion;
    try {
        completion = completeBody(session, began.body.ticket);
        const failed = await srv.call('POST', '/api/auth/recovery/complete', { body: completion.body });
        assert.equal(failed.status, 500, JSON.stringify(failed.body));
    } finally {
        dbWrite((d) => d.exec('DROP TRIGGER IF EXISTS rk_inject_replace_fail'));
    }

    // Everything the transaction touched must be exactly as before.
    const userAfter = dbRead('SELECT password_hash, kdf_salt, token_version FROM users WHERE id = ?', session.userId);
    assert.deepEqual(userAfter, userBefore, 'password/salt/token_version must roll back');
    assert.equal((await srv.call('POST', '/api/auth/login', { body: { username: session.username, auth_key: session.authKey } })).status, 200);
    assert.equal((await srv.call('POST', '/api/auth/login', { body: { username: session.username, auth_key: completion.body.new_auth_key } })).status, 401);
    assert.deepEqual(
        dbRead('SELECT * FROM identity_keys WHERE user_id = ?', session.userId),
        identBefore,
        'identity wrapper must roll back'
    );
    assert.deepEqual(
        dbRead('SELECT * FROM recovery_keys WHERE user_id = ?', session.userId),
        rowBefore,
        'old recovery record must survive untouched'
    );
    assert.equal(
        dbRead('SELECT ticket_used_at_ms FROM recovery_attempts WHERE user_id = ?', session.userId).ticket_used_at_ms,
        null,
        'ticket must survive the rollback'
    );
    assert.equal(
        dbRead("SELECT COUNT(*) AS n FROM user_security_events WHERE user_id = ? AND kind = 'recovered'", session.userId).n,
        0,
        'no recovered event on rollback'
    );
    // With the fault gone the SAME ticket completes and replaces the record.
    const retry = completeBody(session, began.body.ticket, completion.newPassword);
    const done = await srv.call('POST', '/api/auth/recovery/complete', { body: retry.body });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal((await start(session)).status, 401);
    assert.equal((await start(session, retry.body.new_recovery_key.recovery_auth_key)).status, 200);
});

/* -------------------------------------------------------- TOTP namespace */

test('recovery login: TOTP failures use the recovery guard, not the login guard', async () => {
    await reboot();
    const session = await makeRecoverableUser('rl-totp-fail', { totp: true });
    const began = await start(session);
    assert.equal(began.status, 200, JSON.stringify(began.body));
    assert.equal(began.body.status, 'second_factor_required');
    assert.equal(began.body.method, 'totp');

    // Before any failure the login guard is empty.
    assert.equal(dbRead('SELECT COUNT(*) AS n FROM totp_login_guard WHERE user_id = ?', session.userId).n, 0);

    for (let i = 0; i < 4; i++) {
        const res = await srv.call('POST', '/api/auth/recovery/verify-2fa', {
            body: { challengeId: began.body.challengeId, code: '000000' },
        });
        assert.equal(res.status, 401, `attempt ${i + 1} must be generic`);
        assert.equal(res.body.code, 'invalid_code');
    }

    // Fifth failure locks the RECOVERY namespace only...
    const locked = await srv.call('POST', '/api/auth/recovery/verify-2fa', {
        body: { challengeId: began.body.challengeId, code: '000000' },
    });
    assert.equal(locked.status, 429);
    assert.equal(locked.body.code, 'locked');

    const recoveryGuard = dbRead('SELECT * FROM recovery_attempts WHERE user_id = ?', session.userId);
    assert.equal(recoveryGuard.guard_fails, 5);
    assert.ok(recoveryGuard.guard_locked_until_ms > Date.now());
    // ...and never touches totp_login_guard.
    assert.equal(dbRead('SELECT COUNT(*) AS n FROM totp_login_guard WHERE user_id = ?', session.userId).n, 0);

    // A fresh start now reports the recovery lockout.
    assert.equal((await start(session)).status, 429);

    // Normal login is completely unaffected: password accepted, challenge
    // issued, and the correct TOTP code still logs in.
    const login = await srv.call('POST', '/api/auth/login', { body: { username: session.username, auth_key: session.authKey } });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    assert.equal(login.body.requiresTwoFactor, true);
    const code = await freshCode(session.totp.secretBytes, session.totp.usedStep);
    const verified = await srv.call('POST', '/api/auth/verify-2fa', {
        body: { userId: session.userId, challengeId: login.body.challengeId, code },
    });
    assert.equal(verified.status, 200, JSON.stringify(verified.body));
    assert.ok(verified.body.token);

    // The failed recovery second factors are all in the event log.
    const kinds = dbAll(
        'SELECT kind FROM user_security_events WHERE user_id = ? ORDER BY id',
        session.userId
    ).map((r) => r.kind);
    assert.equal(kinds.filter((k) => k === 'recovery_2fa_failed').length, 5);
});

test('recovery login: a valid recovery code is accepted as the second factor', async () => {
    await reboot();
    const session = await makeRecoverableUser('rl-totp-recovery-code', { totp: true });
    const began = await start(session);
    assert.equal(began.status, 200, JSON.stringify(began.body));
    assert.equal(began.body.method, 'totp');

    const recoveryCode = session.totp.recoveryCodes[0];
    assert.ok(recoveryCode, 'confirm returns recovery codes');
    const verified = await srv.call('POST', '/api/auth/recovery/verify-2fa', {
        body: { challengeId: began.body.challengeId, code: recoveryCode },
    });
    assert.equal(verified.status, 200, JSON.stringify(verified.body));
    assert.equal(verified.body.status, 'ticket');

    const completion = completeBody(session, verified.body.ticket);
    const done = await srv.call('POST', '/api/auth/recovery/complete', { body: completion.body });
    assert.equal(done.status, 200, JSON.stringify(done.body));

    // TOTP enrolment survives recovery; the new password now needs it.
    const login = await srv.call('POST', '/api/auth/login', {
        body: { username: session.username, auth_key: completion.body.new_auth_key },
    });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    assert.equal(login.body.requiresTwoFactor, true);
    // The used recovery code is gone.
    assert.equal(
        dbRead('SELECT COUNT(*) AS n FROM totp_recovery_codes WHERE user_id = ? AND used_at IS NULL', session.userId).n,
        session.totp.recoveryCodes.length - 1
    );
});

test('recovery login: a valid TOTP code completes the recovery', async () => {
    await reboot();
    const session = await makeRecoverableUser('rl-totp-ok', { totp: true });
    const began = await start(session);
    assert.equal(began.status, 200, JSON.stringify(began.body));

    const code = await freshCode(session.totp.secretBytes, session.totp.usedStep);
    const verified = await srv.call('POST', '/api/auth/recovery/verify-2fa', {
        body: { challengeId: began.body.challengeId, code },
    });
    assert.equal(verified.status, 200, JSON.stringify(verified.body));

    const completion = completeBody(session, verified.body.ticket);
    assert.equal((await srv.call('POST', '/api/auth/recovery/complete', { body: completion.body })).status, 200);
    assert.equal((await srv.call('POST', '/api/auth/login', { body: { username: session.username, auth_key: session.authKey } })).status, 401);
});

/* --------------------------------------------------------- ticket rotation */

test('recovery login: a second start replaces the older ticket', async () => {
    await reboot();
    const session = await makeRecoverableUser('rl-restart');
    const first = await start(session);
    const second = await start(session);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.notEqual(first.body.ticket, second.body.ticket);

    const oldTicket = completeBody(session, first.body.ticket);
    assert.equal((await srv.call('POST', '/api/auth/recovery/complete', { body: oldTicket.body })).status, 401);

    const newTicket = completeBody(session, second.body.ticket);
    assert.equal((await srv.call('POST', '/api/auth/recovery/complete', { body: newTicket.body })).status, 200);
});

/* ------------------------------------------------------------- email 2FA */

// Minimal SMTP sink: enough of the protocol for nodemailer, and it records the
// DATA bodies so the test can read the code that was really delivered.
async function startSmtpSink() {
    const messages = [];
    const sockets = new Set();
    const server = net.createServer((socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => {});
        let buffer = '';
        let inData = false;
        let data = '';
        socket.write('220 wire-test ESMTP\r\n');
        socket.on('data', (chunk) => {
            buffer += chunk.toString('utf8');
            let idx;
            while ((idx = buffer.indexOf('\r\n')) >= 0) {
                const line = buffer.slice(0, idx);
                buffer = buffer.slice(idx + 2);
                if (inData) {
                    if (line === '.') {
                        messages.push(data);
                        inData = false;
                        data = '';
                        socket.write('250 OK queued\r\n');
                    } else {
                        data += line.replace(/^\.\./, '.') + '\n';
                    }
                    continue;
                }
                const verb = line.slice(0, 4).toUpperCase();
                if (verb === 'EHLO' || verb === 'HELO') socket.write('250-wire-test\r\n250 OK\r\n');
                else if (verb === 'MAIL' || verb === 'RCPT' || verb === 'RSET' || verb === 'NOOP') socket.write('250 OK\r\n');
                else if (verb === 'DATA') {
                    inData = true;
                    data = '';
                    socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
                } else if (verb === 'QUIT') {
                    socket.write('221 Bye\r\n');
                    socket.end();
                } else socket.write('250 OK\r\n');
            }
        });
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    return {
        port: server.address().port,
        messages,
        close: () => new Promise((resolve) => {
            for (const socket of sockets) socket.destroy();
            server.close(resolve);
        }),
    };
}

function codeFromLastEmail(sink) {
    const body = sink.messages[sink.messages.length - 1] || '';
    const match = body.match(/\b(\d{6})\b/);
    return match ? match[1] : null;
}

test('recovery login: Email 2FA with email delivery off fails closed and sends nothing', async () => {
    await reboot();
    const session = await makeRecoverableUser('rl-email-off');
    dbWrite((d) => d.prepare('UPDATE users SET email_2fa_enabled = 1 WHERE id = ?').run(session.userId));

    const res = await start(session);
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'email_2fa_unavailable');
    assert.match(res.body.error, /email delivery is disabled/);
    assert.equal(dbRead('SELECT COUNT(*) AS n FROM email_2fa_codes WHERE user_id = ?', session.userId).n, 0);
    assert.equal(dbRead('SELECT COUNT(*) AS n FROM recovery_attempts WHERE user_id = ?', session.userId).n, 0);
});

test('recovery login: Email 2FA delivers a real code, binds it to this recovery and reuses the email guard', async () => {
    const sink = await startSmtpSink();
    await reboot({
        EMAIL_ENABLED: 'true',
        EMAIL_2FA_SECRET,
        SMTP_HOST: '127.0.0.1',
        SMTP_PORT: String(sink.port),
        SMTP_FROM: 'wire@test.invalid',
    });
    try {
        const username = 'rl-email-on';
        const password = `${username}-password-1`;
        const c = scheme3Credentials(password);
        const salt = c.salt;
        const { authKey } = c;
        registerCount++;
        const reg = await srv.call('POST', '/api/auth/register', {
            body: { username, email: `${username}@x.invalid`, auth_key: authKey, kdf_salt: salt, kdf_iterations: KDF_ITERATIONS },
        });
        assert.equal(reg.status, 201, JSON.stringify(reg.body));
        // Email verification is not what this test is about; mark it verified
        // directly and switch Email 2FA on (the settings endpoint needs no
        // delivery).
        dbWrite((d) => d.prepare('UPDATE users SET email_verified = 1, email_2fa_enabled = 1 WHERE username = ?').run(username));

        const login = await srv.call('POST', '/api/auth/login', { body: { username, auth_key: authKey } });
        assert.equal(login.status, 200, JSON.stringify(login.body));
        assert.equal(login.body.requiresTwoFactor, true, 'login now requires the email code');

        const loginCode = codeFromLastEmail(sink);
        assert.match(String(loginCode), /^\d{6}$/, 'the login 2FA email was delivered');
        const twoFa = await srv.call('POST', '/api/auth/verify-2fa', {
            body: { userId: login.body.id, challengeId: String(login.body.challengeId), code: loginCode },
        });
        assert.equal(twoFa.status, 200, JSON.stringify(twoFa.body));

        const m = await makeIdentityMaterial();
        const session = {
            username, password, salt, authKey,
            token: twoFa.body.token,
            userId: dbRead('SELECT id FROM users WHERE username = ?', username).id,
            pkcs8B64: m.pkcs8B64,
            publicKeyB64: m.publicKeyB64,
        };
        const identity = scheme3Identity(m.pkcs8B64, m.publicKeyB64, password, IDENTITY_KDF_NAME, null, salt);
        assert.equal((await srv.call('PUT', '/api/me/identity-key', { token: session.token, body: identity })).status, 200);
        session.recoveryKey = await enrolRecovery(session);

        const sentBefore = sink.messages.length;
        const began = await start(session);
        assert.equal(began.status, 200, JSON.stringify(began.body));
        assert.equal(began.body.status, 'second_factor_required');
        assert.equal(began.body.method, 'email');
        assert.match(String(began.body.challengeId), /^\d+$/);
        assert.equal(sink.messages.length, sentBefore + 1, 'one recovery code email was sent');

        const emailChallengeId = Number(began.body.challengeId);
        const attemptRow = dbRead('SELECT * FROM recovery_attempts WHERE user_id = ?', session.userId);
        assert.equal(attemptRow.challenge_method, 'email');
        assert.equal(attemptRow.email_challenge_id, emailChallengeId);
        assert.equal(attemptRow.challenge_hash, null);

        const delivered = codeFromLastEmail(sink);
        const wrongCode = delivered === '000000' ? '111111' : '000000';
        const wrong = await srv.call('POST', '/api/auth/recovery/verify-2fa', {
            body: { challengeId: String(emailChallengeId), code: wrongCode },
        });
        assert.equal(wrong.status, 401);
        assert.equal(wrong.body.code, 'invalid_code');
        assert.equal(dbRead('SELECT guard_fails FROM recovery_attempts WHERE user_id = ?', session.userId).guard_fails, 1);
        assert.equal(dbRead('SELECT COUNT(*) AS n FROM totp_login_guard WHERE user_id = ?', session.userId).n, 0);

        const deliveredCode = codeFromLastEmail(sink);
        assert.match(String(deliveredCode), /^\d{6}$/, 'the recovery 2FA email was delivered');
        const verified = await srv.call('POST', '/api/auth/recovery/verify-2fa', {
            body: { challengeId: String(emailChallengeId), code: deliveredCode },
        });
        assert.equal(verified.status, 200, JSON.stringify(verified.body));
        assert.equal(verified.body.status, 'ticket');

        const completion = completeBody(session, verified.body.ticket);
        const done = await srv.call('POST', '/api/auth/recovery/complete', { body: completion.body });
        assert.equal(done.status, 200, JSON.stringify(done.body));
        assert.equal((await srv.call('GET', '/api/me', { token: done.body.token })).status, 200);
        assert.equal(dbRead('SELECT COUNT(*) AS n FROM email_2fa_codes WHERE user_id = ?', session.userId).n, 0);
    } finally {
        await sink.close();
        await reboot();
    }
});

test('recovery login: Email 2FA with a broken mail path fails closed and leaves no challenge', async () => {
    // Create the account with email OFF (registration sends a verification
    // email otherwise), then restart with delivery enabled but unreachable.
    const session = await makeRecoverableUser('rl-email-broken');
    dbWrite((d) => d.prepare('UPDATE users SET email_2fa_enabled = 1, email_verified = 1 WHERE id = ?').run(session.userId));
    await reboot({ EMAIL_ENABLED: 'true', EMAIL_2FA_SECRET, SMTP_HOST: '127.0.0.1', SMTP_PORT: '1', SMTP_FROM: 'wire@test.invalid' });
    try {
        const res = await start(session);
        assert.equal(res.status, 503);
        assert.equal(res.body.code, 'email_2fa_unavailable');
        assert.equal(dbRead('SELECT COUNT(*) AS n FROM recovery_attempts WHERE user_id = ?', session.userId).n, 0);
        assert.equal(dbRead('SELECT COUNT(*) AS n FROM email_2fa_codes WHERE user_id = ?', session.userId).n, 0);
    } finally {
        await reboot();
    }
});

/* ------------------------------------------------------ cascade + limiter */

test('recovery login: flow rows cascade away with the account', async () => {
    await reboot();
    const session = await makeRecoverableUser('rl-cascade');
    assert.equal((await start(session)).status, 200);
    assert.equal(dbRead('SELECT COUNT(*) AS n FROM recovery_attempts WHERE user_id = ?', session.userId).n, 1);
    dbWrite((d) => d.prepare('DELETE FROM users WHERE id = ?').run(session.userId));
    assert.equal(dbRead('SELECT COUNT(*) AS n FROM recovery_attempts WHERE user_id = ?', session.userId).n, 0);
});

test('recovery login: the start step has its own rate limiter', async () => {
    await reboot();
    let last;
    for (let i = 0; i < 21; i++) {
        last = await srv.call('POST', '/api/auth/recovery/start', {
            body: { username: 'rl-nobody-limiter', recovery_auth_key: crypto.randomBytes(32).toString('base64') },
        });
    }
    assert.equal(last.status, 429);
    assert.match(last.body.error, /Too many recovery attempts/);
    // A different username from the same IP is still limited by IP in this
    // implementation (a single shared budget per source address).
    const sameIp = await srv.call('POST', '/api/auth/recovery/start', {
        body: { username: 'rl-other-limiter', recovery_auth_key: crypto.randomBytes(32).toString('base64') },
    });
    assert.equal(sameIp.status, 429);
});
