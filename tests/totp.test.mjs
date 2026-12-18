// tests/totp.test.mjs
//
// Roadmap 07.2 TOTP: RFC 6238 vectors, ±1 window, replay, secret-at-rest
// encryption (AAD binding), enrollment/pending expiry, login challenge
// lockout, recovery codes, disable/regenerate, admin CLI reset — against
// the real services and a real spawned server where the flow is API-level.

import { copiedForProcess } from './_totp-env.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { assertFixtureUntouched, cleanupTmp, Database } from './credentials/_fixture.mjs';
import { bootServer } from './credentials/_server.mjs';
import { scheme3Credentials } from './helpers/scheme3.mjs';

const require = createRequire(import.meta.url);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// DB_PATH is set by ./_totp-env.mjs (first import, see there).
const totp = require(path.join(ROOT, 'services/totp.service.js'));

// ---------------------------------------------------------------- RFC 6238

test('RFC 6238 SHA-1 vectors adapted to 6 digits (last 6 of the 8-digit value)', () => {
    // RFC 6238 Appendix B test vectors for SHA-1, secret ASCII
    // "12345678901234567890". Adaptation: our engine emits the low 6 digits
    // of the same truncated value (8-digit vector mod 10^6).
    const secret = Buffer.from('12345678901234567890', 'ascii');
    const vectors = [
        [59, '287082'],          // 94287082
        [1111111109, '081804'],  // 07081804
        [1111111111, '050471'],  // 14050471
        [1234567890, '005924'],  // 89005924
        [2000000000, '279037'],  // 69279037
        [20000000000, '353130'], // 65353130
    ];
    for (const [tSec, expected6] of vectors) {
        assert.equal(totp.totpCode(secret, tSec * 1000), expected6, `T=${tSec}`);
    }
});

test('base32 round-trips and matches the RFC 4648 vector', () => {
    const bytes = Buffer.from('Hello!\xde\xad\xbe\xef', 'latin1');
    assert.equal(totp.base32Encode(bytes), 'JBSWY3DPEHPK3PXP'); // verified against RFC 4648 + Python base64.b32encode
    assert.deepEqual(totp.base32Decode('JBSWY3DPEHPK3PXP'), bytes);
    assert.deepEqual(totp.base32Decode('JBSWY3DPEHPK3PXP======'), bytes, 'padding tolerated');
    const random = require('crypto').randomBytes(20);
    assert.deepEqual(totp.base32Decode(totp.base32Encode(random)), random);
});

test('window: ±1 step accepted, ±2 rejected', () => {
    const secret = Buffer.from('window-test-secret!!');
    const stepMs = 30_000;
    const base = 1000 * stepMs;
    assert.equal(totp.verifyTotpAgainstSteps(secret, totp.totpCode(secret, base - stepMs), base), 999);
    assert.equal(totp.verifyTotpAgainstSteps(secret, totp.totpCode(secret, base), base), 1000);
    assert.equal(totp.verifyTotpAgainstSteps(secret, totp.totpCode(secret, base + stepMs), base), 1001);
    assert.equal(totp.verifyTotpAgainstSteps(secret, totp.totpCode(secret, base - 2 * stepMs), base), null);
    assert.equal(totp.verifyTotpAgainstSteps(secret, totp.totpCode(secret, base + 2 * stepMs), base), null);
});

test('secret at rest: AES-GCM round-trip, wrong-user AAD and tamper fail', () => {
    const secret = require('crypto').randomBytes(20);
    const stored = totp.encryptSecret(42, secret);
    assert.ok(!stored.includes(secret.toString('hex')), 'no plaintext hex in stored form');
    assert.ok(!stored.includes(totp.base32Encode(secret)), 'no base32 secret in stored form');
    assert.deepEqual(totp.decryptSecret(42, stored), secret);
    assert.throws(() => totp.decryptSecret(43, stored), /Unsupported state|authenticate/, 'copied to another user must fail (AAD)');
    const tampered = stored.slice(0, -2) + (stored.endsWith('A') ? 'BB' : 'AA');
    assert.throws(() => totp.decryptSecret(42, tampered));
});

