// tests/secret-key-server.test.mjs
//
// ROADMAP 13.2b/13.2c server side: Secret Key enable/rotate/disable and the
// recovery `/complete` enforcement, exercised through the REAL server on a
// fresh throwaway database (flag SECRET_KEY_UPGRADE_ENABLED=true except for
// the flag-off and flag-toggle tests).
//
// Coverage:
//   * flag off (13.2c kill switch for new exposure only): POST/PUT are not
//     mounted (404) while DELETE stays mounted (401 anonymous, post-auth 409
//     not_enabled for an account without a Secret Key);
//   * flag toggle on the same database: enable under true, restart false ->
//     Secret Key login still works, no-key login is generic 401, recovery
//     with a new Secret Key works, Recovery Key DELETE is 409 until disable,
//     disable returns a zero-slot session, and POST/PUT stay 404;
//   * raw-SQL schema triggers, account-deletion cascade, event kind CHECK;
//   * no Secret Key state in anonymous/authenticated responses (login, kdf
//     params, recovery start, /me, admin list), identical generic failures
//     across flag-0/flag-1 accounts, and no `secret_key_required` leak;
//   * account shapes (no identity, identity v1, forced password change);
//   * enable / rotate / disable: auth + TOTP ordering, shared TOTP guard
//     lockout, separate rate limiter, raw password rejection, state checks,
//     salt reuse, unchanged credentials, public-key conflict, malformed
//     wrapper, byte-unchanged refusals, events, token revocation, sockets;
//   * recovery `/complete` with a Secret Key: 409 `secret_key_required`
//     without consuming the ticket, non-boolean 400, forced-new-key success
//     (atomic password/identity/recovery replacement, events), expired and
//     replayed tickets; OFF account + `new_secret_key` present -> 400
//     `secret_key_not_enabled`; OFF absent -> shipped flow still works;
//   * identity rotation while the flag is on atomically replaces identity +
//     Recovery Key in one transaction;
//   * ordering state machine (13.2c): six account orderings of Recovery Key
//     setup/replace/remove, recovery /complete, identity rotation,
//     enable/rotate/disable and admin account deletion; after every step raw
//     SQL asserts flag=1 => recovery row and successful tracked row equality;
//     every refused step leaves users/identity_keys/recovery_keys byte-equal
//     and events/attempts/tracked state unchanged;
//   * the four lifecycle security-event kinds and no key material in events
//     or server logs. There is deliberately no concurrent delete/enable race
//     test: single synchronous better-sqlite3 connection + check/write in one
//     transaction is documented in docs/SECRET_KEY_DESIGN.md §7.3/§14.1.
//
// Docs: docs/SECRET_KEY_DESIGN.md §7-§8, docs/RECOVERY_KEY_DESIGN.md.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { Database, assertFixtureUntouched, cleanupTmp, tmpDir, openRaw } from './credentials/_fixture.mjs';
import { bootServer } from './credentials/_server.mjs';
import {
    scheme3Credentials,
    scheme3Identity,
    unwrapScheme3Identity,
    newKdfSalt,
    KDF_ITERATIONS,
    IDENTITY_KDF_NAME,
} from './helpers/scheme3.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const totp = require(path.join(ROOT, 'services/totp.service.js'));
const securityEvents = require(path.join(ROOT, 'services/securityEvents.service.js'));

const FLAG_ON = { SECRET_KEY_UPGRADE_ENABLED: 'true' };
const GENERIC_LOGIN_FAILURE = { error: 'Username, password or Secret Key is wrong.' };
const GENERIC_RECOVERY_FAILURE = {
    error: 'Recovery failed. Check the username and the Recovery Key.',
    code: 'recovery_failed',
};
const SK_SUCCESS_KEYS = ['accent_color', 'auth_scheme', 'email', 'email_verified', 'id', 'is_admin', 'success', 'token', 'username'];

let srv, dbPath, workDir, registerCount = 0;
let life = null;

before(async () => {
    workDir = tmpDir();
    dbPath = path.join(workDir, 'fresh.db');
    srv = await bootServer(dbPath, workDir, FLAG_ON);
});

async function rebootMain() {
    await srv.stop();
    srv = await bootServer(dbPath, workDir, FLAG_ON);
    registerCount = 0;
}

// Register endpoint allows 5 registrations per IP per 15 minutes per server
// process; these tests create more accounts, so reboot on the SAME database
// (fresh in-memory limiter counters) every few sign-ups. Sessions survive
// the reboot because the JWT secret and the database are unchanged.
async function maybeRebootForRegister() {
    if (registerCount < 4) return;
    await rebootMain();
}

async function registerCounted(call) {
    await maybeRebootForRegister();
    registerCount++;
    return call();
}

after(async () => {
    await srv?.stop();
    cleanupTmp();
    assertFixtureUntouched();
});

/* ------------------------------------------------------------ db helpers */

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

function snapshot(userId) {
    return {
        user: dbRead(
            `SELECT password_hash, kdf_salt, kdf_iterations, auth_scheme, secret_key_enabled,
                    token_version, is_active, must_change_password, updated_at
             FROM users WHERE id = ?`,
            userId
        ),
        identity: dbRead(
            `SELECT public_key, encrypted_private_key, kdf, kdf_params, salt, iv, version, updated_at
             FROM identity_keys WHERE user_id = ?`,
            userId
        ) ?? null,
        recovery: dbRead(
            `SELECT version, iv, ciphertext, public_key, recovery_auth_hash, created_at
             FROM recovery_keys WHERE user_id = ?`,
            userId
        ) ?? null,
        events: dbAll(
            'SELECT id, kind, created_at FROM user_security_events WHERE user_id = ? ORDER BY id',
            userId
        ),
        attempts: dbAll(
            'SELECT user_id, ticket_expires_at_ms, ticket_used_at_ms FROM recovery_attempts WHERE user_id = ?',
            userId
        ),
    };
}

function assertUnchanged(before, after, where) {
    assert.deepEqual(after, before, `${where}: account state must be byte-unchanged`);
}

function assertInvariant(where = '') {
    const bad = dbRead(`
        SELECT COUNT(*) AS n
        FROM users u
        WHERE u.secret_key_enabled = 1
          AND NOT EXISTS (SELECT 1 FROM recovery_keys r WHERE r.user_id = u.id)
    `).n;
    assert.equal(bad, 0, `${where}: flag=1 without a recovery_keys row (invariant broken)`);
}

function assertNoSkState(body, where) {
    const text = JSON.stringify(body ?? null);
    assert.doesNotMatch(
        text,
        /secret_key_enabled|secretKeyEnabled|new_secret_key_created|secretKeyCreated|secret_key_required|secret_key\b/,
        `${where} must carry no Secret Key state: ${text.slice(0, 400)}`
    );
    const visit = (value, at) => {
        if (Array.isArray(value)) {
            value.forEach((item, i) => visit(item, `${at}[${i}]`));
        } else if (value && typeof value === 'object') {
            for (const [key, child] of Object.entries(value)) {
                assert.doesNotMatch(key, /secret.?key/i, `${where}${at}.${key} must not be a Secret Key field`);
                visit(child, `${at}.${key}`);
            }
        }
    };
    visit(body, '');
}

function assertNoSecretsInText(text, secrets, where) {
    for (const [label, value] of Object.entries(secrets)) {
        if (typeof value !== 'string' || value.length < 8) continue;
        assert.equal(text.includes(value), false, `${where} must not contain ${label}`);
        // Also check the base64/hex forms when a raw Uint8Array/Buffer is given.
        if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
            const hex = Buffer.from(value).toString('hex');
            const b64 = Buffer.from(value).toString('base64');
            assert.equal(text.includes(hex), false, `${where} must not contain ${label} (hex)`);
            assert.equal(text.includes(b64), false, `${where} must not contain ${label} (base64)`);
        }
    }
}

/* ------------------------------------------------------------ fixtures */

async function makeIdentityMaterial() {
    const pair = await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']);
    return {
        pkcs8B64: Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64'),
        publicKeyB64: Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString('base64'),
    };
}

function newRecoveryKeyFor(publicKeyB64, recoveryAuthKey = crypto.randomBytes(32).toString('base64')) {
    return {
        recoveryAuthKey,
        body: {
            recovery_auth_key: recoveryAuthKey,
            record: {
                version: 1,
                iv: crypto.randomBytes(12).toString('base64'),
                ciphertext: crypto.randomBytes(80).toString('base64'),
            },
            identity_public_key: publicKeyB64,
        },
    };
}

async function setRecoveryFor(s) {
    const rk = newRecoveryKeyFor(s.publicKeyB64);
    const put = await srv.call('PUT', '/api/me/recovery-key', {
        token: s.token,
        body: { current_auth_key: s.authKey, ...rk.body },
    });
    assert.equal(put.status, 200, `set recovery key: ${put.status} ${JSON.stringify(put.body)}`);
    s.recoveryAuthKey = rk.recoveryAuthKey;
    s.recoveryRecord = rk.body.record;
    return rk;
}

async function makeUser(username, { identity = true, recovery = true, password = `${username}-password-1` } = {}) {
    const c = scheme3Credentials(password);
    const reg = await registerCounted(() => srv.call('POST', '/api/auth/register', {
        body: {
            username,
            email: `${username}@x.invalid`,
            auth_key: c.authKey,
            kdf_salt: c.salt,
            kdf_iterations: KDF_ITERATIONS,
        },
    }));
    assert.equal(reg.status, 201, `register ${username}: ${reg.status} ${JSON.stringify(reg.body)}`);
    const login = await srv.call('POST', '/api/auth/login', {
        body: { username, auth_key: c.authKey },
    });
    assert.equal(login.status, 200, `login ${username}: ${login.status} ${JSON.stringify(login.body)}`);
    const s = {
        username,
        password,
        userId: login.body.id,
        salt: c.salt,
        iterations: KDF_ITERATIONS,
        authKey: c.authKey,
        skBytes: null,
        token: login.body.token,
        publicKeyB64: null,
        pkcs8B64: null,
        recoveryAuthKey: null,
        recoveryRecord: null,
    };

    if (identity) {
        const material = await makeIdentityMaterial();
        s.pkcs8B64 = material.pkcs8B64;
        s.publicKeyB64 = material.publicKeyB64;
        const wrapped = scheme3Identity(material.pkcs8B64, material.publicKeyB64, password, IDENTITY_KDF_NAME, null, s.salt);
        const put = await srv.call('PUT', '/api/me/identity-key', {
            token: s.token,
            body: wrapped,
        });
        assert.equal(put.status, 200, `identity ${username}: ${put.status} ${JSON.stringify(put.body)}`);
    }

    if (recovery) await setRecoveryFor(s);
    return s;
}

/**
 * Build a valid enable/rotate/disable body for `s`. Every call generates a
 * fresh salt and Secret Key (unless overridden) and wraps the identity under
 * that new slot; callers override individual fields for negative tests.
 */
function buildChangePayload(s, mode, overrides = {}) {
    const newSalt = overrides.newSalt ?? newKdfSalt();
    const newSk = overrides.newSk ?? crypto.randomBytes(16);
    const slot = mode === 'disable' ? null : newSk;
    const baseIdentity = scheme3Identity(
        s.pkcs8B64,
        s.publicKeyB64,
        s.password,
        IDENTITY_KDF_NAME,
        slot,
        newSalt
    );
    const body = {
        current_auth_key: overrides.currentAuthKey ?? s.authKey,
        new_auth_key: overrides.newAuthKey ?? baseIdentity.authKey,
        new_kdf_salt: newSalt,
        new_kdf_iterations: KDF_ITERATIONS,
        expected_identity_public_key: overrides.expectedPublicKey ?? s.publicKeyB64,
        identity: overrides.identity ?? baseIdentity,
    };
    if (overrides.code !== undefined) body.code = overrides.code;
    return { body, newSk, newSalt, baseIdentity };
}

function applyChange(s, mode, body, newSk, token) {
    s.token = token;
    s.salt = body.new_kdf_salt;
    s.authKey = body.new_auth_key;
    s.skBytes = mode === 'disable' ? null : newSk;
}

async function loginAs(username, password, skBytes = null) {
    const kp = await srv.call('GET', `/api/auth/kdf-params?username=${encodeURIComponent(username)}`);
    assert.equal(kp.status, 200, `kdf-params ${username}: ${kp.status}`);
    const { authKey } = scheme3Credentials(password, kp.body.salt, kp.body.iterations, skBytes);
    return srv.call('POST', '/api/auth/login', { body: { username, auth_key: authKey } });
}

async function enableSk(s, opts = {}) {
    const payload = buildChangePayload(s, 'enable', opts);
    const res = await srv.call('POST', '/api/me/secret-key', { token: s.token, body: payload.body });
    if (res.status === 200) applyChange(s, 'enable', payload.body, payload.newSk, res.body.token);
    return { ...payload, res };
}

async function startRecovery(s, recoveryAuthKey = s.recoveryAuthKey) {
    return srv.call('POST', '/api/auth/recovery/start', {
        body: { username: s.username, recovery_auth_key: recoveryAuthKey },
    });
}

function buildCompletePayload(s, {
    ticket,
    newPassword,
    newSk = crypto.randomBytes(16),
    newSecretKey,
    includeNewSecretKey = false,
    reuseSalt = false,
} = {}) {
    const newSalt = reuseSalt ? s.salt : newKdfSalt();
    const wrapped = scheme3Identity(s.pkcs8B64, s.publicKeyB64, newPassword, IDENTITY_KDF_NAME, newSk, newSalt);
    const rk = newRecoveryKeyFor(s.publicKeyB64);
    const body = {
        ticket,
        new_auth_key: wrapped.authKey,
        new_kdf_salt: newSalt,
        new_kdf_iterations: KDF_ITERATIONS,
        identity: wrapped,
        new_recovery_key: rk.body,
    };
    if (includeNewSecretKey) body.new_secret_key = newSecretKey;
    return { body, newPassword, newSk, newSalt, newRecoveryKey: rk };
}

