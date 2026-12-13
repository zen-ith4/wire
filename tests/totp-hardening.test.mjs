// tests/totp-hardening.test.mjs
//
// Roadmap 07.2 review follow-up (PR #16). Three security properties that the
// first cut got wrong, proven at the service/controller level (the HTTP
// per-IP limiter is deliberately *not* in play here — it is what bounds an
// attacker, not what protects the account guard):
//
//   1. Lockout DoS: unauthenticated junk attempts for a victim's userId with
//      a missing/foreign/malformed/expired challenge MUST NOT touch the
//      per-account failure guard. Only a failure on a real, unexpired
//      challenge (i.e. a caller who already proved the password) counts.
//      A real-challenge failure sequence still locks after N, and a failure
//      after the lockout window expires starts a fresh count instead of
//      instantly re-locking.
//   2. Challenge ids are opaque >=128-bit random tokens (base64url, SHA-256
//      hashed at rest), not sequential autoincrement ids: guessing an integer
//      never matches, a consumed token works zero additional times.
//   3. Authenticated, password-checked code verification (disable /
//      regenerate recovery codes) counts failures on the same account guard
//      and returns LOCKED; the settings TOTP endpoints carry a per-user rate
//      limiter.
//
// DB_PATH is set by ./_totp-env.mjs (first import, see there).

import { copiedForProcess } from './_totp-env.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import {
    cleanupTmp,
    assertFixtureUntouched,
} from './credentials/_fixture.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const totp = require(path.join(ROOT, 'services/totp.service.js'));
const clock = require(path.join(ROOT, 'utils/clock.js'));
const rateLimiter = require(path.join(ROOT, 'middleware/rateLimiter.js'));
const settingsController = require(path.join(ROOT, 'controllers/settings.controller.js'));
const { hashPassword } = require(path.join(ROOT, 'utils/password.js'));

const T0 = Date.parse('2026-06-01T12:00:00.000Z');
let rawMs = T0;
let monoMs = 0;
let db = null;

function advanceBoth(ms) {
    rawMs += ms;
    monoMs += ms;
}

function currentStep() {
    return totp.totpStepAt(rawMs);
}

function codeFor(secretBytes, step = currentStep()) {
    return totp.hotpCode(secretBytes, step);
}

// A syntactically valid 6-digit code that is not the current ±1 window code,
// so it reaches the verification logic instead of failing a shape check.
function wrongCode(secretBytes) {
    const step = currentStep();
    const accepted = new Set([
        totp.hotpCode(secretBytes, step - 1),
        totp.hotpCode(secretBytes, step),
        totp.hotpCode(secretBytes, step + 1),
    ]);
    for (let i = 0; i < 100; i++) {
        const candidate = String(i).padStart(6, '0');
        if (!accepted.has(candidate)) return candidate;
    }
    throw new Error('could not construct a wrong code');
}

function guardRow(userId) {
    return db.prepare('SELECT fails, locked_until_ms, window_started_ms FROM totp_login_guard WHERE user_id = ?').get(userId);
}

function challengeRow(userId) {
    return db.prepare('SELECT * FROM totp_challenges WHERE user_id = ?').get(userId);
}

async function makeUser(username, { passwordHash = 'h', authScheme = 1 } = {}) {
    const kdfSalt = authScheme === 2 ? crypto.randomBytes(16).toString('base64') : null;
    const info = db.prepare(
        'INSERT INTO users (username, email, password_hash, auth_scheme, kdf_salt, kdf_iterations) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(
        username,
        `${username}@x.invalid`,
        passwordHash,
        authScheme,
        kdfSalt,
        authScheme === 2 ? 600000 : null
    );
    return { id: Number(info.lastInsertRowid), username };
}

async function enroll(user) {
    const begun = await totp.beginEnrollment(user);
    const secretBytes = totp.base32Decode(begun.secretBase32);
    const confirmed = totp.confirmEnrollment(user.id, totp.totpCode(secretBytes, rawMs));
    return { secretBytes, recovery: confirmed.recoveryCodes };
}

before(async () => {
    void copiedForProcess;
    clock._resetClockForTests();
    clock._setTimeSourceForTests({ nowMs: () => rawMs, monoMs: () => monoMs });

    const { initDatabase } = require(path.join(ROOT, 'config/database.js'));
    db = initDatabase();
    clock.initClock(db);
});