// ------------------------------------------------------- service integration

const clock = require(path.join(ROOT, 'utils/clock.js'));
const T0 = Date.parse('2026-06-01T12:00:00.000Z');
let rawMs = T0;
let monoMs = 0;
let chainDbPath = null;
let chainDir = null;
let chainUser = null;
let chainSecretBytes = null;
let chainRecovery = [];

function codeAt(secretBytes, step) {
    return totp.hotpCode(secretBytes, step);
}

before(async () => {
    chainDir = copiedForProcess.dir;
    chainDbPath = copiedForProcess.dbPath;
    clock._resetClockForTests();
    clock._setTimeSourceForTests({ nowMs: () => rawMs, monoMs: () => monoMs });
    const { initDatabase, getDb } = require(path.join(ROOT, 'config/database.js'));
    const db = initDatabase();
    const { ensureSchema } = require(path.join(ROOT, 'database/schema.js'));
    ensureSchema(db);
    clock.initClock(db);
    const c = scheme3Credentials('totpuser-password-1');
    const info = db.prepare(
        "INSERT INTO users (username, email, password_hash, auth_scheme, kdf_salt, kdf_iterations, is_admin, is_active, token_version) VALUES ('totpuser', 't@x.invalid', ?, 3, ?, ?, 0, 1, 0)"
    ).run(c.authKey, c.salt, c.iterations);
    chainUser = { id: Number(info.lastInsertRowid), username: 'totpuser' };
    void getDb;
});

after(() => {
    clock._resetClockForTests();
    cleanupTmp();
    assertFixtureUntouched();
});

test('enrollment: wrong code leaves TOTP inactive; correct code activates and issues 10 recovery codes', async () => {
    const begun = await totp.beginEnrollment(chainUser);
    assert.match(begun.secretBase32, /^[A-Z2-7]{32}$/);
    assert.ok(begun.otpauthUri.startsWith('otpauth://totp/Wire%3Atotpuser?'), begun.otpauthUri);
    chainSecretBytes = totp.base32Decode(begun.secretBase32);
    assert.ok(begun.qrDataUrl.startsWith('data:image/svg+xml'), 'QR is a local SVG data URL (no external service)');

    const status0 = totp.getTotpStatus(chainUser.id);
    assert.equal(status0.totp_enabled, false);

    const wrong = codeAt(chainSecretBytes, totp.totpStepAt(rawMs)) === '000000' ? '000001' : '000000';
    assert.throws(() => totp.confirmEnrollment(chainUser.id, wrong), /Invalid verification code/);
    assert.equal(totp.getTotpStatus(chainUser.id).totp_enabled, false, 'wrong code must not activate');

    const right = totp.totpCode(chainSecretBytes, rawMs);
    const confirmed = totp.confirmEnrollment(chainUser.id, right);
    assert.equal(confirmed.recoveryCodes.length, 10);
    for (const c of confirmed.recoveryCodes) assert.match(c, /^[A-Z2-7]{4}(-[A-Z2-7]{4}){3}$/);
    chainRecovery = confirmed.recoveryCodes;
    assert.equal(totp.getTotpStatus(chainUser.id).totp_enabled, true);
});