async function enableTotp(s) {
    const begin = await srv.call('POST', '/api/settings/2fa/totp/enable', {
        token: s.token,
        body: { current_auth_key: s.authKey },
    });
    assert.equal(begin.status, 200, `totp enable: ${begin.status} ${JSON.stringify(begin.body)}`);
    const secretBytes = totp.base32Decode(begin.body.secretBase32);
    const confirm = await srv.call('POST', '/api/settings/2fa/totp/confirm', {
        token: s.token,
        body: { code: totp.totpCode(secretBytes, Date.now()) },
    });
    assert.equal(confirm.status, 200, `totp confirm: ${confirm.status} ${JSON.stringify(confirm.body)}`);
    return { secretBytes, recoveryCodes: [...confirm.body.recoveryCodes] };
}

/* ------------------------------------------------------------ flag off */

test('secret-key server: flag off mounts only DELETE /secret-key (POST/PUT 404; 401 anonymous; post-auth 409 not_enabled without a key)', async () => {
    const offDir = tmpDir();
    const offDb = path.join(offDir, 'off.db');
    const off = await bootServer(offDb, offDir, { SECRET_KEY_UPGRADE_ENABLED: 'false' });
    try {
        const c = scheme3Credentials('off-flag-password');
        const reg = await off.call('POST', '/api/auth/register', {
            body: {
                username: 'offflag',
                email: 'offflag@x.invalid',
                auth_key: c.authKey,
                kdf_salt: c.salt,
                kdf_iterations: KDF_ITERATIONS,
            },
        });
        assert.equal(reg.status, 201, JSON.stringify(reg.body));
        const login = await off.call('POST', '/api/auth/login', {
            body: { username: 'offflag', auth_key: c.authKey },
        });
        assert.equal(login.status, 200, JSON.stringify(login.body));
        const token = login.body.token;
        const offAuthKey = c.authKey;

        // New exposure is unmounted: POST (enable) and PUT (rotate) are plain
        // 404s for both anonymous and authenticated callers.
        for (const method of ['POST', 'PUT']) {
            const body = { current_auth_key: offAuthKey };
            const unauth = await off.call(method, '/api/me/secret-key', { body });
            assert.equal(unauth.status, 404, `unauthenticated ${method} must 404 while flag is off`);
            assertNoSkState(unauth.body, `${method} flag-off unauthenticated`);

            const authed = await off.call(method, '/api/me/secret-key', { token, body });
            assert.equal(authed.status, 404, `authenticated ${method} must 404 while flag is off`);
            assertNoSkState(authed.body, `${method} flag-off authenticated`);
        }

        // DELETE (disable) stays mounted behind the same authenticate +
        // limiter chain: anonymous is 401, and a valid-shaped request from an
        // authenticated account without a Secret Key reaches the post-auth
        // state refusal 409 not_enabled.
        const anonDelete = await off.call('DELETE', '/api/me/secret-key', { body: {} });
        assert.equal(anonDelete.status, 401, JSON.stringify(anonDelete.body));
        assertNoSkState(anonDelete.body, 'DELETE flag-off anonymous');

        const validDisableShape = {
            current_auth_key: offAuthKey,
            new_auth_key: offAuthKey,
            new_kdf_salt: newKdfSalt(),
            new_kdf_iterations: KDF_ITERATIONS,
            expected_identity_public_key: crypto.randomBytes(32).toString('base64'),
            identity: {},
        };
        const authedDelete = await off.call('DELETE', '/api/me/secret-key', { token, body: validDisableShape });
        assert.equal(authedDelete.status, 409, JSON.stringify(authedDelete.body));
        assert.equal(authedDelete.body.code, 'not_enabled');
        const rawOff = new Database(offDb, { readonly: true });
        let offFlag;
        try {
            offFlag = rawOff.prepare("SELECT secret_key_enabled FROM users WHERE username = 'offflag'").get().secret_key_enabled;
        } finally {
            rawOff.close();
        }
        assert.equal(offFlag, 0);

        // Control: the server is up and normal settings routes exist.
        assert.equal((await off.call('GET', '/api/me/recovery-key', { token })).status, 200);
        assert.equal((await off.call('GET', '/api/me', { token })).status, 200);
    } finally {
        await off.stop();
    }
});

/* ------------------------------------------------------------ flag toggle */

test('secret-key server: toggling the flag off on an existing database keeps Secret Key login/recovery/disable working; POST/PUT stay 404', async () => {
    const toggleDir = tmpDir();
    const toggleDb = path.join(toggleDir, 'toggle.db');
    const on = await bootServer(toggleDb, toggleDir, { SECRET_KEY_UPGRADE_ENABLED: 'true' });
    let off = null;
    try {
        const raw = (sql, ...params) => {
            const d = new Database(toggleDb, { readonly: true });
            try { return d.prepare(sql).get(...params); } finally { d.close(); }
        };
        const loginAt = async (server, username, password, skBytes = null) => {
            const kp = await server.call('GET', `/api/auth/kdf-params?username=${encodeURIComponent(username)}`);
            assert.equal(kp.status, 200, JSON.stringify(kp.body));
            const { authKey } = scheme3Credentials(password, kp.body.salt, kp.body.iterations, skBytes);
            return server.call('POST', '/api/auth/login', { body: { username, auth_key: authKey } });
        };

        // 1) Flag true: register two accounts, give the first identity +
        //    Recovery Key + Secret Key, leave the second without any Secret Key
        //    state (to exercise the always-mounted DELETE not_enabled path).
        const username = 'toggle-sk';
        const password = 'toggle-password-1';
        const creds = scheme3Credentials(password);
        const reg = await on.call('POST', '/api/auth/register', {
            body: {
                username,
                email: `${username}@x.invalid`,
                auth_key: creds.authKey,
                kdf_salt: creds.salt,
                kdf_iterations: KDF_ITERATIONS,
            },
        });
        assert.equal(reg.status, 201, JSON.stringify(reg.body));
        const login = await on.call('POST', '/api/auth/login', { body: { username, auth_key: creds.authKey } });
        assert.equal(login.status, 200, JSON.stringify(login.body));

        const material = await makeIdentityMaterial();
        const wrapped = scheme3Identity(
            material.pkcs8B64,
            material.publicKeyB64,
            password,
            IDENTITY_KDF_NAME,
            null,
            creds.salt
        );
        const idPut = await on.call('PUT', '/api/me/identity-key', { token: login.body.token, body: wrapped });
        assert.equal(idPut.status, 200, JSON.stringify(idPut.body));
        const rk = newRecoveryKeyFor(material.publicKeyB64);
        const rkPut = await on.call('PUT', '/api/me/recovery-key', {
            token: login.body.token,
            body: { current_auth_key: creds.authKey, ...rk.body },
        });
        assert.equal(rkPut.status, 200, JSON.stringify(rkPut.body));

        const s = {
            username,
            password,
            userId: login.body.id,
            salt: creds.salt,
            authKey: creds.authKey,
            skBytes: null,
            token: login.body.token,
            pkcs8B64: material.pkcs8B64,
            publicKeyB64: material.publicKeyB64,
            recoveryAuthKey: rk.recoveryAuthKey,
            recoveryRecord: rk.body.record,
        };
        const enablePayload = buildChangePayload(s, 'enable');
        const enabled = await on.call('POST', '/api/me/secret-key', {
            token: s.token,
            body: enablePayload.body,
        });
        assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
        assert.deepEqual(Object.keys(enabled.body).sort(), SK_SUCCESS_KEYS);
        applyChange(s, 'enable', enablePayload.body, enablePayload.newSk, enabled.body.token);
        const enabledSk = s.skBytes;
        assert.equal(raw('SELECT secret_key_enabled FROM users WHERE username = ?', username).secret_key_enabled, 1);

        const nkUsername = 'toggle-nokey';
        const nkPassword = 'toggle-nokey-password-1';
        const nkCreds = scheme3Credentials(nkPassword);
        const nkReg = await on.call('POST', '/api/auth/register', {
            body: {
                username: nkUsername,
                email: `${nkUsername}@x.invalid`,
                auth_key: nkCreds.authKey,
                kdf_salt: nkCreds.salt,
                kdf_iterations: KDF_ITERATIONS,
            },
        });
        assert.equal(nkReg.status, 201, JSON.stringify(nkReg.body));

        const beforeToggle = snapshot(s.userId);
        await on.stop();

        // 2) Restart the SAME database with the flag false.
        off = await bootServer(toggleDb, toggleDir, { SECRET_KEY_UPGRADE_ENABLED: 'false' });
        assertUnchanged(beforeToggle, snapshot(s.userId), 'restart with the flag off');

        // Existing Secret Key login works; the same login without the key is
        // the one generic 401 (no state leak).
        const skLogin = await loginAt(off, username, password, enabledSk);
        assert.equal(skLogin.status, 200, JSON.stringify(skLogin.body));
        assertNoSkState(skLogin.body, 'flag-off toggled SK login');
        const noKeyLogin = await loginAt(off, username, password, null);
        assert.equal(noKeyLogin.status, 401, JSON.stringify(noKeyLogin.body));
        assert.deepEqual(noKeyLogin.body, GENERIC_LOGIN_FAILURE);

        // Recovery with a new Secret Key still works while the flag is false.
        const start = await off.call('POST', '/api/auth/recovery/start', {
            body: { username: s.username, recovery_auth_key: s.recoveryAuthKey },
        });
        assert.equal(start.status, 200, JSON.stringify(start.body));
        const newPassword = 'toggle-recovered-password-1';
        const completePayload = buildCompletePayload(s, {
            ticket: start.body.ticket,
            newPassword,
            includeNewSecretKey: true,
            newSecretKey: true,
        });
        const complete = await off.call('POST', '/api/auth/recovery/complete', {
            body: completePayload.body,
        });
        assert.equal(complete.status, 200, JSON.stringify(complete.body));
        assertNoSkState(complete.body, 'flag-off toggled recovery complete');
        assert.equal(raw('SELECT secret_key_enabled FROM users WHERE id = ?', s.userId).secret_key_enabled, 1);
        assert.equal(raw('SELECT COUNT(*) AS n FROM recovery_keys WHERE user_id = ?', s.userId).n, 1);
        s.password = newPassword;
        s.salt = completePayload.body.new_kdf_salt;
        s.authKey = completePayload.body.new_auth_key;
        s.skBytes = completePayload.newSk;
        s.token = complete.body.token;
        s.recoveryAuthKey = completePayload.newRecoveryKey.recoveryAuthKey;
        s.recoveryRecord = completePayload.newRecoveryKey.body.record;

        const recoveredLogin = await loginAt(off, username, newPassword, s.skBytes);
        assert.equal(recoveredLogin.status, 200, JSON.stringify(recoveredLogin.body));
        assert.deepEqual(
            await loginAt(off, username, newPassword, null).then((r) => ({ status: r.status, body: r.body })),
            { status: 401, body: GENERIC_LOGIN_FAILURE },
            'recovered account still requires its Secret Key'
        );

        // Identity rotation also works while the flag is false: because the
        // account's Secret Key is still on, the rotation atomically replaces
        // the identity wrapper and its Recovery Key record bound to the new
        // public key, keeps the flag on, and records the rotation event.
        const freshIdentity = await makeIdentityMaterial();
        const rotatedWrapper = scheme3Identity(
            freshIdentity.pkcs8B64,
            freshIdentity.publicKeyB64,
            newPassword,
            IDENTITY_KDF_NAME,
            s.skBytes,
            s.salt
        );
        const identBefore = await off.call('GET', '/api/me/identity-key', { token: s.token });
        assert.equal(identBefore.status, 200, JSON.stringify(identBefore.body));
        const rotatedRk = newRecoveryKeyFor(freshIdentity.publicKeyB64);
        const rotated = await off.call('POST', '/api/me/identity-key/rotate', {
            token: s.token,
            body: {
                current_auth_key: s.authKey,
                expected_public_key: identBefore.body.publicKey,
                expected_updated_at: identBefore.body.updatedAt,
                identity: rotatedWrapper,
                new_recovery_key: rotatedRk.body,
            },
        });
        assert.equal(rotated.status, 200, JSON.stringify(rotated.body));
        assert.equal(raw('SELECT secret_key_enabled FROM users WHERE id = ?', s.userId).secret_key_enabled, 1);
        assert.equal(raw('SELECT public_key FROM identity_keys WHERE user_id = ?', s.userId).public_key, freshIdentity.publicKeyB64);
        assert.equal(raw('SELECT public_key FROM recovery_keys WHERE user_id = ?', s.userId).public_key, freshIdentity.publicKeyB64);
        assert.equal(raw('SELECT COUNT(*) AS n FROM recovery_keys WHERE user_id = ?', s.userId).n, 1);
        s.pkcs8B64 = freshIdentity.pkcs8B64;
        s.publicKeyB64 = freshIdentity.publicKeyB64;
        s.recoveryAuthKey = rotatedRk.recoveryAuthKey;
        s.recoveryRecord = rotatedRk.body.record;

        const eventsWhileOn = await off.call('GET', '/api/me/security-events', { token: s.token });
        assert.equal(eventsWhileOn.status, 200, JSON.stringify(eventsWhileOn.body));
        const kindsWhileOn = eventsWhileOn.body.events.map((e) => e.kind);
        for (const kind of ['secret_key_enabled', 'secret_key_recovery_reset', 'identity_rotated']) {
            assert.ok(kindsWhileOn.includes(kind), `flag-off events must include ${kind}: ${kindsWhileOn.join(',')}`);
        }
        for (const ev of eventsWhileOn.body.events) {
            assert.deepEqual(Object.keys(ev).sort(), ['createdAt', 'kind']);
        }

        // Recovery Key DELETE is refused while the Secret Key is still on.
        const rkDeleteOn = await off.call('DELETE', '/api/me/recovery-key', {
            token: s.token,
            body: { current_auth_key: s.authKey },
        });
        assert.equal(rkDeleteOn.status, 409, JSON.stringify(rkDeleteOn.body));
        assert.equal(rkDeleteOn.body.code, 'recovery_key_required');
        assert.equal(raw('SELECT COUNT(*) AS n FROM recovery_keys WHERE user_id = ?', s.userId).n, 1);

        // POST/PUT stay unmounted (404) even with a valid session and while
        // DELETE is mounted with the same auth chain.
        for (const method of ['POST', 'PUT']) {
            const anonymous = await off.call(method, '/api/me/secret-key', { body: {} });
            assert.equal(anonymous.status, 404, `${method} anonymous must 404 while flag is off`);
            const authed = await off.call(method, '/api/me/secret-key', {
                token: s.token,
                body: buildChangePayload(s, 'rotate').body,
            });
            assert.equal(authed.status, 404, `${method} authed must 404 while flag is off`);
        }

        // 3) DELETE (disable) stays mounted and returns a zero-slot session.
        const disablePayload = buildChangePayload(s, 'disable');
        const recoveredSk = s.skBytes;
        const disabled = await off.call('DELETE', '/api/me/secret-key', {
            token: s.token,
            body: disablePayload.body,
        });
        assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
        assert.deepEqual(Object.keys(disabled.body).sort(), SK_SUCCESS_KEYS);
        assertNoSkState(disabled.body, 'flag-off disable');
        const beforeDisableToken = s.token;
        applyChange(s, 'disable', disablePayload.body, null, disabled.body.token);
        assert.equal(raw('SELECT secret_key_enabled FROM users WHERE id = ?', s.userId).secret_key_enabled, 0);
        assert.equal((await off.call('GET', '/api/me', { token: beforeDisableToken })).status, 401, 'disable revokes the old session');
        assert.equal((await off.call('GET', '/api/me', { token: s.token })).status, 200);

        const zeroSlotLogin = await loginAt(off, username, newPassword, null);
        assert.equal(zeroSlotLogin.status, 200, JSON.stringify(zeroSlotLogin.body));
        assert.deepEqual(
            await loginAt(off, username, newPassword, recoveredSk).then((r) => r.status),
            401,
            'the old Secret Key slot no longer logs in after zero-slot disable'
        );
        const identityAfterDisable = await off.call('GET', '/api/me/identity-key', { token: s.token });
        assert.equal(identityAfterDisable.status, 200, JSON.stringify(identityAfterDisable.body));
        const zeroWrapper = {
            encryptedPrivateKey: raw('SELECT encrypted_private_key FROM identity_keys WHERE user_id = ?', s.userId).encrypted_private_key,
            kdfParams: JSON.parse(raw('SELECT kdf_params FROM identity_keys WHERE user_id = ?', s.userId).kdf_params),
            salt: raw('SELECT salt FROM identity_keys WHERE user_id = ?', s.userId).salt,
            iv: raw('SELECT iv FROM identity_keys WHERE user_id = ?', s.userId).iv,
        };
        assert.equal(unwrapScheme3Identity(zeroWrapper, newPassword, null), s.pkcs8B64);

        // Once disabled, Recovery Key DELETE succeeds.
        const rkDeleteOff = await off.call('DELETE', '/api/me/recovery-key', {
            token: s.token,
            body: { current_auth_key: s.authKey },
        });
        assert.equal(rkDeleteOff.status, 200, JSON.stringify(rkDeleteOff.body));
        assert.equal(raw('SELECT COUNT(*) AS n FROM recovery_keys WHERE user_id = ?', s.userId).n, 0);
        const eventsAfterOff = await off.call('GET', '/api/me/security-events', { token: s.token });
        assert.equal(eventsAfterOff.status, 200, JSON.stringify(eventsAfterOff.body));
        const kindsAfterOff = eventsAfterOff.body.events.map((e) => e.kind);
        for (const kind of ['secret_key_disabled', 'recovery_key_removed']) {
            assert.ok(kindsAfterOff.includes(kind), `flag-off events must include ${kind}: ${kindsAfterOff.join(',')}`);
        }

        // DELETE remains mounted for an account without a Secret Key: valid
        // shape + authentication reaches the post-auth 409 not_enabled (not
        // an unmounted 404), and the same account can still log in normally.
        const nkLogin = await loginAt(off, nkUsername, nkPassword, null);
        assert.equal(nkLogin.status, 200, JSON.stringify(nkLogin.body));
        const nkDelete = await off.call('DELETE', '/api/me/secret-key', {
            token: nkLogin.body.token,
            body: {
                current_auth_key: nkCreds.authKey,
                new_auth_key: nkCreds.authKey,
                new_kdf_salt: newKdfSalt(),
                new_kdf_iterations: KDF_ITERATIONS,
                expected_identity_public_key: crypto.randomBytes(32).toString('base64'),
                identity: {},
            },
        });
        assert.equal(nkDelete.status, 409, JSON.stringify(nkDelete.body));
        assert.equal(nkDelete.body.code, 'not_enabled');
        assert.equal(raw('SELECT secret_key_enabled FROM users WHERE username = ?', nkUsername).secret_key_enabled, 0);

        // The flag-off POST/PUT remain 404 even after disable.
        assert.equal((await off.call('POST', '/api/me/secret-key', { token: s.token, body: disablePayload.body })).status, 404);
        assert.equal((await off.call('PUT', '/api/me/secret-key', { token: s.token, body: disablePayload.body })).status, 404);
    } finally {
        if (off) await off.stop();
        else await on.stop();
    }
});