after(() => {
    clock._resetClockForTests();
    cleanupTmp();
    assertFixtureUntouched();
});

// ---------------------------------------------------------------- 1. DoS

test('lockout DoS: 12 junk challenge ids for a victim do not lock the account; the real login still succeeds', async () => {
    const user = await makeUser('dos-victim');
    const { secretBytes } = await enroll(user);
    advanceBoth(30_000);

    // The attack: unauthenticated verify calls naming the victim's userId with
    // sequential/random challenge ids (old code used autoincrement integers).
    // None of these can belong to the victim because no login for them happened.
    for (let i = 1; i <= 12; i++) {
        const r = totp.verifyTotpLogin(user.id, i, '123456');
        assert.equal(r.success, false, `junk id ${i} must fail`);
        assert.notEqual(r.reason, 'LOCKED', `junk id ${i} must not lock the account (reason ${r.reason})`);
    }
    for (let i = 0; i < 5; i++) {
        const junkToken = crypto.randomBytes(32).toString('base64url');
        const r = totp.verifyTotpLogin(user.id, junkToken, '123456');
        assert.equal(r.success, false);
        assert.notEqual(r.reason, 'LOCKED', 'a random token must not lock the account');
    }
    // Wrong JSON types too (objects/arrays/booleans are not challenge ids).
    for (const junk of [null, undefined, {}, [], true, 1.5, -1, 'x', '1']) {
        const r = totp.verifyTotpLogin(user.id, junk, '123456');
        assert.equal(r.success, false, `junk type ${String(junk)} must fail`);
        assert.notEqual(r.reason, 'LOCKED', `junk type ${String(junk)} must not lock the account`);
    }

    assert.equal(guardRow(user.id), undefined, 'junk attempts must not touch the per-account guard');

    // The victim's real login (correct password would have just created this
    // challenge) still works.
    const challenge = totp.createTotpChallenge(user.id);
    const good = totp.verifyTotpLogin(user.id, challenge.challengeId, codeFor(secretBytes));
    assert.equal(good.success, true, JSON.stringify(good));
    assert.equal(guardRow(user.id), undefined, 'a successful login clears the guard');
});

test('real-challenge failures still lock after N on the effective clock, and the window resets afterwards', async () => {
    const user = await makeUser('lock-victim');
    const { secretBytes } = await enroll(user);
    advanceBoth(30_000);

    // Four failures are below the threshold: the account is not locked and a
    // correct code still works.
    const c1 = totp.createTotpChallenge(user.id);
    for (let i = 0; i < 4; i++) {
        const r = totp.verifyTotpLogin(user.id, c1.challengeId, wrongCode(secretBytes));
        assert.equal(r.success, false);
        assert.equal(r.reason, 'INVALID_CODE', `failure ${i + 1} must not lock yet`);
    }
    assert.equal(totp.isLockedOut(user.id), false);
    const rescued = totp.verifyTotpLogin(user.id, c1.challengeId, codeFor(secretBytes));
    assert.equal(rescued.success, true, 'below the threshold a correct code still works');

    // Fifth failure locks: the response is LOCKED, a correct code is refused,
    // and the guard records a lock window.
    const c2 = totp.createTotpChallenge(user.id);
    let last = null;
    for (let i = 0; i < 5; i++) {
        last = totp.verifyTotpLogin(user.id, c2.challengeId, wrongCode(secretBytes));
        assert.equal(last.success, false);
    }
    assert.equal(last.reason, 'LOCKED', 'fifth real-challenge failure reports LOCKED');
    const lockedRow = guardRow(user.id);
    assert.equal(lockedRow.fails, 5);
    assert.ok(lockedRow.locked_until_ms > clock.effectiveNowMs(), 'lock window is in the future');
    assert.equal(totp.verifyTotpLogin(user.id, c2.challengeId, codeFor(secretBytes)).reason, 'LOCKED');

    // Let the lockout window pass on the EFFECTIVE clock (monotonic advance
    // only: the raw clock stays behind, proving the lock uses effective time).
    monoMs += totp.TOTP_LOCKOUT_MS + 60_000;
    assert.equal(totp.isLockedOut(user.id), false, 'lockout expires on the effective clock');

    // One failure after the window must NOT instantly re-lock: it starts a
    // fresh count (1 failure, no lock).
    advanceBoth(30_000);
    const c3 = totp.createTotpChallenge(user.id);
    const afterExpiry = totp.verifyTotpLogin(user.id, c3.challengeId, wrongCode(secretBytes));
    assert.equal(afterExpiry.success, false);
    assert.equal(afterExpiry.reason, 'INVALID_CODE', 'a single post-window failure must not re-lock');
    const freshRow = guardRow(user.id);
    assert.equal(freshRow.fails, 1, 'the failure counter restarts after the window');
    assert.equal(freshRow.locked_until_ms, 0);

    // And a correct code still works after that one failure.
    const good = totp.verifyTotpLogin(user.id, c3.challengeId, codeFor(secretBytes));
    assert.equal(good.success, true);
    assert.equal(guardRow(user.id), undefined);
});