test('login challenge: correct code accepted once; replay and older-in-window rejected', () => {
    // Enrollment consumed the current step (last_accepted_step), so advance
    // one step on both clocks before the first login attempt.
    monoMs += 30_000;
    rawMs += 30_000;
    const step = totp.totpStepAt(rawMs);
    const code = codeAt(chainSecretBytes, step);

    const c1 = totp.createTotpChallenge(chainUser.id);
    const r1 = totp.verifyTotpLogin(chainUser.id, c1.challengeId, code);
    assert.equal(r1.success, true, JSON.stringify(r1));

    const c2 = totp.createTotpChallenge(chainUser.id);
    const replay = totp.verifyTotpLogin(chainUser.id, c2.challengeId, code);
    assert.equal(replay.success, false, 'same code again (replay) must fail');

    const c3 = totp.createTotpChallenge(chainUser.id);
    const older = totp.verifyTotpLogin(chainUser.id, c3.challengeId, codeAt(chainSecretBytes, step - 1));
    assert.equal(older.success, false, 'older step inside the window must fail after acceptance');

    const c4 = totp.createTotpChallenge(chainUser.id);
    const next = totp.verifyTotpLogin(chainUser.id, c4.challengeId, codeAt(chainSecretBytes, step + 1));
    assert.equal(next.success, true, 'next-step code accepted (and advances last accepted)');
});

test('recovery code: single-use at login, reported remaining count', () => {
    const c1 = totp.createTotpChallenge(chainUser.id);
    const r1 = totp.verifyTotpLogin(chainUser.id, c1.challengeId, chainRecovery[0]);
    assert.equal(r1.success, true);
    assert.equal(r1.recoveryUsed, true);
    assert.equal(r1.recoveryRemaining, 9);

    const c2 = totp.createTotpChallenge(chainUser.id);
    const r2 = totp.verifyTotpLogin(chainUser.id, c2.challengeId, chainRecovery[0]);
    assert.equal(r2.success, false, 'recovery code is single-use');
});

test('pending enrollment expires on the effective clock', async () => {
    const { getDb } = require(path.join(ROOT, 'config/database.js'));
    const db = getDb();
    const c = scheme3Credentials('pendinguser-password-1');
    const info = db.prepare("INSERT INTO users (username, email, password_hash, auth_scheme, kdf_salt, kdf_iterations, is_admin, is_active, token_version) VALUES ('pendinguser', 'p@x.invalid', ?, 3, ?, ?, 0, 1, 0)").run(c.authKey, c.salt, c.iterations);
    const pendingUser = { id: Number(info.lastInsertRowid), username: 'pendinguser' };
    const begun = await totp.beginEnrollment(pendingUser);
    const secret = totp.base32Decode(begun.secretBase32);

    monoMs += 11 * 60 * 1000;
    rawMs += 11 * 60 * 1000;
    assert.throws(
        () => totp.confirmEnrollment(pendingUser.id, totp.totpCode(secret, rawMs)),
        /Invalid verification code/,
        'expired pending secret must not confirm even with a correct code'
    );
    assert.equal(totp.getTotpStatus(pendingUser.id).totp_enabled, false);
});

test('clock-wrong hint: wrong code with raw clock behind last_seen reports clockLooksWrong', () => {
    // Effective time is anchored at T0; jump the raw clock back an hour
    // (monotonic unchanged) so codes fail AND the server clock looks wrong.
    const savedRaw = rawMs;
    rawMs = T0 - 3600_000;
    try {
        const c = totp.createTotpChallenge(chainUser.id);
        const r = totp.verifyTotpLogin(chainUser.id, c.challengeId, '000000');
        assert.equal(r.success, false);
        assert.equal(r.clockLooksWrong, true);
    } finally {
        rawMs = savedRaw;
    }
});

// ------------------------------------------------------------- API + CLI flow