/* ------------------------------------------------------------ schema raw probes */

test('secret-key server: raw SQL triggers refuse 0->1 without a Recovery Key, allow it with a row, and never block account deletion', () => {
    const d = openRaw(dbPath);
    try {
        // Schema: flag column defaults to 0 and CHECKs still hold.
        const col = d.prepare("PRAGMA table_info(users)").all().find((c) => c.name === 'secret_key_enabled');
        assert.equal(col.dflt_value, '0');
        assert.equal(col.notnull, 1);
        assert.throws(() => d.prepare(
            "INSERT INTO users (username, email, password_hash, secret_key_enabled) VALUES ('trig-insert', 'ti@x.invalid', 'x', 1)"
        ).run(), /secret_key_enabled cannot be set on insert/);

        const u = d.prepare(
            "INSERT INTO users (username, email, password_hash) VALUES ('trig-update', 'tu@x.invalid', 'x')"
        ).run();
        const uuid = Number(u.lastInsertRowid);
        assert.throws(() => d.prepare(
            'UPDATE users SET secret_key_enabled = 1 WHERE id = ?'
        ).run(uuid), /secret_key_enabled requires a recovery_keys row/);
        assert.equal(d.prepare('SELECT secret_key_enabled FROM users WHERE id = ?').get(uuid).secret_key_enabled, 0);
        assert.throws(() => d.prepare('UPDATE users SET secret_key_enabled = 2 WHERE id = ?').run(uuid), /CHECK constraint failed/);
        assert.throws(() => d.prepare('UPDATE users SET auth_scheme = 4 WHERE id = ?').run(uuid), /CHECK constraint failed/);

        const insertRecovery = (uid) => d.prepare(`
            INSERT INTO recovery_keys (user_id, version, iv, ciphertext, public_key, recovery_auth_hash, created_at)
            VALUES (?, 1, ?, ?, ?, ?, ?)
        `).run(
            uid,
            crypto.randomBytes(12).toString('base64'),
            crypto.randomBytes(80).toString('base64'),
            crypto.randomBytes(32).toString('base64'),
            crypto.randomBytes(32).toString('hex'),
            '2026-01-01 00:00:00'
        );
        const insertUser = (username) => Number(d.prepare(
            'INSERT INTO users (username, email, password_hash) VALUES (?, ?, ?)'
        ).run(username, `${username}@x.invalid`, 'x').lastInsertRowid);

        // 0 -> 1 with a recovery row succeeds; 1 -> 1 stays allowed.
        insertRecovery(uuid);
        d.prepare('UPDATE users SET secret_key_enabled = 1 WHERE id = ?').run(uuid);
        assert.equal(d.prepare('SELECT secret_key_enabled FROM users WHERE id = ?').get(uuid).secret_key_enabled, 1);
        d.prepare('UPDATE users SET secret_key_enabled = 1 WHERE id = ?').run(uuid);
        // There is deliberately NO delete trigger on recovery_keys: raw delete works.
        d.prepare('DELETE FROM recovery_keys WHERE user_id = ?').run(uuid);
        assert.equal(d.prepare('SELECT COUNT(*) AS n FROM recovery_keys WHERE user_id = ?').get(uuid).n, 0);
        d.prepare('DELETE FROM users WHERE id = ?').run(uuid);

        // A flag=1 account with a recovery row can be deleted; FK cascade
        // removes recovery_keys and events (no delete trigger blocks this).
        const cascadeId = insertUser('trig-cascade');
        insertRecovery(cascadeId);

        // Security-event kind CHECK is shape-only: arbitrary lowercase kind
        // accepted, uppercase / too-long / non-matching shapes rejected.
        d.prepare(
            'INSERT INTO user_security_events (user_id, kind, created_at) VALUES (?, ?, ?)'
        ).run(cascadeId, 'future_secret_key_kind', '2026-01-01 00:00:00');
        assert.throws(() => d.prepare(
            'INSERT INTO user_security_events (user_id, kind, created_at) VALUES (?, ?, ?)'
        ).run(cascadeId, 'NotAllowed', '2026-01-01 00:00:00'), /CHECK constraint failed/);
        assert.throws(() => d.prepare(
            'INSERT INTO user_security_events (user_id, kind, created_at) VALUES (?, ?, ?)'
        ).run(cascadeId, 'a'.repeat(41), '2026-01-01 00:00:00'), /CHECK constraint failed/);

        d.prepare('UPDATE users SET secret_key_enabled = 1 WHERE id = ?').run(cascadeId);
        d.prepare('DELETE FROM users WHERE id = ?').run(cascadeId);
        assert.equal(d.prepare('SELECT COUNT(*) AS n FROM users WHERE id = ?').get(cascadeId).n, 0);
        assert.equal(d.prepare('SELECT COUNT(*) AS n FROM recovery_keys WHERE user_id = ?').get(cascadeId).n, 0);
        assert.equal(d.prepare('SELECT COUNT(*) AS n FROM user_security_events WHERE user_id = ?').get(cascadeId).n, 0);

        const triggerNames = d.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all().map((r) => r.name);
        assert.ok(triggerNames.includes('trg_users_secret_key_requires_recovery_insert'));
        assert.ok(triggerNames.includes('trg_users_secret_key_requires_recovery_update'));
        assert.ok(!triggerNames.some((n) => /recovery_keys.*delete/i.test(n)), 'no DELETE trigger on recovery_keys');
    } finally {
        d.close();
    }

    // The four Secret Key lifecycle kinds are allowlisted and shape-valid.
    const lifecycle = ['secret_key_enabled', 'secret_key_rotated', 'secret_key_disabled', 'secret_key_recovery_reset'];
    for (const kind of lifecycle) {
        assert.ok(securityEvents.SECURITY_EVENT_KINDS.includes(kind), `${kind} must be allowlisted`);
        assert.equal(securityEvents.isKnownSecurityEventKind(kind), true);
        assert.equal(securityEvents.isShapeValidSecurityEventKind(kind), true);
        assert.ok(kind.length <= securityEvents.SECURITY_EVENT_KIND_MAX_LENGTH);
    }
    assert.equal(securityEvents.isKnownSecurityEventKind('future_secret_key_kind'), false);
});

/* ------------------------------------------------------------ anonymous surface */

