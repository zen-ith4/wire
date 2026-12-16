// tests/recovery-key-server.test.mjs
//
// Roadmap 11.2 server side: GET/PUT/DELETE /api/me/recovery-key on the
// REAL server with a fresh throwaway database. Covers the happy paths,
// every account shape, forced-change/restricted-token refusal, wrong
// password, TOTP guard counting + LOCKED 429 (the shared
// totp_login_guard, exactly like disable-2FA), strict validation,
// replace-invalidates-old-hash, password change keeping the record,
// rotation deleting it in the same transaction (including the rollback
// injection), user-deletion cascade, the dedicated rate limiter, and
// that no secret reaches the server log.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { Database, assertFixtureUntouched, cleanupTmp, tmpDir, openRaw } from './credentials/_fixture.mjs';
import { bootServer, cred, wrapIdentityV2, changePasswordBody } from './credentials/_server.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const totp = require(path.join(ROOT, 'services/totp.service.js'));

let srv, dbPath, workDir, registerCount = 0;

before(async () => {
    workDir = tmpDir();
    dbPath = path.join(workDir, 'fresh.db');
    srv = await bootServer(dbPath, workDir);
});

// The register endpoint allows 5 registrations per IP per 15 minutes
// per server process (middleware/rateLimiter.js:registerRateLimiter).
// These tests need more than 5 accounts, so reboot the server on the
// SAME database (fresh in-memory limiter counters) every few sign-ups.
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