test('expired challenges do not count against the account guard (effective-clock expiry)', async () => {
    const user = await makeUser('expired-victim');
    const { secretBytes } = await enroll(user);
    advanceBoth(30_000);

    const challenge = totp.createTotpChallenge(user.id);
    // Advance ONLY the effective clock past the challenge TTL: the raw clock
    // (and therefore the TOTP code) is unchanged, but the challenge expires.
    monoMs += totp.TOTP_CHALLENGE_TTL_MS + 60_000;
    const r = totp.verifyTotpLogin(user.id, challenge.challengeId, codeFor(secretBytes));
    assert.equal(r.success, false);
    assert.notEqual(r.reason, 'LOCKED');
    assert.equal(guardRow(user.id), undefined, 'expired challenge must not count against the guard');
    assert.equal(challengeRow(user.id), undefined, 'expired challenge is deleted');
});

// ------------------------------------------------------- 2. challenge token

test('challenge ids are opaque 256-bit base64url tokens, stored only as SHA-256 hashes', async () => {
    const user = await makeUser('token-victim');
    const { secretBytes } = await enroll(user);
    advanceBoth(30_000);

    const challenge = totp.createTotpChallenge(user.id);
    assert.equal(typeof challenge.challengeId, 'string', 'challengeId must be a string');
    assert.match(challenge.challengeId, /^[A-Za-z0-9_-]{43}$/, '32 random bytes base64url');
    assert.ok(!/^\d+$/.test(challenge.challengeId), 'not a numeric id');
    assert.ok(Buffer.from(challenge.challengeId, 'base64url').length >= 16, 'at least 128 bits');

    const row = challengeRow(user.id);
    assert.ok(row, 'challenge row exists');
    assert.equal(row.token_hash, crypto.createHash('sha256').update(challenge.challengeId).digest('hex'));
    assert.ok(!JSON.stringify(row).includes(challenge.challengeId), 'raw token is not stored');

    // Two challenges for the same user never share a token (one live per user,
    // but the value itself must be random).
    const again = totp.createTotpChallenge(user.id);
    assert.notEqual(again.challengeId, challenge.challengeId);

    // Guessing sequential integers (and their string forms) never matches.
    for (const guess of [1, 2, 3, 999999, '1', '2', '999999']) {
        const r = totp.verifyTotpLogin(user.id, guess, codeFor(secretBytes));
        assert.equal(r.success, false, `guessed challenge ${String(guess)} must not match`);
        assert.notEqual(r.reason, 'LOCKED');
    }
    assert.equal(guardRow(user.id), undefined, 'guesses must not touch the guard');

    // A valid token works exactly once.
    const first = totp.verifyTotpLogin(user.id, again.challengeId, codeFor(secretBytes));
    assert.equal(first.success, true, JSON.stringify(first));
    const second = totp.verifyTotpLogin(user.id, again.challengeId, codeFor(secretBytes));
    assert.equal(second.success, false, 'a consumed token cannot be used again');
    assert.equal(guardRow(user.id), undefined, 'reusing a consumed token does not count as an account failure');
});

// --------------------------------------- 3. authenticated code verification