test('secret-key server: login, kdf-params and recovery start expose no Secret Key state and fail generically for flag-0 and flag-1 accounts', async () => {
    const off = await makeUser('sk-anon-off'); // identity + recovery, flag 0
    const on = await makeUser('sk-anon-on'); // identity + recovery, flag 1
    const enabled = await enableSk(on);
    assert.equal(enabled.res.status, 200, JSON.stringify(enabled.res.body));
    assertInvariant('after anonymous setup enable');
    const onSecrets = {
        zeroAuthKey: off.authKey,
        onZeroAuthKey: scheme3Credentials(on.password, on.salt, on.iterations, null).authKey,
        onSk: on.skBytes,
    };

    // kdf-params: known flag-0, known flag-1, unknown user -> same key shape,
    // no Secret Key field. Invalid username -> 400.
    for (const [name, expectedSalt] of [['sk-anon-off', off.salt], ['sk-anon-on', on.salt], ['ghost', null]]) {
        const r = await srv.call('GET', `/api/auth/kdf-params?username=${name}`);
        assert.equal(r.status, 200);
        assert.deepEqual(Object.keys(r.body).sort(), ['iterations', 'salt', 'scheme']);
        assert.equal(r.body.scheme, 3);
        if (expectedSalt) assert.equal(r.body.salt, expectedSalt);
        assertNoSkState(r.body, `kdf-params ${name}`);
    }
    assert.equal((await srv.call('GET', '/api/auth/kdf-params?username=')).status, 400);

    // Every login failure is the one generic 401 body, regardless of whether
    // the account has a Secret Key or which part was wrong.
    const failures = [];
    failures.push(await srv.call('POST', '/api/auth/login', {
        body: { username: off.username, auth_key: scheme3Credentials('wrong-password', off.salt, off.iterations).authKey },
    }), 'flag-0 wrong password');
    failures.push(await srv.call('POST', '/api/auth/login', {
        body: { username: on.username, auth_key: scheme3Credentials(on.password, on.salt, on.iterations, null).authKey },
    }), 'flag-1 zero slot (missing Secret Key)');
    failures.push(await srv.call('POST', '/api/auth/login', {
        body: { username: on.username, auth_key: scheme3Credentials(on.password, on.salt, on.iterations, crypto.randomBytes(16)).authKey },
    }), 'flag-1 wrong Secret Key');
    failures.push(await srv.call('POST', '/api/auth/login', {
        body: { username: on.username, auth_key: scheme3Credentials('wrong-password', on.salt, on.iterations, on.skBytes).authKey },
    }), 'flag-1 right Secret Key + wrong password');
    failures.push(await srv.call('POST', '/api/auth/login', {
        body: { username: 'ghost', auth_key: crypto.randomBytes(32).toString('base64url') },
    }), 'unknown user');
    for (let i = 0; i < failures.length; i += 2) {
        const res = failures[i];
        const where = failures[i + 1];
        assert.equal(res.status, 401, `${where}: ${JSON.stringify(res.body)}`);
        assert.deepEqual(res.body, GENERIC_LOGIN_FAILURE, `${where} must be the generic login failure`);
        assertNoSkState(res.body, where);
    }

    // Recovery start: valid flag-1 account returns a ticket with the same
    // shape as flag-0 and no Secret Key state; a wrong key (flag-1 or unknown)
    // is the one generic 401 body.
    const startOn = await startRecovery(on);
    assert.equal(startOn.status, 200, JSON.stringify(startOn.body));
    assertNoSkState(startOn.body, 'recovery/start valid flag-1');
    assert.deepEqual(
        Object.keys(startOn.body).sort(),
        ['expiresAtMs', 'identityPublicKey', 'record', 'status', 'ticket', 'userId']
    );
    const startOff = await startRecovery(off);
    assert.equal(startOff.status, 200);
    assertNoSkState(startOff.body, 'recovery/start valid flag-0');
    assert.deepEqual(Object.keys(startOn.body).sort(), Object.keys(startOff.body).sort());

    const badOn = await startRecovery(on, crypto.randomBytes(32).toString('base64'));
    const badOff = await startRecovery(off, crypto.randomBytes(32).toString('base64'));
    const badGhost = await srv.call('POST', '/api/auth/recovery/start', {
        body: { username: 'ghost', recovery_auth_key: crypto.randomBytes(32).toString('base64') },
    });
    for (const [res, where] of [[badOn, 'flag-1 wrong recovery key'], [badOff, 'flag-0 wrong recovery key'], [badGhost, 'ghost recovery key']]) {
        assert.equal(res.status, 401);
        assert.deepEqual(res.body, GENERIC_RECOVERY_FAILURE);
        assertNoSkState(res.body, where);
    }

    // Authenticated responses for the flag-1 account (with a real SK login)
    // carry no Secret Key state either.
    const loginOn = await loginAs(on.username, on.password, on.skBytes);
    assert.equal(loginOn.status, 200, JSON.stringify(loginOn.body));
    assertNoSkState(loginOn.body, 'flag-1 login success');
    const token = loginOn.body.token;
    for (const url of ['/api/me', '/api/me/recovery-key', '/api/me/kdf-params']) {
        const r = await srv.call('GET', url, { token });
        assert.equal(r.status, 200, `${url}: ${JSON.stringify(r.body)}`);
        assertNoSkState(r.body, `flag-1 ${url}`);
    }

    // Admin user list includes the flag-1 account but returns no state.
    const admin = await makeUser('sk-anon-admin', { identity: false, recovery: false });
    dbWrite((d) => d.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(admin.userId));
    const adminLogin = await loginAs(admin.username, admin.password, null);
    assert.equal(adminLogin.status, 200);
    const list = await srv.call('GET', '/api/admin/users', { token: adminLogin.body.token });
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.ok(JSON.stringify(list.body).includes('sk-anon-on'), 'admin list must include the flag-1 account');
    assertNoSkState(list.body, 'admin users list');

    // Every inspected failure body was identical across flag states; none of
    // the captured responses contained any Secret Key material.
    const allText = JSON.stringify([...failures, startOn.body, startOff.body, badOn.body, badOff.body, badGhost.body, loginOn.body]);
    assertNoSecretsInText(allText, onSecrets, 'anonymous responses');
});

/* ------------------------------------------------------------ account shapes */

test('secret-key server: no_identity, identity_v1 and forced password change refuse Secret Key changes', async () => {
    const noIdent = await makeUser('sk-noident', { identity: false, recovery: false });
    const dummy = await makeIdentityMaterial();
    const fake = { ...noIdent, pkcs8B64: dummy.pkcs8B64, publicKeyB64: dummy.publicKeyB64 };
    let payload = buildChangePayload(fake, 'enable');
    let before = snapshot(noIdent.userId);
    let r = await srv.call('POST', '/api/me/secret-key', { token: noIdent.token, body: payload.body });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'no_identity');
    assertUnchanged(before, snapshot(noIdent.userId), 'no_identity enable');
    assertInvariant('no_identity');

    dbWrite((d) => d.prepare(`
        INSERT INTO identity_keys (user_id, public_key, encrypted_private_key, kdf, kdf_params, salt, iv, version)
        VALUES (?, ?, 'x', 'PBKDF2-SHA-256', '{}', 'x', 'x', 1)
    `).run(noIdent.userId, dummy.publicKeyB64));
    before = snapshot(noIdent.userId);
    r = await srv.call('POST', '/api/me/secret-key', { token: noIdent.token, body: payload.body });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'identity_v1');
    assertUnchanged(before, snapshot(noIdent.userId), 'identity_v1 enable');

    const forced = await makeUser('sk-forced');
    dbWrite((d) => d.prepare('UPDATE users SET must_change_password = 1 WHERE id = ?').run(forced.userId));
    before = snapshot(forced.userId);
    payload = buildChangePayload(forced, 'enable');
    r = await srv.call('POST', '/api/me/secret-key', { token: forced.token, body: payload.body });
    assert.equal(r.status, 403, JSON.stringify(r.body));
    assert.equal(r.body.code, 'password_change_required');
    assertUnchanged(before, snapshot(forced.userId), 'forced-change enable');

    const restricted = await loginAs(forced.username, forced.password, null);
    assert.equal(restricted.status, 200);
    assert.equal(restricted.body.requiresPasswordChange, true);
    r = await srv.call('POST', '/api/me/secret-key', { token: restricted.body.token, body: payload.body });
    assert.equal(r.status, 401, JSON.stringify(r.body));
    assert.equal(dbRead('SELECT secret_key_enabled FROM users WHERE id = ?', forced.userId).secret_key_enabled, 0);
});

/* ------------------------------------------------------------ TOTP ordering + raw fields */

test('secret-key server: raw password fields are rejected and TOTP is verified before any state check', async () => {
    const s = await makeUser('sk-totp-order');
    const rawCases = [
        ['POST', 'current_password'],
        ['PUT', 'password'],
        ['DELETE', 'new_password'],
    ];
    for (const [method, field] of rawCases) {
        const r = await srv.call(method, '/api/me/secret-key', {
            token: s.token,
            body: { [field]: 'x'.repeat(14) },
        });
        assert.equal(r.status, 400, `${method} ${field}: ${JSON.stringify(r.body)}`);
        assert.equal(r.body.code, 'raw_password_rejected');
        assert.equal(r.body.error, 'Raw passwords are not accepted. Update the app.');
    }

    const totpState = await enableTotp(s);
    let before = snapshot(s.userId);

    // Missing code: 400 invalid code, account untouched, guard fails=1.
    let payload = buildChangePayload(s, 'rotate');
    let r = await srv.call('PUT', '/api/me/secret-key', { token: s.token, body: payload.body });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(r.body.error, 'Invalid verification code');
    assertUnchanged(before, snapshot(s.userId), 'rotate missing TOTP');
    assert.equal(dbRead('SELECT fails FROM totp_login_guard WHERE user_id = ?', s.userId).fails, 1);

    // Wrong code: 400 and guard fails=2.
    payload = buildChangePayload(s, 'rotate', { code: '000000' });
    r = await srv.call('PUT', '/api/me/secret-key', { token: s.token, body: payload.body });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'Invalid verification code');
    assert.equal(dbRead('SELECT fails FROM totp_login_guard WHERE user_id = ?', s.userId).fails, 2);

    // A valid recovery code passes the shared guard; only THEN does the
    // state error (rotate on flag 0 -> 409 not_enabled) appear.
    payload = buildChangePayload(s, 'rotate', { code: totpState.recoveryCodes.pop() });
    r = await srv.call('PUT', '/api/me/secret-key', { token: s.token, body: payload.body });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'not_enabled');
    assertUnchanged(before, snapshot(s.userId), 'rotate flag-0 after TOTP');

    // Wrong password + valid recovery code: 401 generated before TOTP, so
    // the valid code is not consumed and the guard is not involved.
    const wrongAuthKey = scheme3Credentials('wrong-totp-password', s.salt, s.iterations).authKey;
    payload = buildChangePayload(s, 'enable', {
        currentAuthKey: wrongAuthKey,
        code: totpState.recoveryCodes.pop(),
    });
    r = await srv.call('POST', '/api/me/secret-key', { token: s.token, body: payload.body });
    assert.equal(r.status, 401, JSON.stringify(r.body));
    assert.equal(r.body.error, 'Current password or Secret Key is incorrect.');
    assertUnchanged(before, snapshot(s.userId), 'wrong password enable');

    // Enable with a valid recovery code succeeds; apply the new slot.
    payload = buildChangePayload(s, 'enable', { code: totpState.recoveryCodes.pop() });
    r = await srv.call('POST', '/api/me/secret-key', { token: s.token, body: payload.body });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    applyChange(s, 'enable', payload.body, payload.newSk, r.body.token);
    assert.equal(dbRead('SELECT secret_key_enabled FROM users WHERE id = ?', s.userId).secret_key_enabled, 1);
    assertInvariant('TOTP enable');

    // Enable again on the enabled account: state error is returned only
    // after a valid TOTP/recovery code (409 already_enabled, not 400/401).
    before = snapshot(s.userId);
    payload = buildChangePayload(s, 'enable', { code: totpState.recoveryCodes.pop() });
    r = await srv.call('POST', '/api/me/secret-key', { token: s.token, body: payload.body });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'already_enabled');
    assertUnchanged(before, snapshot(s.userId), 'already_enabled');
    assertInvariant('TOTP already_enabled');
});

/* ------------------------------------------------------------ shared guard lockout */

test('secret-key server: wrong/missing TOTP codes lock the shared guard (429), including recovery-key DELETE', async () => {
    const s = await makeUser('sk-totp-lock');
    const fresh = await enableTotp(s);
    const codes = fresh.recoveryCodes;
    assert.ok(codes.length > 0);
    const wrongCode = totp.totpCode(fresh.secretBytes, Date.now()) === '000000' ? '111111' : '000000';

    for (let i = 1; i <= 4; i++) {
        const payload = buildChangePayload(s, 'rotate', { code: wrongCode });
        const r = await srv.call('PUT', '/api/me/secret-key', { token: s.token, body: payload.body });
        assert.equal(r.status, 400, `attempt ${i}: ${JSON.stringify(r.body)}`);
        assert.equal(r.body.error, 'Invalid verification code');
        assert.equal(dbRead('SELECT fails FROM totp_login_guard WHERE user_id = ?', s.userId).fails, i);
    }

    // Missing code counts too; the 5th failure locks the account.
    let payload = buildChangePayload(s, 'rotate');
    let r = await srv.call('PUT', '/api/me/secret-key', { token: s.token, body: payload.body });
    assert.equal(r.status, 429, JSON.stringify(r.body));
    assert.equal(dbRead('SELECT fails FROM totp_login_guard WHERE user_id = ?', s.userId).fails, 5);

    // Even a valid recovery code is refused while locked.
    payload = buildChangePayload(s, 'rotate', { code: codes.pop() });
    r = await srv.call('PUT', '/api/me/secret-key', { token: s.token, body: payload.body });
    assert.equal(r.status, 429, JSON.stringify(r.body));
    assert.equal(r.body.error, 'Too many verification attempts');

    // The SAME guard refuses recovery-key DELETE (not the rate limiter; the
    // recovery-key budget is separate and has not been exhausted).
    const del = await srv.call('DELETE', '/api/me/recovery-key', {
        token: s.token,
        body: { current_auth_key: s.authKey },
    });
    assert.equal(del.status, 429, JSON.stringify(del.body));
    assert.equal(del.body.error, 'Too many verification attempts');
    assert.equal(dbRead('SELECT COUNT(*) AS n FROM recovery_keys WHERE user_id = ?', s.userId).n, 1);

    // A non-sensitive read is still allowed: the lock is the TOTP guard, not
    // a blanket account block.
    const status = await srv.call('GET', '/api/me/recovery-key', { token: s.token });
    assert.equal(status.status, 200);
});

/* ------------------------------------------------------------ dedicated rate limiter */

test('secret-key server: the dedicated limiter allows 10 settings attempts, then 429s all three methods without touching the recovery-key budget', async () => {
    const s = await makeUser('sk-rate-limit');
    const wrongAuthKey = scheme3Credentials('wrong-rate-password', s.salt, s.iterations).authKey;
    const payload = buildChangePayload(s, 'enable', { currentAuthKey: wrongAuthKey });
    const before = snapshot(s.userId);

    for (let i = 1; i <= 10; i++) {
        const r = await srv.call('POST', '/api/me/secret-key', { token: s.token, body: payload.body });
        assert.equal(r.status, 401, `attempt ${i}: ${r.status} ${JSON.stringify(r.body)}`);
        assert.equal(r.body.error, 'Current password or Secret Key is incorrect.');
    }
    assertUnchanged(before, snapshot(s.userId), 'rate-limited attempts');

    // 11th request on a DIFFERENT method shares the same namespace.
    const eleventh = await srv.call('PUT', '/api/me/secret-key', { token: s.token, body: payload.body });
    assert.equal(eleventh.status, 429, JSON.stringify(eleventh.body));
    assert.equal(eleventh.body.error, 'Too many requests, please try again later');

    const twelfth = await srv.call('DELETE', '/api/me/secret-key', { token: s.token, body: payload.body });
    assert.equal(twelfth.status, 429, JSON.stringify(twelfth.body));

    // Separate counter namespace: recovery-key settings still have their own
    // budget (GET is 200; auth is not attempted here).
    const rk = await srv.call('GET', '/api/me/recovery-key', { token: s.token });
    assert.equal(rk.status, 200, JSON.stringify(rk.body));
    assertInvariant('rate limiter');
});

/* ------------------------------------------------------------ lifecycle: enable */