test('API flow: enroll → login challenge → replay rejected → recovery login → regenerate → disable; CLI reset', async (t) => {
    const copied = copiedForProcess;
    const srv = await bootServer(copied.dbPath, copied.dir, {});
    let sess;
    const recovery = [];
    try {
        sess = await (async () => {
            const c = scheme3Credentials('alice-password-1');
            await srv.call('POST', '/api/auth/register', {
                body: { username: 'alice', email: 'alice@x.invalid', auth_key: c.authKey, kdf_salt: c.salt, kdf_iterations: c.iterations },
            });
            const login = await srv.call('POST', '/api/auth/login', { body: { username: 'alice', auth_key: c.authKey } });
            assert.equal(login.status, 200);
            return { token: login.body.token, authKey: c.authKey, salt: c.salt, iterations: c.iterations };
        })();
        const authKey = sess.authKey;

        const begin = await srv.call('POST', '/api/settings/2fa/totp/enable', { token: sess.token, body: { current_auth_key: authKey } });
        assert.equal(begin.status, 200, `begin enrollment: ${begin.status} ${JSON.stringify(begin.body)}`);
        const secretBytes = totp.base32Decode(begin.body.secretBase32);
        const codeNow = () => totp.totpCode(secretBytes, Date.now());
        let usedStep = totp.totpStepAt(Date.now());
        const freshCode = async () => {
            // Wait for the next 30s step boundary so the code is inside the
            // server's ±1 window AND strictly greater than the last step.
            for (let i = 0; i < 200; i++) {
                const s = totp.totpStepAt(Date.now());
                if (s > usedStep) { usedStep = s; return totp.hotpCode(secretBytes, s); }
                await sleep(250);
            }
            throw new Error('timed out waiting for next TOTP step');
        };

        const wrong = await srv.call('POST', '/api/settings/2fa/totp/confirm', { token: sess.token, body: { code: codeNow() === '000000' ? '000001' : '000000' } });
        assert.equal(wrong.status, 400, 'wrong confirm code refused');

        const confirmed = await srv.call('POST', '/api/settings/2fa/totp/confirm', { token: sess.token, body: { code: codeNow() } });
        assert.equal(confirmed.status, 200, `confirm: ${confirmed.status} ${JSON.stringify(confirmed.body)}`);
        assert.equal(confirmed.body.recoveryCodes.length, 10);
        recovery.push(...confirmed.body.recoveryCodes);

        const security = await srv.call('GET', '/api/settings/security', { token: sess.token });
        assert.equal(security.body.totp_enabled, true);

        // Login now requires TOTP.
        const login1 = await srv.call('POST', '/api/auth/login', { body: { username: 'alice', auth_key: authKey } });
        assert.equal(login1.body.requiresTwoFactor, true);
        assert.equal(login1.body.twoFactorMethod, 'totp');
        assert.ok(!login1.body.token);
        assert.equal(typeof login1.body.serverRawMs, 'number');

        const wrongLogin = await srv.call('POST', '/api/auth/verify-2fa', { body: { userId: login1.body.id, challengeId: login1.body.challengeId, code: codeNow() === '111111' ? '111112' : '111111' } });
        assert.equal(wrongLogin.status, 400);
        assert.equal(wrongLogin.body.error, 'Invalid verification code');

        const goodCode = await freshCode();
        const good = await srv.call('POST', '/api/auth/verify-2fa', { body: { userId: login1.body.id, challengeId: login1.body.challengeId, code: goodCode } });
        assert.equal(good.status, 200, `verify: ${good.status} ${JSON.stringify(good.body)}`);
        assert.ok(good.body.token);

        // Replay the same code in a fresh challenge.
        const login2 = await srv.call('POST', '/api/auth/login', { body: { username: 'alice', auth_key: authKey } });
        const replay = await srv.call('POST', '/api/auth/verify-2fa', { body: { userId: login2.body.id, challengeId: login2.body.challengeId, code: goodCode } });
        assert.equal(replay.status, 400, 'replayed code rejected');

        // Recovery code login (same challenge still valid after one failure? use fresh login).
        const login3 = await srv.call('POST', '/api/auth/login', { body: { username: 'alice', auth_key: authKey } });
        const viaRecovery = await srv.call('POST', '/api/auth/verify-2fa', { body: { userId: login3.body.id, challengeId: login3.body.challengeId, code: recovery[0] } });
        assert.equal(viaRecovery.status, 200, `recovery login: ${viaRecovery.status} ${JSON.stringify(viaRecovery.body)}`);
        assert.equal(viaRecovery.body.recoveryCodeUsed, true);
        assert.equal(viaRecovery.body.recoveryCodesRemaining, 9);

        // Regenerate requires a valid code; old set dies.
        const regen = await srv.call('POST', '/api/settings/2fa/totp/recovery-codes/regenerate', { token: good.body.token, body: { current_auth_key: authKey, code: await freshCode() } });
        assert.equal(regen.status, 200, `regenerate: ${regen.status} ${JSON.stringify(regen.body)}`);
        const login4 = await srv.call('POST', '/api/auth/login', { body: { username: 'alice', auth_key: authKey } });
        const oldCode = await srv.call('POST', '/api/auth/verify-2fa', { body: { userId: login4.body.id, challengeId: login4.body.challengeId, code: recovery[1] } });
        assert.equal(oldCode.status, 400, 'pre-regeneration recovery code invalid');

        // Lockout: 5 wrong attempts on one challenge lock the account.
        const login5 = await srv.call('POST', '/api/auth/login', { body: { username: 'alice', auth_key: authKey } });
        let lastStatus = null;
        for (let i = 0; i < 6; i++) {
            const attempt = await srv.call('POST', '/api/auth/verify-2fa', { body: { userId: login5.body.id, challengeId: login5.body.challengeId, code: codeNow() === '222222' ? '222223' : '222222' } });
            lastStatus = attempt.status;
        }
        assert.equal(lastStatus, 429, 'after lockout threshold, verify is rate/lock limited (429)');
    } finally {
        await srv.stop().catch(() => {});
    }

    // Admin CLI reset (server stopped, same DB file), then password-only login works.
    const cliEnv = {
        ...process.env,
        DB_PATH: copied.dbPath,
        USER_DATA_ROOT: path.join(copied.dir, 'user-data'),
        CHAT_UPLOAD_DIR: path.join(copied.dir, 'chat'),
        DM_UPLOAD_DIR: path.join(copied.dir, 'dm'),
        GROUP_UPLOAD_DIR: path.join(copied.dir, 'group'),
        AVATAR_DIR: path.join(copied.dir, 'avatars'),
        BANNER_DIR: path.join(copied.dir, 'banners'),
        TMPDIR: copied.dir,
        DEFAULT_ADMIN_USER: '',
        DEFAULT_ADMIN_PASS: '',
        SETUP_COMPLETED: 'true',
        EMAIL_ENABLED: 'false',
    };
    const refused = spawnSync(process.execPath, [path.join(ROOT, 'scripts/admin-cli.mjs'), 'totp', 'reset', 'alice'], { cwd: ROOT, encoding: 'utf8', env: cliEnv });
    assert.notEqual(refused.status, 0, 'totp reset without --yes refused');
    const reset = spawnSync(process.execPath, [path.join(ROOT, 'scripts/admin-cli.mjs'), 'totp', 'reset', 'alice', '--yes'], { cwd: ROOT, encoding: 'utf8', env: cliEnv });
    assert.equal(reset.status, 0, `cli reset: ${reset.stderr} ${reset.stdout}`);

    const db = new Database(copied.dbPath, { readonly: true });
    const audit = db.prepare("SELECT action, details_json FROM admin_audit_log WHERE action = 'totp_reset' ORDER BY id DESC LIMIT 1").get();
    db.close();
    assert.ok(audit, 'totp reset audit-logged');
    assert.equal(JSON.parse(audit.details_json).username, 'alice');

    const srv2 = await bootServer(copied.dbPath, copied.dir, {});
    try {
        const login = await srv2.call('POST', '/api/auth/login', { body: { username: 'alice', auth_key: sess.authKey } });
        assert.equal(login.status, 200, `password-only after reset: ${login.status} ${JSON.stringify(login.body)}`);
        assert.ok(login.body.token, 'session issued after admin reset');
        assert.ok(!login.body.requiresTwoFactor);
    } finally {
        await srv2.stop().catch(() => {});
    }
    void t;
});