// Scheme-2 account with a v2 identity. Returns the session bits the
// recovery endpoints need.
async function makeScheme2User(username, { identity = true } = {}) {
    const password = `${username}-password-1`;
    const salt = cred.newKdfSalt();
    const { authKey } = cred.deriveCredentialsNode(password, salt);
    const reg = await registerCounted(() => srv.call('POST', '/api/auth/register', {
        body: { username, email: `${username}@x.invalid`, auth_key: authKey, kdf_salt: salt, kdf_iterations: cred.KDF_ITERATIONS },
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
    if (identity) {
        const m = await makeIdentityMaterial();
        session.pkcs8B64 = m.pkcs8B64;
        session.publicKeyB64 = m.publicKeyB64;
        const { identity: wrapped } = wrapIdentityV2(m.pkcs8B64, m.publicKeyB64, password, salt);
        const put = await srv.call('PUT', '/api/me/identity-key', { token: session.token, body: wrapped });
        assert.equal(put.status, 200, JSON.stringify(put.body));
    }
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
    return { secretBytes, usedStep };
}

/* ------------------------------------------------------------ happy paths */

test('recovery server: GET status shape has only enabled/createdAt/version and no secrets', async () => {
    const s = await makeScheme2User('rk-shape');
    const beforeRes = await srv.call('GET', '/api/me/recovery-key', { token: s.token });
    assert.equal(beforeRes.status, 200);
    assert.deepEqual(Object.keys(beforeRes.body).sort(), ['createdAt', 'enabled', 'version']);
    assert.deepEqual(beforeRes.body, { enabled: false, createdAt: null, version: null });

    const body = recoveryPutBody(s);
    const put = await srv.call('PUT', '/api/me/recovery-key', { token: s.token, body });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.equal(put.body.enabled, true);
    assert.equal(put.body.version, 1);

    const row = dbRead('SELECT * FROM recovery_keys WHERE user_id = ?', s.userId);
    const expectedHash = crypto.createHash('sha256')
        .update(Buffer.from(body.recovery_auth_key, 'base64')).digest('hex');
    assert.equal(row.recovery_auth_hash, expectedHash);
    assert.equal(row.iv, body.record.iv);
    assert.equal(row.ciphertext, body.record.ciphertext);
    assert.equal(row.public_key, s.publicKeyB64);
    assert.equal(row.version, 1);

    const afterRes = await srv.call('GET', '/api/me/recovery-key', { token: s.token });
    assert.deepEqual(Object.keys(afterRes.body).sort(), ['createdAt', 'enabled', 'version']);
    assert.equal(afterRes.body.enabled, true);
    assert.equal(afterRes.body.createdAt, row.created_at);
    assert.equal(afterRes.body.version, 1);
    const text = JSON.stringify(afterRes.body);
    for (const secret of [expectedHash, body.record.ciphertext, body.record.iv, body.recovery_auth_key]) {
        assert.ok(!text.includes(secret), 'status must not leak stored material');
    }

    // Unauthenticated calls are refused.
    assert.equal((await srv.call('GET', '/api/me/recovery-key')).status, 401);
    assert.equal((await srv.call('PUT', '/api/me/recovery-key', { body })).status, 401);
});

test('recovery server: replace changes the stored auth hash (old key invalidated)', async () => {
    const s = await makeScheme2User('rk-replace');
    const first = recoveryPutBody(s);
    assert.equal((await srv.call('PUT', '/api/me/recovery-key', { token: s.token, body: first })).status, 200);
    const hash1 = dbRead('SELECT recovery_auth_hash FROM recovery_keys WHERE user_id = ?', s.userId).recovery_auth_hash;

    const second = recoveryPutBody(s);
    assert.equal((await srv.call('PUT', '/api/me/recovery-key', { token: s.token, body: second })).status, 200);
    const row = dbRead('SELECT * FROM recovery_keys WHERE user_id = ?', s.userId);
    assert.notEqual(row.recovery_auth_hash, hash1);
    assert.equal(row.recovery_auth_hash, crypto.createHash('sha256')
        .update(Buffer.from(second.recovery_auth_key, 'base64')).digest('hex'));
    assert.equal(row.ciphertext, second.record.ciphertext);
});

test('recovery server: DELETE removes the record and is idempotent', async () => {
    const s = await makeScheme2User('rk-delete');
    assert.equal((await srv.call('PUT', '/api/me/recovery-key', { token: s.token, body: recoveryPutBody(s) })).status, 200);

    const del = await srv.call('DELETE', '/api/me/recovery-key', {
        token: s.token, body: { current_auth_key: s.authKey },
    });
    assert.equal(del.status, 200, JSON.stringify(del.body));
    assert.equal(del.body.enabled, false);
    assert.equal(dbRead('SELECT COUNT(*) AS n FROM recovery_keys WHERE user_id = ?', s.userId).n, 0);

    const again = await srv.call('DELETE', '/api/me/recovery-key', {
        token: s.token, body: { current_auth_key: s.authKey },
    });
    assert.equal(again.status, 200);
});

/* ------------------------------------------------------------ account shapes */

test('recovery server: shape (1,none) is refused with migrate_first', async () => {
    const reg = await registerCounted(() => srv.call('POST', '/api/auth/register', {
        body: { username: 'rk-legacy-none', email: 'rk-legacy-none@x.invalid', password: 'Passw0rd!x' },
    }));
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    const login = await srv.call('POST', '/api/auth/login', {
        body: { username: 'rk-legacy-none', password: 'Passw0rd!x' },
    });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    const authKey = cred.deriveCredentialsNode('whatever-password', cred.newKdfSalt()).authKey;
    const put = await srv.call('PUT', '/api/me/recovery-key', {
        token: login.body.token,
        body: {
            current_auth_key: authKey,
            recovery_auth_key: crypto.randomBytes(32).toString('base64'),
            record: { version: 1, iv: crypto.randomBytes(12).toString('base64'), ciphertext: crypto.randomBytes(77).toString('base64') },
            identity_public_key: crypto.randomBytes(32).toString('base64'),
        },
    });
    assert.equal(put.status, 409);
    assert.equal(put.body.code, 'migrate_first');
});

test('recovery server: shape (1,v1) is refused with migrate_first', async () => {
    const reg = await registerCounted(() => srv.call('POST', '/api/auth/register', {
        body: { username: 'rk-legacy-v1', email: 'rk-legacy-v1@x.invalid', password: 'Passw0rd!x' },
    }));
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    const login = await srv.call('POST', '/api/auth/login', {
        body: { username: 'rk-legacy-v1', password: 'Passw0rd!x' },
    });
    assert.equal(login.status, 200);
    const userId = dbRead('SELECT id FROM users WHERE username = ?', 'rk-legacy-v1').id;
    dbWrite((d) => d.prepare(`
        INSERT INTO identity_keys (user_id, public_key, encrypted_private_key, kdf, kdf_params, salt, iv, version)
        VALUES (?, ?, 'x', 'PBKDF2-SHA-256', '{}', 'x', 'x', 1)
    `).run(userId, crypto.randomBytes(32).toString('base64')));
    const authKey = cred.deriveCredentialsNode('whatever-password', cred.newKdfSalt()).authKey;
    const put = await srv.call('PUT', '/api/me/recovery-key', {
        token: login.body.token,
        body: {
            current_auth_key: authKey,
            recovery_auth_key: crypto.randomBytes(32).toString('base64'),
            record: { version: 1, iv: crypto.randomBytes(12).toString('base64'), ciphertext: crypto.randomBytes(77).toString('base64') },
            identity_public_key: crypto.randomBytes(32).toString('base64'),
        },
    });
    assert.equal(put.status, 409);
    assert.equal(put.body.code, 'migrate_first');
});

test('recovery server: shape (2,none) is refused with no_identity', async () => {
    const s = await makeScheme2User('rk-none', { identity: false });
    const put = await srv.call('PUT', '/api/me/recovery-key', {
        token: s.token,
        body: recoveryPutBody(s, { identity_public_key: crypto.randomBytes(32).toString('base64') }),
    });
    assert.equal(put.status, 409);
    assert.equal(put.body.code, 'no_identity');
});

test('recovery server: shape (2,v1) is refused with identity_v1', async () => {
    const s = await makeScheme2User('rk-v1', { identity: false });
    dbWrite((d) => d.prepare(`
        INSERT INTO identity_keys (user_id, public_key, encrypted_private_key, kdf, kdf_params, salt, iv, version)
        VALUES (?, ?, 'x', 'PBKDF2-SHA-256', '{}', 'x', 'x', 1)
    `).run(s.userId, crypto.randomBytes(32).toString('base64')));
    const put = await srv.call('PUT', '/api/me/recovery-key', {
        token: s.token,
        body: recoveryPutBody(s, { identity_public_key: crypto.randomBytes(32).toString('base64') }),
    });
    assert.equal(put.status, 409);
    assert.equal(put.body.code, 'identity_v1');
});

test('recovery server: forced password change and restricted token are refused', async () => {
    const s = await makeScheme2User('rk-forced');
    dbWrite((d) => d.prepare('UPDATE users SET must_change_password = 1 WHERE id = ?').run(s.userId));

    const put = await srv.call('PUT', '/api/me/recovery-key', { token: s.token, body: recoveryPutBody(s) });
    assert.equal(put.status, 403);
    assert.equal(put.body.code, 'password_change_required');

    const del = await srv.call('DELETE', '/api/me/recovery-key', {
        token: s.token, body: { current_auth_key: s.authKey },
    });
    assert.equal(del.status, 403);
    assert.equal(del.body.code, 'password_change_required');

    // A fresh login now yields only the restricted password-change token,
    // which authenticate() rejects on these routes outright.
    const login = await srv.call('POST', '/api/auth/login', {
        body: { username: 'rk-forced', auth_key: s.authKey },
    });
    assert.equal(login.body.requiresPasswordChange, true);
    const restrictedPut = await srv.call('PUT', '/api/me/recovery-key', {
        token: login.body.token, body: recoveryPutBody(s),
    });
    assert.equal(restrictedPut.status, 401);
});

/* ------------------------------------------------------------ auth failures */

test('recovery server: wrong password is 401 and stores nothing', async () => {
    const s = await makeScheme2User('rk-wrongpw');
    const wrongAuthKey = cred.deriveCredentialsNode('not-the-password', s.salt).authKey;
    const put = await srv.call('PUT', '/api/me/recovery-key', {
        token: s.token, body: recoveryPutBody(s, { current_auth_key: wrongAuthKey }),
    });
    assert.equal(put.status, 401);
    assert.equal(dbRead('SELECT COUNT(*) AS n FROM recovery_keys WHERE user_id = ?', s.userId).n, 0);

    const raw = await srv.call('PUT', '/api/me/recovery-key', {
        token: s.token, body: { current_password: 'x'.repeat(12) },
    });
    assert.equal(raw.status, 400);
    assert.equal(raw.body.code, 'raw_password_rejected');
});

test('recovery server: TOTP happy path enrols with a fresh code', async () => {
    const s = await makeScheme2User('rk-totp-ok');
    const { secretBytes, usedStep } = await enableTotp(s);
    const code = await freshCode(secretBytes, usedStep);
    const put = await srv.call('PUT', '/api/me/recovery-key', {
        token: s.token, body: recoveryPutBody(s, { code }),
    });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.equal(dbRead('SELECT COUNT(*) AS n FROM recovery_keys WHERE user_id = ?', s.userId).n, 1);
});

test('recovery server: wrong/missing 2FA counts on the shared guard and locks with 429', async () => {
    const s = await makeScheme2User('rk-totp-guard');
    const { secretBytes, usedStep } = await enableTotp(s);

    const wrongCode = '000000';
    assert.notEqual(wrongCode, totp.totpCode(secretBytes, Date.now()));
    for (let i = 1; i <= 4; i++) {
        const put = await srv.call('PUT', '/api/me/recovery-key', {
            token: s.token, body: recoveryPutBody(s, { code: wrongCode }),
        });
        assert.equal(put.status, 400, `attempt ${i}: ${JSON.stringify(put.body)}`);
        assert.equal(put.body.error, 'Invalid verification code');
        const guard = dbRead('SELECT fails FROM totp_login_guard WHERE user_id = ?', s.userId);
        assert.equal(guard.fails, i);
    }

    // Missing code counts too, and the 5th failure locks the account.
    const locked = await srv.call('PUT', '/api/me/recovery-key', {
        token: s.token, body: recoveryPutBody(s),
    });
    assert.equal(locked.status, 429);
    assert.equal(dbRead('SELECT fails FROM totp_login_guard WHERE user_id = ?', s.userId).fails, 5);

    // Even the correct code is refused while locked (same as disable-2FA).
    const code = await freshCode(secretBytes, usedStep);
    const duringLock = await srv.call('PUT', '/api/me/recovery-key', {
        token: s.token, body: recoveryPutBody(s, { code }),
    });
    assert.equal(duringLock.status, 429);
    assert.equal(dbRead('SELECT COUNT(*) AS n FROM recovery_keys WHERE user_id = ?', s.userId).n, 0);
});

/* ------------------------------------------------------------ strict validation */

test('recovery server: strict validation refuses malformed auth key, record and public key', async () => {
    const s = await makeScheme2User('rk-validate');
    const good = recoveryPutBody(s);
    const cases = [
        ['bad base64 auth key', { ...good, recovery_auth_key: '!!!not-base64!!!' }],
        ['auth key 31 bytes', { ...good, recovery_auth_key: crypto.randomBytes(31).toString('base64') }],
        ['auth key base64url', { ...good, recovery_auth_key: crypto.randomBytes(32).toString('base64url') }],
        ['record version 2', { ...good, record: { ...good.record, version: 2 } }],
        ['iv 11 bytes', { ...good, record: { ...good.record, iv: crypto.randomBytes(11).toString('base64') } }],
        ['ciphertext oversize', { ...good, record: { ...good.record, ciphertext: crypto.randomBytes(1025).toString('base64') } }],
        ['ciphertext non-canonical padding', { ...good, record: { ...good.record, ciphertext: good.record.ciphertext.replace(/=+$/, '') } }],
        ['missing record', { ...good, record: undefined }],
        ['public key 31 bytes', { ...good, identity_public_key: crypto.randomBytes(31).toString('base64') }],
    ];
    for (const [label, body] of cases) {
        const put = await srv.call('PUT', '/api/me/recovery-key', { token: s.token, body });
        assert.equal(put.status, 400, `${label}: ${JSON.stringify(put.body)}`);
        assert.equal(put.body.code, 'invalid_request', label);
    }
    assert.equal(dbRead('SELECT COUNT(*) AS n FROM recovery_keys WHERE user_id = ?', s.userId).n, 0);

    // Public-key mismatch is a conflict, distinct from malformed input.
    const other = await makeIdentityMaterial();
    const mismatch = await srv.call('PUT', '/api/me/recovery-key', {
        token: s.token, body: { ...good, identity_public_key: other.publicKeyB64 },
    });
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.body.code, 'public_key_mismatch');

    // Boundary: exactly 1024 decoded ciphertext bytes is accepted.
    // (Separate user: the user above has nearly spent its limiter budget.)
    const s2 = await makeScheme2User('rk-validate-boundary');
    const boundary = recoveryPutBody(s2, {
        record: { version: 1, iv: crypto.randomBytes(12).toString('base64'), ciphertext: crypto.randomBytes(1024).toString('base64') },
    });
    const ok = await srv.call('PUT', '/api/me/recovery-key', { token: s2.token, body: boundary });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
});

/* ------------------------------------------------------------ lifecycle */

test('recovery server: password change leaves the recovery record valid', async () => {
    const s = await makeScheme2User('rk-pwchange');
    assert.equal((await srv.call('PUT', '/api/me/recovery-key', { token: s.token, body: recoveryPutBody(s) })).status, 200);
    const before = dbRead('SELECT * FROM recovery_keys WHERE user_id = ?', s.userId);

    const { body, newAuthKey } = changePasswordBody(s, 'rk-pwchange-new-password', s.pkcs8B64, s.publicKeyB64);
    const changed = await srv.call('PUT', '/api/me/password', { token: s.token, body });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));

    const after = dbRead('SELECT * FROM recovery_keys WHERE user_id = ?', s.userId);
    assert.equal(after.recovery_auth_hash, before.recovery_auth_hash);
    assert.equal(after.ciphertext, before.ciphertext);
    assert.equal(after.created_at, before.created_at);

    const status = await srv.call('GET', '/api/me/recovery-key', { token: changed.body.token });
    assert.equal(status.body.enabled, true);
    assert.equal(status.body.createdAt, before.created_at);
    void newAuthKey;
});