test('secret-key server: enable refusals leave the account byte-unchanged; enable commits atomically, writes one event and revokes old sessions', async () => {
    const s = await makeUser('sk-life', { identity: true, recovery: false });
    life = s;
    let before = snapshot(s.userId);
    let payload, r;

    // rotate/disable on flag 0 -> 409 not_enabled, nothing changes.
    payload = buildChangePayload(s, 'rotate');
    r = await srv.call('PUT', '/api/me/secret-key', { token: s.token, body: payload.body });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'not_enabled');
    assertUnchanged(before, snapshot(s.userId), 'rotate flag-0');

    payload = buildChangePayload(s, 'disable');
    r = await srv.call('DELETE', '/api/me/secret-key', { token: s.token, body: payload.body });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'not_enabled');
    assertUnchanged(before, snapshot(s.userId), 'disable flag-0');

    // enable without a Recovery Key -> 409 recovery_key_required.
    payload = buildChangePayload(s, 'enable');
    r = await srv.call('POST', '/api/me/secret-key', { token: s.token, body: payload.body });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'recovery_key_required');
    assertUnchanged(before, snapshot(s.userId), 'enable no recovery key');

    // Wrong current credential -> generic 401.
    const wrongAuthKey = scheme3Credentials('wrong-life-password', s.salt, s.iterations).authKey;
    payload = buildChangePayload(s, 'enable', { currentAuthKey: wrongAuthKey });
    r = await srv.call('POST', '/api/me/secret-key', { token: s.token, body: payload.body });
    assert.equal(r.status, 401, JSON.stringify(r.body));
    assert.equal(r.body.error, 'Current password or Secret Key is incorrect.');
    assertUnchanged(before, snapshot(s.userId), 'enable wrong password');

    // Install the Recovery Key prerequisite (same session, separate limiter).
    const rk = await setRecoveryFor(s);
    assertInvariant('after recovery key set');
    before = snapshot(s.userId);

    // Salt reuse -> 400 salt_reuse.
    payload = buildChangePayload(s, 'enable', { newSalt: s.salt });
    r = await srv.call('POST', '/api/me/secret-key', { token: s.token, body: payload.body });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(r.body.code, 'salt_reuse');
    assertUnchanged(before, snapshot(s.userId), 'enable salt reuse');

    // new_auth_key === current_auth_key -> 400 credentials_unchanged.
    payload = buildChangePayload(s, 'enable', { newAuthKey: s.authKey });
    r = await srv.call('POST', '/api/me/secret-key', { token: s.token, body: payload.body });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(r.body.code, 'credentials_unchanged');
    assertUnchanged(before, snapshot(s.userId), 'enable credentials unchanged');

    // Expected public key mismatch -> 409 conflict.
    payload = buildChangePayload(s, 'enable', { expectedPublicKey: crypto.randomBytes(32).toString('base64') });
    r = await srv.call('POST', '/api/me/secret-key', { token: s.token, body: payload.body });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'conflict');
    assertUnchanged(before, snapshot(s.userId), 'enable expected public key mismatch');

    // Malformed wrapper (salt does not match new_kdf_salt) -> 400 invalid_request.
    payload = buildChangePayload(s, 'enable');
    payload.body.identity = { ...payload.body.identity, salt: crypto.randomBytes(16).toString('base64') };
    r = await srv.call('POST', '/api/me/secret-key', { token: s.token, body: payload.body });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(r.body.code, 'invalid_request');
    assertUnchanged(before, snapshot(s.userId), 'enable malformed wrapper');

    // Successful enable. Capture the response headers directly to assert
    // `Cache-Control: no-store`, and pin the exact response key set.
    payload = buildChangePayload(s, 'enable');
    const oldToken = s.token;
    const rawRes = await fetch(`${srv.base}/api/me/secret-key`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${oldToken}` },
        body: JSON.stringify(payload.body),
    });
    const body = await rawRes.json();
    assert.equal(rawRes.status, 200, JSON.stringify(body));
    assert.equal(rawRes.headers.get('cache-control'), 'no-store');
    assert.deepEqual(Object.keys(body).sort(), SK_SUCCESS_KEYS);
    assertNoSkState(body, 'enable success response');
    assert.equal(body.success, true);
    assert.equal(body.id, s.userId);
    assert.equal(body.auth_scheme, 3);
    applyChange(s, 'enable', payload.body, payload.newSk, body.token);

    const after = snapshot(s.userId);
    assert.equal(after.user.secret_key_enabled, 1);
    assert.equal(after.user.kdf_salt, payload.body.new_kdf_salt);
    assert.equal(after.user.kdf_iterations, KDF_ITERATIONS);
    assert.notEqual(after.user.password_hash, before.user.password_hash);
    assert.equal(after.user.token_version, before.user.token_version + 1);
    assertInvariant('after enable');
    assert.equal(after.recovery.recovery_auth_hash, before.recovery.recovery_auth_hash, 'enable must not touch the recovery record');
    assert.deepEqual(after.events.map((e) => e.kind), ['recovery_key_set', 'secret_key_enabled']);
    assert.equal(after.identity.version, 3);
    assert.equal(after.identity.salt, payload.body.new_kdf_salt);
    const unwrapped = unwrapScheme3Identity(
        { encryptedPrivateKey: after.identity.encrypted_private_key, kdfParams: JSON.parse(after.identity.kdf_params), salt: after.identity.salt, iv: after.identity.iv },
        s.password,
        payload.newSk
    );
    assert.equal(unwrapped, s.pkcs8B64);
    assert.throws(() => unwrapScheme3Identity(
        { encryptedPrivateKey: after.identity.encrypted_private_key, kdfParams: JSON.parse(after.identity.kdf_params), salt: after.identity.salt, iv: after.identity.iv },
        s.password,
        null
    ), 'wrapper must not open with the zero slot');

    // Old session token is revoked by the token_version bump; new token works.
    assert.equal((await srv.call('GET', '/api/me', { token: oldToken })).status, 401);
    assert.equal((await srv.call('GET', '/api/me', { token: s.token })).status, 200);

    // Login: zero slot fails generically, the new Secret Key succeeds.
    const zeroLogin = await loginAs(s.username, s.password, null);
    assert.equal(zeroLogin.status, 401, JSON.stringify(zeroLogin.body));
    assert.deepEqual(zeroLogin.body, GENERIC_LOGIN_FAILURE);
    assertNoSkState(zeroLogin.body, 'zero-slot login after enable');
    const skLogin = await loginAs(s.username, s.password, payload.newSk);
    assert.equal(skLogin.status, 200, JSON.stringify(skLogin.body));
    assertNoSkState(skLogin.body, 'SK login after enable');

    // Events endpoint shows the lifecycle kind, with only kind/createdAt fields.
    const eventsRes = await srv.call('GET', '/api/me/security-events', { token: s.token });
    assert.equal(eventsRes.status, 200);
    assert.deepEqual(eventsRes.body.events.map((e) => e.kind), ['secret_key_enabled', 'recovery_key_set']);
    for (const ev of eventsRes.body.events) {
        assert.deepEqual(Object.keys(ev).sort(), ['createdAt', 'kind']);
    }

    // No secret material in the server log.
    assertNoSecretsInText(srv.log(), {
        password: s.password,
        zeroAuthKey: before.user.password_hash,
        newAuthKey: payload.body.new_auth_key,
        newSalt: payload.body.new_kdf_salt,
        sk: payload.newSk,
        wrapperCiphertext: payload.body.identity.encryptedPrivateKey,
        recoveryAuthKey: rk.recoveryAuthKey,
        recoveryCiphertext: rk.body.record.ciphertext,
    }, 'server log after enable');

    // Fresh limiter budget for the rotate/disable phase on the same account.
    await rebootMain();
    assert.equal((await srv.call('GET', '/api/me', { token: s.token })).status, 200, 'session survives reboot');
});

/* ------------------------------------------------------------ lifecycle: rotate + disable */

test('secret-key server: rotate changes the Secret Key with CAS/event/revocation; disable returns to zero slot; Recovery Key delete is refused while on and allowed after', async () => {
    const s = life;
    assert.ok(s?.skBytes, 'lifecycle account must have a Secret Key');
    let before = snapshot(s.userId);
    let payload, r, after;

    // The current credential still authenticates (control for the stale key
    // attempts below): a valid rotate request succeeds and updates the session.
    const currentAuthKey = s.authKey;
    const oldToken = s.token;
    const oldSk = s.skBytes;
    payload = buildChangePayload(s, 'rotate');
    r = await srv.call('PUT', '/api/me/secret-key', { token: s.token, body: payload.body });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(Object.keys(r.body).sort(), SK_SUCCESS_KEYS);
    assertNoSkState(r.body, 'rotate success');
    applyChange(s, 'rotate', payload.body, payload.newSk, r.body.token);
    after = snapshot(s.userId);
    assert.equal(after.user.secret_key_enabled, 1);
    assert.equal(after.user.kdf_salt, payload.body.new_kdf_salt);
    assert.equal(after.user.token_version, before.user.token_version + 1);
    assertInvariant('after rotate');
    assert.equal(after.recovery.recovery_auth_hash, before.recovery.recovery_auth_hash, 'rotate must not touch recovery record');
    assert.deepEqual(after.events.map((e) => e.kind).slice(-1), ['secret_key_rotated']);
    const unwrapped = unwrapScheme3Identity(
        { encryptedPrivateKey: after.identity.encrypted_private_key, kdfParams: JSON.parse(after.identity.kdf_params), salt: after.identity.salt, iv: after.identity.iv },
        s.password,
        payload.newSk
    );
    assert.equal(unwrapped, s.pkcs8B64);

    // Old token is revoked; old Secret Key no longer logs in (with the current
    // kdf-params salt), new Secret Key does.
    assert.equal((await srv.call('GET', '/api/me', { token: oldToken })).status, 401);
    assert.equal((await loginAs(s.username, s.password, oldSk)).status, 401);
    assert.equal((await loginAs(s.username, s.password, payload.newSk)).status, 200);

    // Pre-rotation authKey (not derived from the new account salt) is stale: 401.
    payload = buildChangePayload(s, 'rotate', { currentAuthKey: currentAuthKey });
    before = snapshot(s.userId);
    r = await srv.call('PUT', '/api/me/secret-key', { token: s.token, body: payload.body });
    assert.equal(r.status, 401, JSON.stringify(r.body));
    assert.equal(r.body.error, 'Current password or Secret Key is incorrect.');
    assertUnchanged(before, snapshot(s.userId), 'rotate with stale authKey');

    // Rotate-specific refusals: salt reuse, malformed wrapper, expected-key mismatch.
    payload = buildChangePayload(s, 'rotate', { newSalt: s.salt });
    r = await srv.call('PUT', '/api/me/secret-key', { token: s.token, body: payload.body });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(r.body.code, 'salt_reuse');
    assertUnchanged(before, snapshot(s.userId), 'rotate salt reuse');

    payload = buildChangePayload(s, 'rotate');
    payload.body.identity = { ...payload.body.identity, version: 2 };
    r = await srv.call('PUT', '/api/me/secret-key', { token: s.token, body: payload.body });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(r.body.code, 'invalid_request');
    assertUnchanged(before, snapshot(s.userId), 'rotate malformed wrapper');

    payload = buildChangePayload(s, 'rotate', { expectedPublicKey: crypto.randomBytes(32).toString('base64') });
    r = await srv.call('PUT', '/api/me/secret-key', { token: s.token, body: payload.body });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'conflict');
    assertUnchanged(before, snapshot(s.userId), 'rotate expected public key mismatch');

    // DELETE /api/me/recovery-key is refused while the Secret Key is on:
    // 409 recovery_key_required, no row delete, no recovery_key_removed event.
    const recoveryBefore = dbRead('SELECT * FROM recovery_keys WHERE user_id = ?', s.userId);
    const eventsBefore = dbAll('SELECT id, kind FROM user_security_events WHERE user_id = ? ORDER BY id', s.userId);
    r = await srv.call('DELETE', '/api/me/recovery-key', {
        token: s.token,
        body: { current_auth_key: s.authKey },
    });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'recovery_key_required');
    assert.deepEqual(dbRead('SELECT * FROM recovery_keys WHERE user_id = ?', s.userId), recoveryBefore);
    assert.deepEqual(dbAll('SELECT id, kind FROM user_security_events WHERE user_id = ? ORDER BY id', s.userId), eventsBefore);
    assertInvariant('recovery delete refused while on');

    // Disable: stale authKey -> 401; salt reuse -> 400; malformed wrapper -> 400;
    // wrong expected key -> 409; each leaves state unchanged.
    before = snapshot(s.userId);
    const staleAuthKey = currentAuthKey; // superseded by the rotate above
    payload = buildChangePayload(s, 'disable', { currentAuthKey: staleAuthKey });
    r = await srv.call('DELETE', '/api/me/secret-key', { token: s.token, body: payload.body });
    assert.equal(r.status, 401, JSON.stringify(r.body));
    assert.equal(r.body.error, 'Current password or Secret Key is incorrect.');
    assertUnchanged(before, snapshot(s.userId), 'disable stale authKey');

    payload = buildChangePayload(s, 'disable', { newSalt: s.salt });
    r = await srv.call('DELETE', '/api/me/secret-key', { token: s.token, body: payload.body });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(r.body.code, 'salt_reuse');
    assertUnchanged(before, snapshot(s.userId), 'disable salt reuse');

    payload = buildChangePayload(s, 'disable');
    payload.body.identity = { ...payload.body.identity, salt: crypto.randomBytes(16).toString('base64') };
    r = await srv.call('DELETE', '/api/me/secret-key', { token: s.token, body: payload.body });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(r.body.code, 'invalid_request');
    assertUnchanged(before, snapshot(s.userId), 'disable malformed wrapper');

    payload = buildChangePayload(s, 'disable', { expectedPublicKey: crypto.randomBytes(32).toString('base64') });
    r = await srv.call('DELETE', '/api/me/secret-key', { token: s.token, body: payload.body });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'conflict');
    assertUnchanged(before, snapshot(s.userId), 'disable expected public key mismatch');

    // Successful disable: zero slot, flag 0, event, token revocation, identity
    // re-wrapped under the zero slot.
    const oldSkToken = s.token;
    payload = buildChangePayload(s, 'disable');
    const rawRes = await fetch(`${srv.base}/api/me/secret-key`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${oldSkToken}` },
        body: JSON.stringify(payload.body),
    });
    const disableBody = await rawRes.json();
    assert.equal(rawRes.status, 200, JSON.stringify(disableBody));
    assert.equal(rawRes.headers.get('cache-control'), 'no-store');
    assert.deepEqual(Object.keys(disableBody).sort(), SK_SUCCESS_KEYS);
    assertNoSkState(disableBody, 'disable success');
    applyChange(s, 'disable', payload.body, payload.newSk, disableBody.token);
    after = snapshot(s.userId);
    assert.equal(after.user.secret_key_enabled, 0);
    assert.equal(after.user.kdf_salt, payload.body.new_kdf_salt);
    assert.equal(after.user.token_version, before.user.token_version + 1);
    assertInvariant('after disable');
    assert.equal(after.recovery.recovery_auth_hash, before.recovery.recovery_auth_hash);
    assert.deepEqual(after.events.map((e) => e.kind).slice(-1), ['secret_key_disabled']);
    assert.equal((await srv.call('GET', '/api/me', { token: oldSkToken })).status, 401);
    assert.equal((await loginAs(s.username, s.password, null)).status, 200);
    assert.equal((await loginAs(s.username, s.password, oldSk)).status, 401);
    const disabledWrapper = {
        encryptedPrivateKey: after.identity.encrypted_private_key,
        kdfParams: JSON.parse(after.identity.kdf_params),
        salt: after.identity.salt,
        iv: after.identity.iv,
    };
    assert.equal(unwrapScheme3Identity(disabledWrapper, s.password, null), s.pkcs8B64);
    assert.throws(() => unwrapScheme3Identity(disabledWrapper, s.password, oldSk));

    // Log contains no Secret Key material from the rotate/disable phase.
    assertNoSecretsInText(srv.log(), {
        sk: oldSk,
        newAuthKey: s.authKey,
        password: s.password,
        wrapperCiphertext: after.identity.encrypted_private_key,
    }, 'server log after rotate/disable');

    // Fresh limiter budget for the post-disable checks on the same account.
    await rebootMain();

    // With flag 0, rotate/disable are 409 not_enabled; the Recovery Key can now
    // be deleted and the account has no Secret Key state left.
    before = snapshot(s.userId);
    payload = buildChangePayload(s, 'rotate');
    r = await srv.call('PUT', '/api/me/secret-key', { token: s.token, body: payload.body });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'not_enabled');
    assertUnchanged(before, snapshot(s.userId), 'rotate after disable');

    payload = buildChangePayload(s, 'disable');
    r = await srv.call('DELETE', '/api/me/secret-key', { token: s.token, body: payload.body });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'not_enabled');
    assertUnchanged(before, snapshot(s.userId), 'disable after disable');

    r = await srv.call('DELETE', '/api/me/recovery-key', {
        token: s.token,
        body: { current_auth_key: s.authKey },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(dbRead('SELECT COUNT(*) AS n FROM recovery_keys WHERE user_id = ?', s.userId).n, 0);
    assertInvariant('after recovery delete');
});