test('disable/regenerate verification counts failures on the account guard and returns LOCKED', async () => {
    const user = await makeUser('settings-guard-victim');
    const { secretBytes } = await enroll(user);
    advanceBoth(30_000);

    for (let i = 0; i < 4; i++) {
        const r = totp.verifyTotpOrRecovery(user.id, wrongCode(secretBytes));
        assert.equal(r.success, false);
        assert.equal(r.reason, 'INVALID_CODE', `failure ${i + 1} must not lock yet`);
    }
    const fifth = totp.verifyTotpOrRecovery(user.id, wrongCode(secretBytes));
    assert.equal(fifth.success, false);
    assert.equal(fifth.reason, 'LOCKED', 'the authenticated path shares the account guard');
    assert.equal(totp.isLockedOut(user.id), true);

    // Correct code refused while locked.
    assert.equal(totp.verifyTotpOrRecovery(user.id, codeFor(secretBytes)).reason, 'LOCKED');

    // Window passes on the effective clock, then the correct code is accepted.
    advanceBoth(30_000);
    monoMs += totp.TOTP_LOCKOUT_MS + 60_000;
    assert.equal(totp.isLockedOut(user.id), false);
    const ok = totp.verifyTotpOrRecovery(user.id, codeFor(secretBytes));
    assert.equal(ok.success, true, JSON.stringify(ok));
    assert.equal(guardRow(user.id), undefined);
});

test('settings disable endpoint: wrong codes lock (429), correct code refused until the window passes', async () => {
    const authKey = 'A'.repeat(43);
    const passwordHash = await hashPassword(authKey);
    const user = await makeUser('settings-http-victim', { passwordHash, authScheme: 2 });
    const { secretBytes } = await enroll(user);
    advanceBoth(30_000);

    function fakeRes() {
        const res = { statusCode: 200, body: null };
        res.status = (code) => { res.statusCode = code; return res; };
        res.json = (body) => { res.body = body; return res; };
        return res;
    }

    async function callDisable(code) {
        const req = { user: { id: user.id }, body: { current_auth_key: authKey, code }, ip: '127.0.0.1' };
        const res = fakeRes();
        await settingsController.disableTotp(req, res);
        return res;
    }

    for (let i = 0; i < 4; i++) {
        const res = await callDisable(wrongCode(secretBytes));
        assert.equal(res.statusCode, 400, `failure ${i + 1}: ${JSON.stringify(res.body)}`);
    }
    const fifth = await callDisable(wrongCode(secretBytes));
    assert.equal(fifth.statusCode, 429, `fifth failure must be 429: ${JSON.stringify(fifth.body)}`);

    const refused = await callDisable(codeFor(secretBytes));
    assert.equal(refused.statusCode, 429, 'correct code is refused while the account is locked');

    // Let the window pass, then the correct code disables TOTP.
    advanceBoth(30_000);
    monoMs += totp.TOTP_LOCKOUT_MS + 60_000;
    const ok = await callDisable(codeFor(secretBytes));
    assert.equal(ok.statusCode, 200, `after the window: ${ok.statusCode} ${JSON.stringify(ok.body)}`);
    assert.equal(totp.getTotpStatus(user.id).totp_enabled, false);
});

test('settings TOTP endpoints are behind a per-user rate limiter', () => {
    const limiter = rateLimiter.totpSettingsRateLimiter;
    assert.equal(typeof limiter, 'function', 'middleware/rateLimiter exports totpSettingsRateLimiter');

    const req = { user: { id: 987654 }, ip: '127.0.0.1' };
    const makeRes = () => ({ statusCode: 200, set() { return this; }, status(c) { this.statusCode = c; return this; }, json() { return this; } });
    let allowed = 0;
    for (let i = 0; i < 10; i++) {
        const res = makeRes();
        let nexted = false;
        limiter(req, res, () => { nexted = true; allowed++; });
        assert.equal(nexted, true, `request ${i + 1} should be allowed`);
    }
    const res = makeRes();
    let nexted = false;
    limiter(req, res, () => { nexted = true; });
    assert.equal(nexted, false, 'the eleventh request in the window is refused');
    assert.equal(res.statusCode, 429);
    assert.equal(allowed, 10);

    const src = fs.readFileSync(path.join(ROOT, 'routes/settings.routes.js'), 'utf8');
    for (const route of ['/2fa/totp/enable', '/2fa/totp/confirm', '/2fa/totp/disable', '/2fa/totp/recovery-codes/regenerate']) {
        const escaped = route.replace(/[/]/g, '\\/').replace(/-/g, '\\-');
        const re = new RegExp(`router\\.post\\(\\s*'${escaped}',\\s*authenticate,\\s*totpSettingsRateLimiter,`);
        assert.match(src, re, `${route} must run authenticate then totpSettingsRateLimiter`);
    }
});