async function rotateUser(session) {
    const fresh = await makeIdentityMaterial();
    const ident = await srv.call('GET', '/api/me/identity-key', { token: session.token });
    const { identity } = wrapIdentityV2(fresh.pkcs8B64, fresh.publicKeyB64, session.password, session.salt);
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

test('recovery server: identity rotation deletes the recovery record', async () => {
    const s = await makeScheme2User('rk-rotate');
    assert.equal((await srv.call('PUT', '/api/me/recovery-key', { token: s.token, body: recoveryPutBody(s) })).status, 200);

    const rotated = await rotateUser(s);
    assert.equal(rotated.status, 200, JSON.stringify(rotated.body));
    assert.equal(dbRead('SELECT COUNT(*) AS n FROM recovery_keys WHERE user_id = ?', s.userId).n, 0);
    assert.equal(dbRead('SELECT COUNT(*) AS n FROM identity_key_rotations WHERE user_id = ?', s.userId).n, 1);
    const status = await srv.call('GET', '/api/me/recovery-key', { token: s.token });
    assert.equal(status.body.enabled, false);
});

test('recovery server: rotation rollback leaves identity and recovery record untouched', async () => {
    const s = await makeScheme2User('rk-atomic');
    const enrol = recoveryPutBody(s);
    assert.equal((await srv.call('PUT', '/api/me/recovery-key', { token: s.token, body: enrol })).status, 200);
    const beforeRow = dbRead('SELECT * FROM recovery_keys WHERE user_id = ?', s.userId);

    // Inject a failure at the rotations INSERT, which runs after the
    // identity UPDATE and the recovery DELETE in the same transaction.
    dbWrite((d) => d.exec(`
        CREATE TRIGGER rk_inject_rotation_fail
        BEFORE INSERT ON identity_key_rotations
        BEGIN SELECT RAISE(ABORT, 'injected rotation failure'); END;
    `));
    try {
        const rotated = await rotateUser(s);
        assert.equal(rotated.status, 500, JSON.stringify(rotated.body));
    } finally {
        dbWrite((d) => d.exec('DROP TRIGGER IF EXISTS rk_inject_rotation_fail'));
    }

    const ident = dbRead('SELECT public_key FROM identity_keys WHERE user_id = ?', s.userId);
    assert.equal(ident.public_key, s.publicKeyB64, 'identity must be unchanged after rollback');
    const afterRow = dbRead('SELECT * FROM recovery_keys WHERE user_id = ?', s.userId);
    assert.equal(afterRow.ciphertext, beforeRow.ciphertext, 'recovery record must survive rollback');
    assert.equal(afterRow.recovery_auth_hash, beforeRow.recovery_auth_hash);

    // And with the fault gone the same rotation succeeds and deletes it.
    const rotated = await rotateUser(s);
    assert.equal(rotated.status, 200, JSON.stringify(rotated.body));
    assert.equal(dbRead('SELECT COUNT(*) AS n FROM recovery_keys WHERE user_id = ?', s.userId).n, 0);
});

/* ---------------------------------------------------- race: rotation during proof */

// Roadmap 11.3 follow-up (11.2 review finding): setRecoveryKey used to read
// the identity public key, await the password comparison, and then write the
// key it had read BEFORE the await. A rotation committing in that window
// (rotation deletes the recovery row in its own transaction) let the upsert
// recreate a record bound to the OLD identity key, surviving the rotation.
//
// The window is widened deterministically: the account's stored bcrypt hash
// is replaced with a 14-round hash, so the handler spends ~1 s in
// comparePassword (native bcrypt is async and yields the event loop). While
// it waits, the rotation's database effects are applied on a second
// connection. The write transaction must then re-read the CURRENT key and
// refuse the stale one.
test('recovery server: a rotation during the password proof cannot leave a record bound to the old key', async () => {
    const s = await makeScheme2User('rk-race');

    const bcrypt = require('bcrypt');
    const slowHash = await bcrypt.hash(s.authKey, 14);
    dbWrite((d) => d.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(slowHash, s.userId));

    const rotated = await makeIdentityMaterial();

    // Start the enrol request (the old public key travels in the body) and
    // let the handler reach the awaited password comparison.
    const pending = srv.call('PUT', '/api/me/recovery-key', {
        token: s.token,
        body: recoveryPutBody(s),
    });
    await sleep(200);

    // Inject the rotation's database effects while the handler is awaiting.
    dbWrite((d) => d.prepare(
        'UPDATE identity_keys SET public_key = ? WHERE user_id = ?'
    ).run(rotated.publicKeyB64, s.userId));

    const put = await pending;
    assert.equal(put.status, 409, JSON.stringify(put.body));
    assert.equal(put.body.code, 'public_key_mismatch');

    // Nothing may have been written against the stale key.
    assert.equal(dbRead('SELECT COUNT(*) AS n FROM recovery_keys WHERE user_id = ?', s.userId).n, 0);
    assert.equal(dbRead('SELECT public_key FROM identity_keys WHERE user_id = ?', s.userId).public_key, rotated.publicKeyB64);

    // And an enrolment against the CURRENT key succeeds and stores it.
    const fresh = await srv.call('PUT', '/api/me/recovery-key', {
        token: s.token,
        body: recoveryPutBody(s, { identity_public_key: rotated.publicKeyB64 }),
    });
    assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
    assert.equal(dbRead('SELECT public_key FROM recovery_keys WHERE user_id = ?', s.userId).public_key, rotated.publicKeyB64);
});

test('recovery server: user deletion cascades to the recovery record', async () => {
    const s = await makeScheme2User('rk-cascade');
    assert.equal((await srv.call('PUT', '/api/me/recovery-key', { token: s.token, body: recoveryPutBody(s) })).status, 200);
    dbWrite((d) => d.prepare('DELETE FROM users WHERE id = ?').run(s.userId));
    assert.equal(dbRead('SELECT COUNT(*) AS n FROM recovery_keys WHERE user_id = ?', s.userId).n, 0);
});

/* ------------------------------------------------------------ limiter and logs */

test('recovery server: dedicated rate limiter caps the endpoints per user', async () => {
    const s = await makeScheme2User('rk-limited');
    for (let i = 0; i < 10; i++) {
        const res = await srv.call('GET', '/api/me/recovery-key', { token: s.token });
        assert.equal(res.status, 200, `request ${i + 1}`);
    }
    const limited = await srv.call('GET', '/api/me/recovery-key', { token: s.token });
    assert.equal(limited.status, 429);
});

test('recovery server: logs contain no recovery secret material', async () => {
    const s = await makeScheme2User('rk-logs');
    const authKeyB64 = Buffer.alloc(32, 0xab).toString('base64');
    const ciphertextB64 = Buffer.alloc(100, 0xcd).toString('base64');
    const ivB64 = Buffer.alloc(12, 0xef).toString('base64');
    const put = await srv.call('PUT', '/api/me/recovery-key', {
        token: s.token,
        body: {
            current_auth_key: s.authKey,
            recovery_auth_key: authKeyB64,
            record: { version: 1, iv: ivB64, ciphertext: ciphertextB64 },
            identity_public_key: s.publicKeyB64,
        },
    });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    const del = await srv.call('DELETE', '/api/me/recovery-key', {
        token: s.token, body: { current_auth_key: s.authKey },
    });
    assert.equal(del.status, 200);

    const hash = crypto.createHash('sha256').update(Buffer.from(authKeyB64, 'base64')).digest('hex');
    const log = srv.log();
    for (const secret of [authKeyB64, ciphertextB64, ivB64, hash, s.authKey]) {
        assert.ok(!log.includes(secret), 'server log must not contain secret material');
    }
});