/* ------------------------------------------------------------ recovery with Secret Key */

test('secret-key server: /complete on a flag-1 account requires new_secret_key:true, keeps the ticket on 409, then atomically resets credentials and events', async () => {
    const s = await makeUser('sk-rec-on');
    const enabled = await enableSk(s);
    assert.equal(enabled.res.status, 200, JSON.stringify(enabled.res.body));
    assertInvariant('rec-on enabled');

    const start = await startRecovery(s);
    assert.equal(start.status, 200, JSON.stringify(start.body));
    const ticket = start.body.ticket;
    const newPassword = 'sk-rec-on-new-password-1';

    // 1) missing new_secret_key -> 409 secret_key_required, no writes, ticket intact.
    let before = snapshot(s.userId);
    let payload = buildCompletePayload(s, { ticket, newPassword });
    let r = await srv.call('POST', '/api/auth/recovery/complete', { body: payload.body });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'secret_key_required');
    assert.equal(r.body.error, 'This account has a Secret Key. Create a new one to finish recovering.');
    // The controlled recovery error exposes only code/error (no account state,
    // no requested Secret Key material, no ticket).
    assert.deepEqual(Object.keys(r.body).sort(), ['code', 'error']);
    assertUnchanged(before, snapshot(s.userId), 'complete missing new_secret_key');
    assert.equal(snapshot(s.userId).attempts[0].ticket_used_at_ms, null, 'ticket must not be consumed by a 409');

    // 2) explicit false -> 409, same shape/error.
    payload = buildCompletePayload(s, { ticket, newPassword, includeNewSecretKey: true, newSecretKey: false });
    r = await srv.call('POST', '/api/auth/recovery/complete', { body: payload.body });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'secret_key_required');
    assertUnchanged(before, snapshot(s.userId), 'complete new_secret_key false');

    // 3) non-boolean -> 400 invalid_request, ticket untouched.
    payload = buildCompletePayload(s, { ticket, newPassword, includeNewSecretKey: true, newSecretKey: 'true' });
    r = await srv.call('POST', '/api/auth/recovery/complete', { body: payload.body });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(r.body.code, 'invalid_request');
    assertUnchanged(before, snapshot(s.userId), 'complete non-boolean new_secret_key');

    // 4) true with a valid payload commits atomically.
    payload = buildCompletePayload(s, { ticket, newPassword, includeNewSecretKey: true, newSecretKey: true });
    const rawRes = await fetch(`${srv.base}/api/auth/recovery/complete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload.body),
    });
    const completeBody = await rawRes.json();
    assert.equal(rawRes.status, 200, JSON.stringify(completeBody));
    assert.equal(rawRes.headers.get('cache-control'), 'no-store');
    assertNoSkState(completeBody, 'complete success');
    const oldToken = s.token;
    const after = snapshot(s.userId);
    assert.equal(after.user.secret_key_enabled, 1, 'flag must stay 1 after forced-new-key recovery');
    assert.equal(after.user.kdf_salt, payload.body.new_kdf_salt);
    assert.equal(after.user.token_version, before.user.token_version + 1);
    assert.equal(after.attempts.length, 0, 'ticket rows cleared after success');
    assertInvariant('after recovery complete');
    assert.equal(after.recovery.public_key, s.publicKeyB64);
    assert.notEqual(after.recovery.recovery_auth_hash, before.recovery.recovery_auth_hash);
    assert.notEqual(after.recovery.ciphertext, before.recovery.ciphertext);
    assert.equal(after.identity.public_key, s.publicKeyB64);
    assert.equal(after.identity.salt, payload.body.new_kdf_salt);
    const unwrapped = unwrapScheme3Identity(
        { encryptedPrivateKey: after.identity.encrypted_private_key, kdfParams: JSON.parse(after.identity.kdf_params), salt: after.identity.salt, iv: after.identity.iv },
        newPassword,
        payload.newSk
    );
    assert.equal(unwrapped, s.pkcs8B64);
    assert.throws(() => unwrapScheme3Identity(
        { encryptedPrivateKey: after.identity.encrypted_private_key, kdfParams: JSON.parse(after.identity.kdf_params), salt: after.identity.salt, iv: after.identity.iv },
        newPassword,
        null
    ));
    assert.deepEqual(after.events.map((e) => e.kind).slice(-2), ['recovered', 'secret_key_recovery_reset']);
    assert.equal(after.events.filter((e) => e.kind === 'secret_key_recovery_reset').length, 1);

    // Old session, old password/slot and old Recovery Key are all invalid.
    assert.equal((await srv.call('GET', '/api/me', { token: oldToken })).status, 401);
    assert.equal((await srv.call('GET', '/api/me', { token: completeBody.token })).status, 200);
    assert.equal((await loginAs(s.username, s.password, s.skBytes)).status, 401);
    assert.equal((await loginAs(s.username, newPassword, null)).status, 401);
    const newLogin = await loginAs(s.username, newPassword, payload.newSk);
    assert.equal(newLogin.status, 200, JSON.stringify(newLogin.body));
    assertNoSkState(newLogin.body, 'login after recovery');
    const oldStart = await startRecovery(s, s.recoveryAuthKey);
    assert.equal(oldStart.status, 401, JSON.stringify(oldStart.body));
    assert.deepEqual(oldStart.body, GENERIC_RECOVERY_FAILURE);

    // Replaying the spent ticket is invalid_ticket (no state leak).
    before = snapshot(s.userId);
    r = await srv.call('POST', '/api/auth/recovery/complete', { body: payload.body });
    assert.equal(r.status, 401, JSON.stringify(r.body));
    assert.equal(r.body.code, 'invalid_ticket');
    assertNoSkState(r.body, 'replayed ticket');
    assertUnchanged(before, snapshot(s.userId), 'replayed ticket');

    // Expired ticket: valid new Recovery Key starts a new ticket; force its
    // expiry raw, then true/false requests must both be the same invalid_ticket
    // error (never secret_key_required: account state cannot leak before the
    // ticket is validated).
    const newStart = await startRecovery(s, payload.newRecoveryKey.recoveryAuthKey);
    assert.equal(newStart.status, 200, JSON.stringify(newStart.body));
    const expiredTicket = newStart.body.ticket;
    dbWrite((d) => d.prepare('UPDATE recovery_attempts SET ticket_expires_at_ms = 1 WHERE user_id = ?').run(s.userId));
    before = snapshot(s.userId);
    const expiredTrue = buildCompletePayload(s, { ticket: expiredTicket, newPassword: 'expired-new-password-1', includeNewSecretKey: true, newSecretKey: true });
    const expiredFalse = buildCompletePayload(s, { ticket: expiredTicket, newPassword: 'expired-new-password-1', includeNewSecretKey: true, newSecretKey: false });
    const rt = await srv.call('POST', '/api/auth/recovery/complete', { body: expiredTrue.body });
    const rf = await srv.call('POST', '/api/auth/recovery/complete', { body: expiredFalse.body });
    assert.equal(rt.status, 401, JSON.stringify(rt.body));
    assert.equal(rf.status, 401, JSON.stringify(rf.body));
    assert.equal(rt.body.code, 'invalid_ticket');
    assert.deepEqual(rt.body, rf.body);
    assert.deepEqual(rt.body, { error: 'This recovery has expired or was already used. Start again.', code: 'invalid_ticket' });
    assertNoSkState(rt.body, 'expired ticket true');
    assertUnchanged(before, snapshot(s.userId), 'expired ticket');

    assertNoSecretsInText(srv.log(), {
        password: newPassword,
        sk: payload.newSk,
        authKey: payload.body.new_auth_key,
        ciphertext: payload.body.identity.encryptedPrivateKey,
    }, 'server log after recovery');
});

test('secret-key server: /complete on a flag-0 account refuses new_secret_key:false/true with 400 and the field-less shipped flow still succeeds', async () => {
    const s = await makeUser('sk-rec-off');
    const start = await startRecovery(s);
    assert.equal(start.status, 200, JSON.stringify(start.body));
    const ticket = start.body.ticket;
    const newPassword = 'sk-rec-off-new-password-1';
    let before = snapshot(s.userId);
    let r;

    // OFF + property present (false) -> 400 secret_key_not_enabled, no writes.
    let payload = buildCompletePayload(s, { ticket, newPassword, newSk: null, includeNewSecretKey: true, newSecretKey: false });
    // The new Secret Key bytes are intentionally present too; the server only
    // looks at the flag/field, and the account has no Secret Key.
    r = await srv.call('POST', '/api/auth/recovery/complete', { body: payload.body });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(r.body.code, 'secret_key_not_enabled');
    assert.equal(r.body.error, 'This account does not use a Secret Key. Leave it off; you can turn it on later in Settings.');
    assertNoSkState(r.body, 'complete off + field false');
    assertUnchanged(before, snapshot(s.userId), 'complete OFF false');
    assert.equal(snapshot(s.userId).attempts[0].ticket_used_at_ms, null);

    // OFF + true -> same 400 (ticket intact).
    payload = buildCompletePayload(s, { ticket, newPassword, newSk: null, includeNewSecretKey: true, newSecretKey: true });
    r = await srv.call('POST', '/api/auth/recovery/complete', { body: payload.body });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(r.body.code, 'secret_key_not_enabled');
    assertUnchanged(before, snapshot(s.userId), 'complete OFF true');

    // Field absent -> the shipped 11.4 flow still succeeds; flag stays 0 and
    // only `recovered` is recorded (no secret_key_recovery_reset).
    payload = buildCompletePayload(s, { ticket, newPassword, newSk: null });
    r = await srv.call('POST', '/api/auth/recovery/complete', { body: payload.body });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assertNoSkState(r.body, 'complete OFF field absent success');
    const after = snapshot(s.userId);
    assert.equal(after.user.secret_key_enabled, 0);
    assert.equal(after.user.kdf_salt, payload.body.new_kdf_salt);
    assert.equal(after.user.token_version, before.user.token_version + 1);
    assert.equal(after.events.filter((e) => e.kind === 'secret_key_recovery_reset').length, 0);
    assert.deepEqual(after.events.map((e) => e.kind).slice(-1), ['recovered']);
    assert.equal(after.attempts.length, 0);
    assertInvariant('OFF recovery complete');
    const offWrapper = {
        encryptedPrivateKey: after.identity.encrypted_private_key,
        kdfParams: JSON.parse(after.identity.kdf_params),
        salt: after.identity.salt,
        iv: after.identity.iv,
    };
    assert.equal(unwrapScheme3Identity(offWrapper, newPassword, null), s.pkcs8B64);
    assert.equal(after.identity.public_key, s.publicKeyB64);

    const newLogin = await loginAs(s.username, newPassword, null);
    assert.equal(newLogin.status, 200, JSON.stringify(newLogin.body));
    assert.equal((await loginAs(s.username, s.password, null)).status, 401);
    const newStart = await startRecovery(s, payload.newRecoveryKey.recoveryAuthKey);
    assert.equal(newStart.status, 200, JSON.stringify(newStart.body));
});

/* ------------------------------------------------------------ identity rotation while enabled */

test('secret-key server: identity rotation while flag=1 atomically replaces identity and Recovery Key, preserving the Secret Key state', async () => {
    const s = await makeUser('sk-rotate-id');
    const enabled = await enableSk(s);
    assert.equal(enabled.res.status, 200, JSON.stringify(enabled.res.body));
    assertInvariant('rotate-id enabled');
    const oldRecoveryAuthKey = s.recoveryAuthKey;
    const oldIdentityRow = dbRead('SELECT * FROM identity_keys WHERE user_id = ?', s.userId);
    const oldRecoveryRow = dbRead('SELECT * FROM recovery_keys WHERE user_id = ?', s.userId);

    const fresh = await makeIdentityMaterial();
    const ident = await srv.call('GET', '/api/me/identity-key', { token: s.token });
    assert.equal(ident.status, 200);
    const wrapper = scheme3Identity(
        fresh.pkcs8B64,
        fresh.publicKeyB64,
        s.password,
        IDENTITY_KDF_NAME,
        s.skBytes,
        s.salt
    );
    const newRk = newRecoveryKeyFor(fresh.publicKeyB64);
    const baseBody = {
        current_auth_key: s.authKey,
        expected_public_key: ident.body.publicKey,
        expected_updated_at: ident.body.updatedAt,
        identity: wrapper,
    };

    // A rotation without a new Recovery Key while flag=1 is refused: no window
    // without a recovery path. Nothing changes.
    let before = snapshot(s.userId);
    let r = await srv.call('POST', '/api/me/identity-key/rotate', { token: s.token, body: baseBody });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(r.body.code, 'recovery_key_record_required');
    assertUnchanged(before, snapshot(s.userId), 'rotation without new recovery key');

    // With the new record bound to the NEW public key, rotation commits. The
    // wrapper sent is under the CURRENT Secret Key slot (the server does not
    // see the slot; the flag and credentials stay valid).
    before = snapshot(s.userId);
    r = await srv.call('POST', '/api/me/identity-key/rotate', {
        token: s.token,
        body: { ...baseBody, new_recovery_key: newRk.body },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const after = snapshot(s.userId);
    assert.equal(after.user.secret_key_enabled, 1, 'flag stays on across identity rotation');
    assert.equal(after.user.kdf_salt, before.user.kdf_salt, 'rotation keeps the account salt');
    assert.equal(after.identity.public_key, fresh.publicKeyB64);
    assert.notEqual(after.identity.encrypted_private_key, oldIdentityRow.encrypted_private_key);
    assert.equal(after.recovery.public_key, fresh.publicKeyB64);
    assert.notEqual(after.recovery.recovery_auth_hash, oldRecoveryRow.recovery_auth_hash);
    assert.equal(after.recovery.recovery_auth_hash, crypto.createHash('sha256').update(Buffer.from(newRk.recoveryAuthKey, 'base64')).digest('hex'));
    assert.equal(dbRead('SELECT COUNT(*) AS n FROM recovery_keys WHERE user_id = ?', s.userId).n, 1, 'record replaced in place');
    assertInvariant('after identity rotation');

    // The new identity wrapper opens with the current Secret Key and password,
    // yields the new private key, and does not open with the zero slot.
    const freshWrapper = {
        encryptedPrivateKey: after.identity.encrypted_private_key,
        kdfParams: JSON.parse(after.identity.kdf_params),
        salt: after.identity.salt,
        iv: after.identity.iv,
    };
    assert.equal(unwrapScheme3Identity(freshWrapper, s.password, s.skBytes), fresh.pkcs8B64);
    assert.throws(() => unwrapScheme3Identity(freshWrapper, s.password, null));

    // Old Recovery Key cannot start recovery; the new one can.
    assert.equal((await startRecovery(s, oldRecoveryAuthKey)).status, 401);
    const newStart = await startRecovery(s, newRk.recoveryAuthKey);
    assert.equal(newStart.status, 200, JSON.stringify(newStart.body));
    assert.equal(newStart.body.identityPublicKey, fresh.publicKeyB64);

    // A Secret Key login still works with the (unchanged) password and SK.
    const login = await loginAs(s.username, s.password, s.skBytes);
    assert.equal(login.status, 200, JSON.stringify(login.body));
    assertNoSkState(login.body, 'login after identity rotation');
});

/* ------------------------------------------------------------ state machine */

function rawAccountRows(userId) {
    return {
        user: dbRead('SELECT * FROM users WHERE id = ?', userId) ?? null,
        identity: dbRead('SELECT * FROM identity_keys WHERE user_id = ?', userId) ?? null,
        recovery: dbRead('SELECT * FROM recovery_keys WHERE user_id = ?', userId) ?? null,
    };
}

function trackedState(s) {
    return {
        username: s.username,
        userId: s.userId,
        password: s.password,
        salt: s.salt,
        iterations: s.iterations,
        authKey: s.authKey,
        skBytes: s.skBytes ? Buffer.from(s.skBytes).toString('base64') : null,
        token: s.token,
        pkcs8B64: s.pkcs8B64,
        publicKeyB64: s.publicKeyB64,
        recoveryAuthKey: s.recoveryAuthKey,
        recoveryRecord: s.recoveryRecord,
    };
}

async function opSetRecovery(ctx, { mismatchedPublicKey = false } = {}) {
    const rk = newRecoveryKeyFor(ctx.s.publicKeyB64);
    const recordBody = mismatchedPublicKey
        ? { ...rk.body, identity_public_key: crypto.randomBytes(32).toString('base64') }
        : rk.body;
    const res = await srv.call('PUT', '/api/me/recovery-key', {
        token: ctx.s.token,
        body: { current_auth_key: ctx.s.authKey, ...recordBody },
    });
    if (res.status === 200) {
        ctx.s.recoveryAuthKey = rk.recoveryAuthKey;
        ctx.s.recoveryRecord = rk.body.record;
    }
    return res;
}

async function opRemoveRecovery(ctx) {
    const res = await srv.call('DELETE', '/api/me/recovery-key', {
        token: ctx.s.token,
        body: { current_auth_key: ctx.s.authKey },
    });
    if (res.status === 200) {
        ctx.s.recoveryAuthKey = null;
        ctx.s.recoveryRecord = null;
    }
    return res;
}

async function opEnableSk(ctx) {
    const payload = buildChangePayload(ctx.s, 'enable');
    const res = await srv.call('POST', '/api/me/secret-key', {
        token: ctx.s.token,
        body: payload.body,
    });
    if (res.status === 200) {
        assert.deepEqual(Object.keys(res.body).sort(), SK_SUCCESS_KEYS);
        applyChange(ctx.s, 'enable', payload.body, payload.newSk, res.body.token);
    }
    return res;
}

async function opRotateSk(ctx) {
    const payload = buildChangePayload(ctx.s, 'rotate');
    const res = await srv.call('PUT', '/api/me/secret-key', {
        token: ctx.s.token,
        body: payload.body,
    });
    if (res.status === 200) {
        assert.deepEqual(Object.keys(res.body).sort(), SK_SUCCESS_KEYS);
        applyChange(ctx.s, 'rotate', payload.body, payload.newSk, res.body.token);
    }
    return res;
}

async function opDisableSk(ctx) {
    const payload = buildChangePayload(ctx.s, 'disable');
    const res = await srv.call('DELETE', '/api/me/secret-key', {
        token: ctx.s.token,
        body: payload.body,
    });
    if (res.status === 200) {
        assert.deepEqual(Object.keys(res.body).sort(), SK_SUCCESS_KEYS);
        applyChange(ctx.s, 'disable', payload.body, null, res.body.token);
    }
    return res;
}

async function opRotateIdentity(ctx, { withRecoveryKey = true, recoveryPublicKey = null } = {}) {
    const fresh = await makeIdentityMaterial();
    const wrapper = scheme3Identity(
        fresh.pkcs8B64,
        fresh.publicKeyB64,
        ctx.s.password,
        IDENTITY_KDF_NAME,
        ctx.s.skBytes,
        ctx.s.salt
    );
    const identityRow = dbRead(
        'SELECT public_key, updated_at FROM identity_keys WHERE user_id = ?',
        ctx.s.userId
    );
    assert.ok(identityRow, 'identity row required for rotation');
    const newRk = newRecoveryKeyFor(fresh.publicKeyB64);
    const body = {
        current_auth_key: ctx.s.authKey,
        expected_public_key: ctx.s.publicKeyB64,
        expected_updated_at: identityRow.updated_at,
        identity: wrapper,
    };
    if (withRecoveryKey) {
        body.new_recovery_key = recoveryPublicKey
            ? { ...newRk.body, identity_public_key: recoveryPublicKey }
            : newRk.body;
    }
    const res = await srv.call('POST', '/api/me/identity-key/rotate', {
        token: ctx.s.token,
        body,
    });
    if (res.status === 200) {
        ctx.s.pkcs8B64 = fresh.pkcs8B64;
        ctx.s.publicKeyB64 = fresh.publicKeyB64;
        if (withRecoveryKey) {
            ctx.s.recoveryAuthKey = newRk.recoveryAuthKey;
            ctx.s.recoveryRecord = newRk.body.record;
        }
    }
    return res;
}

async function opStartRecovery(ctx) {
    assert.ok(ctx.s.recoveryAuthKey, 'recovery start requires a tracked Recovery Key');
    const res = await srv.call('POST', '/api/auth/recovery/start', {
        body: {
            username: ctx.s.username,
            recovery_auth_key: ctx.s.recoveryAuthKey,
        },
    });
    if (res.status === 200) {
        assert.ok(typeof res.body.ticket === 'string' && res.body.ticket.length > 0);
        ctx.ticket = res.body.ticket;
    }
    return res;
}

async function opCompleteRecovery(ctx, {
    includeNewSecretKey = false,
    newSecretKey = false,
    newSk = undefined,
} = {}) {
    assert.ok(ctx.ticket, 'recovery complete requires a ticket from start');
    const flagBefore = dbRead(
        'SELECT secret_key_enabled FROM users WHERE id = ?',
        ctx.s.userId
    ).secret_key_enabled;
    const newPassword = `sm-${ctx.name}-pw-${++ctx.passwordSeq}`;
    const options = { ticket: ctx.ticket, newPassword };
    if (newSk !== undefined) options.newSk = newSk;
    if (includeNewSecretKey) {
        options.includeNewSecretKey = true;
        options.newSecretKey = newSecretKey;
    }
    const payload = buildCompletePayload(ctx.s, options);
    const res = await srv.call('POST', '/api/auth/recovery/complete', {
        body: payload.body,
    });
    if (res.status === 200) {
        ctx.s.password = newPassword;
        ctx.s.salt = payload.body.new_kdf_salt;
        ctx.s.authKey = payload.body.new_auth_key;
        ctx.s.skBytes = flagBefore === 1 ? payload.newSk : null;
        ctx.s.token = res.body.token;
        ctx.s.recoveryAuthKey = payload.newRecoveryKey.recoveryAuthKey;
        ctx.s.recoveryRecord = payload.newRecoveryKey.body.record;
        ctx.ticket = null;
    }
    return res;
}

async function opDeleteAccount(ctx, { as = 'admin', wrongAdminAuthKey = null } = {}) {
    const token = as === 'target' ? ctx.s.token : ctx.admin.token;
    const currentAuthKey = as === 'target'
        ? ctx.s.authKey
        : (wrongAdminAuthKey ?? ctx.admin.authKey);
    const res = await srv.call('DELETE', `/api/admin/users/${ctx.s.userId}`, {
        token,
        body: { current_auth_key: currentAuthKey },
    });
    if (res.status === 200) ctx.deleted = true;
    return res;
}

/**
 * Execute one state-machine step and check the postconditions that must hold
 * after EVERY step:
 *   - raw-SQL global invariant: no users.secret_key_enabled = 1 without a
 *     matching recovery_keys row;
 *   - for a successful step: the tracked account/identity/recovery state
 *     matches the raw rows that were just read (or all three rows are gone
 *     after account deletion);
 *   - for a refused step: account, identity_keys and recovery_keys rows are
 *     byte-unchanged (full `SELECT *` equality), as are the security-event and
 *     recovery-attempt rows, and the tracked state was not mutated.
 */
async function stateStep(ctx, label, op, { expect = 'success', status = 200, code = null, error = null } = {}) {
    const beforeSnap = snapshot(ctx.s.userId);
    const beforeRows = rawAccountRows(ctx.s.userId);
    const beforeTracked = trackedState(ctx.s);
    const res = await op(ctx);

    if (expect === 'success') {
        assert.equal(res.status, status, `${label}: expected ${status}, got ${res.status}: ${JSON.stringify(res.body)}`);
        if (code !== null) assert.equal(res.body?.code, code, `${label}: ${JSON.stringify(res.body)}`);
        if (error !== null) assert.match(String(res.body?.error ?? ''), error, `${label}: ${JSON.stringify(res.body)}`);

        const afterRows = rawAccountRows(ctx.s.userId);
        if (ctx.deleted) {
            assert.equal(afterRows.user, null, `${label}: deleted users row must be gone`);
            assert.equal(afterRows.identity, null, `${label}: deleted identity_keys row must be gone`);
            assert.equal(afterRows.recovery, null, `${label}: deleted recovery_keys row must be gone`);
        } else {
            assert.ok(afterRows.user, `${label}: users row must exist`);
            assert.equal(afterRows.user.secret_key_enabled, ctx.s.skBytes ? 1 : 0, `${label}: tracked secret_key_enabled`);
            assert.equal(afterRows.user.kdf_salt, ctx.s.salt, `${label}: tracked kdf_salt`);
            assert.equal(afterRows.user.kdf_iterations, ctx.s.iterations, `${label}: tracked kdf_iterations`);
            assert.ok(afterRows.identity, `${label}: identity_keys row must exist`);
            assert.equal(afterRows.identity.version, 3, `${label}: identity must stay v3`);
            assert.equal(afterRows.identity.public_key, ctx.s.publicKeyB64, `${label}: tracked identity public key`);
            if (ctx.s.recoveryAuthKey) {
                assert.ok(afterRows.recovery, `${label}: tracked Recovery Key must have a recovery_keys row`);
                assert.equal(afterRows.recovery.public_key, ctx.s.publicKeyB64, `${label}: Recovery Key must bind the current identity`);
                assert.equal(
                    afterRows.recovery.recovery_auth_hash,
                    crypto.createHash('sha256').update(Buffer.from(ctx.s.recoveryAuthKey, 'base64')).digest('hex'),
                    `${label}: tracked Recovery Key auth key must match the row`
                );
            } else {
                assert.equal(afterRows.recovery, null, `${label}: no tracked Recovery Key means no recovery_keys row`);
            }
        }
        assertInvariant(label);
    } else {
        assert.equal(res.status, status, `${label}: expected refusal ${status}, got ${res.status}: ${JSON.stringify(res.body)}`);
        if (code !== null) assert.equal(res.body?.code, code, `${label}: ${JSON.stringify(res.body)}`);
        if (error !== null) assert.match(String(res.body?.error ?? ''), error, `${label}: ${JSON.stringify(res.body)}`);
        assertUnchanged(beforeSnap, snapshot(ctx.s.userId), label);
        assert.deepEqual(
            rawAccountRows(ctx.s.userId),
            beforeRows,
            `${label}: refused step must leave users/identity_keys/recovery_keys rows byte-unchanged`
        );
        assert.deepEqual(trackedState(ctx.s), beforeTracked, `${label}: refused step must not mutate tracked state`);
        assertInvariant(label);
    }
    return res;
}

test('secret-key state machine: many orderings of recovery setup/replace/remove, /complete, identity rotation, enable/rotate/disable, and account deletion preserve the flag=>recovery invariant and leave refusals byte-unchanged', async () => {
    await rebootMain();
    // The site allows exactly one admin (idx_users_one_admin). Earlier tests
    // in this file leave their own admin behind; hand the role to this test's
    // admin fixture (this test never inspects the earlier account).
    dbWrite((d) => d.prepare('UPDATE users SET is_admin = 0 WHERE is_admin = 1').run());
    const adminUser = await makeUser('sm-admin', { identity: false, recovery: false });
    dbWrite((d) => d.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').run(adminUser.userId));
    const adminLogin = await loginAs(adminUser.username, adminUser.password, null);
    assert.equal(adminLogin.status, 200, JSON.stringify(adminLogin.body));
    const admin = {
        ...adminUser,
        token: adminLogin.body.token,
        authKey: adminUser.authKey,
        wrongAuthKey: scheme3Credentials('wrong-sm-admin-password', adminUser.salt, adminUser.iterations).authKey,
    };

    const sequences = [
        // Ordering 1: setup -> identity rotation -> enable -> refused rotation
        // without a replacement -> rotate Secret Key -> replace recovery ->
        // identity rotation while enabled -> refused removal -> disable ->
        // remove recovery -> refused enable without recovery -> delete.
        async () => {
            const name = 'sm-flow-1';
            const s = await makeUser(name, { recovery: false });
            const ctx = { name, s, admin, deleted: false, ticket: null, passwordSeq: 0 };
            await stateStep(ctx, 'flow-1 setup recovery', (c) => opSetRecovery(c));
            await stateStep(ctx, 'flow-1 identity rotate off with new recovery', (c) => opRotateIdentity(c));
            await stateStep(ctx, 'flow-1 enable Secret Key', (c) => opEnableSk(c));
            await stateStep(
                ctx,
                'flow-1 refused identity rotate while enabled without new recovery',
                (c) => opRotateIdentity(c, { withRecoveryKey: false }),
                { expect: 'refused', status: 400, code: 'recovery_key_record_required' }
            );
            await stateStep(ctx, 'flow-1 rotate Secret Key', (c) => opRotateSk(c));
            await stateStep(ctx, 'flow-1 replace recovery while enabled', (c) => opSetRecovery(c));
            await stateStep(ctx, 'flow-1 identity rotate while enabled with new recovery', (c) => opRotateIdentity(c));
            await stateStep(
                ctx,
                'flow-1 refused remove recovery while enabled',
                (c) => opRemoveRecovery(c),
                { expect: 'refused', status: 409, code: 'recovery_key_required' }
            );
            await stateStep(ctx, 'flow-1 disable Secret Key', (c) => opDisableSk(c));
            await stateStep(ctx, 'flow-1 remove recovery', (c) => opRemoveRecovery(c));
            await stateStep(
                ctx,
                'flow-1 refused enable without recovery',
                (c) => opEnableSk(c),
                { expect: 'refused', status: 409, code: 'recovery_key_required' }
            );
            await stateStep(ctx, 'flow-1 delete account', (c) => opDeleteAccount(c));
            assert.equal(ctx.deleted, true);
        },

        // Ordering 2: refusal-first at flag 0, then setup, refused rotation
        // without a replacement, refused mismatched recovery key, recovery
        // /complete at flag 0 (refused with new_secret_key, then shipped
        // success), enable, refused removal, disable, remove, delete.
        async () => {
            const name = 'sm-flow-2';
            const s = await makeUser(name, { recovery: false });
            const ctx = { name, s, admin, deleted: false, ticket: null, passwordSeq: 0 };
            await stateStep(
                ctx,
                'flow-2 refused enable without recovery',
                (c) => opEnableSk(c),
                { expect: 'refused', status: 409, code: 'recovery_key_required' }
            );
            await stateStep(
                ctx,
                'flow-2 refused rotate while off',
                (c) => opRotateSk(c),
                { expect: 'refused', status: 409, code: 'not_enabled' }
            );
            await stateStep(
                ctx,
                'flow-2 refused disable while off',
                (c) => opDisableSk(c),
                { expect: 'refused', status: 409, code: 'not_enabled' }
            );
            await stateStep(ctx, 'flow-2 setup recovery', (c) => opSetRecovery(c));
            await stateStep(
                ctx,
                'flow-2 refused identity rotate without new recovery',
                (c) => opRotateIdentity(c, { withRecoveryKey: false }),
                { expect: 'refused', status: 400, code: 'recovery_key_record_required' }
            );
            await stateStep(
                ctx,
                'flow-2 refused recovery set with mismatched public key',
                (c) => opSetRecovery(c, { mismatchedPublicKey: true }),
                { expect: 'refused', status: 409, code: 'public_key_mismatch' }
            );
            await stateStep(ctx, 'flow-2 start recovery', (c) => opStartRecovery(c));
            await stateStep(
                ctx,
                'flow-2 refused complete at flag 0 requesting new_secret_key',
                (c) => opCompleteRecovery(c, { includeNewSecretKey: true, newSecretKey: true, newSk: null }),
                { expect: 'refused', status: 400, code: 'secret_key_not_enabled' }
            );
            await stateStep(
                ctx,
                'flow-2 complete recovery at flag 0 without new_secret_key',
                (c) => opCompleteRecovery(c, { newSk: null })
            );
            await stateStep(ctx, 'flow-2 enable Secret Key after recovery', (c) => opEnableSk(c));
            await stateStep(
                ctx,
                'flow-2 refused remove recovery while enabled',
                (c) => opRemoveRecovery(c),
                { expect: 'refused', status: 409, code: 'recovery_key_required' }
            );
            await stateStep(ctx, 'flow-2 disable Secret Key', (c) => opDisableSk(c));
            await stateStep(ctx, 'flow-2 remove recovery', (c) => opRemoveRecovery(c));
            await stateStep(ctx, 'flow-2 delete account', (c) => opDeleteAccount(c));
            assert.equal(ctx.deleted, true);
        },

        // Ordering 3: enable first, refused rotation while on without new
        // recovery, recovery /complete at flag 1 (refused without
        // new_secret_key, then forced-new-key success), rotate the new Secret
        // Key, refused double enable, disable, identity rotation off, remove
        // recovery, delete.
        async () => {
            const name = 'sm-flow-3';
            const s = await makeUser(name, { recovery: false });
            const ctx = { name, s, admin, deleted: false, ticket: null, passwordSeq: 0 };
            await stateStep(ctx, 'flow-3 setup recovery', (c) => opSetRecovery(c));
            await stateStep(ctx, 'flow-3 enable Secret Key', (c) => opEnableSk(c));
            await stateStep(
                ctx,
                'flow-3 refused identity rotate while enabled without new recovery',
                (c) => opRotateIdentity(c, { withRecoveryKey: false }),
                { expect: 'refused', status: 400, code: 'recovery_key_record_required' }
            );
            await stateStep(ctx, 'flow-3 start recovery while enabled', (c) => opStartRecovery(c));
            await stateStep(
                ctx,
                'flow-3 refused complete while enabled without new_secret_key',
                (c) => opCompleteRecovery(c, { newSk: null }),
                { expect: 'refused', status: 409, code: 'secret_key_required' }
            );
            await stateStep(
                ctx,
                'flow-3 complete recovery at flag 1 with new_secret_key:true',
                (c) => opCompleteRecovery(c, { includeNewSecretKey: true, newSecretKey: true })
            );
            await stateStep(ctx, 'flow-3 rotate Secret Key after recovery', (c) => opRotateSk(c));
            await stateStep(
                ctx,
                'flow-3 refused enable while already enabled',
                (c) => opEnableSk(c),
                { expect: 'refused', status: 409, code: 'already_enabled' }
            );
            await stateStep(ctx, 'flow-3 disable Secret Key', (c) => opDisableSk(c));
            await stateStep(ctx, 'flow-3 identity rotate off with new recovery', (c) => opRotateIdentity(c));
            await stateStep(ctx, 'flow-3 remove recovery', (c) => opRemoveRecovery(c));
            await stateStep(ctx, 'flow-3 delete account', (c) => opDeleteAccount(c));
            assert.equal(ctx.deleted, true);
        },

        // Ordering 4: recovery replace + rejected mismatched replace, identity
        // rotation off, recovery /complete at flag 0, remove recovery twice
        // (second is an idempotent no-op), delete.
        async () => {
            const name = 'sm-flow-4';
            const s = await makeUser(name, { recovery: false });
            const ctx = { name, s, admin, deleted: false, ticket: null, passwordSeq: 0 };
            await stateStep(ctx, 'flow-4 setup recovery', (c) => opSetRecovery(c));
            await stateStep(
                ctx,
                'flow-4 refused recovery replace with mismatched public key',
                (c) => opSetRecovery(c, { mismatchedPublicKey: true }),
                { expect: 'refused', status: 409, code: 'public_key_mismatch' }
            );
            await stateStep(ctx, 'flow-4 replace recovery', (c) => opSetRecovery(c));
            await stateStep(ctx, 'flow-4 identity rotate off with new recovery', (c) => opRotateIdentity(c));
            await stateStep(ctx, 'flow-4 start recovery', (c) => opStartRecovery(c));
            await stateStep(
                ctx,
                'flow-4 complete recovery at flag 0',
                (c) => opCompleteRecovery(c, { newSk: null })
            );
            await stateStep(ctx, 'flow-4 remove recovery', (c) => opRemoveRecovery(c));
            await stateStep(ctx, 'flow-4 remove missing recovery is idempotent', (c) => opRemoveRecovery(c));
            await stateStep(ctx, 'flow-4 delete account', (c) => opDeleteAccount(c));
            assert.equal(ctx.deleted, true);
        },

        // Ordering 5: delete while enabled. Refused deletions (non-admin
        // caller, wrong admin account credential) leave the target untouched;
        // the real admin deletion removes user/identity/recovery together.
        async () => {
            const name = 'sm-flow-5';
            const s = await makeUser(name, { recovery: false });
            const ctx = { name, s, admin, deleted: false, ticket: null, passwordSeq: 0 };
            await stateStep(ctx, 'flow-5 setup recovery', (c) => opSetRecovery(c));
            await stateStep(ctx, 'flow-5 enable Secret Key', (c) => opEnableSk(c));
            await stateStep(ctx, 'flow-5 rotate Secret Key', (c) => opRotateSk(c));
            await stateStep(
                ctx,
                'flow-5 refused account deletion by non-admin caller',
                (c) => opDeleteAccount(c, { as: 'target' }),
                { expect: 'refused', status: 403, error: /Admin access required/ }
            );
            await stateStep(
                ctx,
                'flow-5 refused account deletion with wrong admin current_auth_key',
                (c) => opDeleteAccount(c, { wrongAdminAuthKey: admin.wrongAuthKey }),
                { expect: 'refused', status: 403, error: /Current password or Secret Key is incorrect/ }
            );
            await stateStep(ctx, 'flow-5 delete enabled account', (c) => opDeleteAccount(c));
            assert.equal(ctx.deleted, true);
        },

        // Ordering 6: identity rotation installing the first recovery record
        // while flag=0, then enable, disable, remove, delete.
        async () => {
            const name = 'sm-flow-6';
            const s = await makeUser(name, { recovery: false });
            const ctx = { name, s, admin, deleted: false, ticket: null, passwordSeq: 0 };
            await stateStep(
                ctx,
                'flow-6 identity rotate installs first recovery while flag 0',
                (c) => opRotateIdentity(c)
            );
            await stateStep(ctx, 'flow-6 enable Secret Key', (c) => opEnableSk(c));
            await stateStep(ctx, 'flow-6 disable Secret Key', (c) => opDisableSk(c));
            await stateStep(ctx, 'flow-6 remove recovery', (c) => opRemoveRecovery(c));
            await stateStep(ctx, 'flow-6 delete account', (c) => opDeleteAccount(c));
            assert.equal(ctx.deleted, true);
        },
    ];

    for (const runSequence of sequences) {
        // Fresh in-memory limiter counters per ordering on the SAME DB; tokens
        // survive the reboot because JWT_SECRET is unchanged.
        await rebootMain();
        await runSequence();
    }
});
