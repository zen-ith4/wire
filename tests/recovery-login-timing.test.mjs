// tests/recovery-login-timing.test.mjs
//
// Roadmap 11.3: the recovery start step must not be a username/record
// enumeration oracle. Its three failure shapes —
//   (a) username does not exist,
//   (b) username exists but has no Recovery Key record,
//   (c) username exists, has a record, but the submitted key is wrong —
// return the SAME status and byte-identical body (asserted in
// tests/recovery-login-server.test.mjs), and this file measures that they
// also take the same time: both the "known" and "unknown" paths run exactly
// one joined account query and one SHA-256/timingSafeEqual comparison.
//
// Method: after warm-up, each shape is sampled 40 times in randomized
// order; the MEDIAN wall-clock time per shape is compared. Medians (not
// means) are used so a single outlier from GC or the test runner cannot
// move the result. The assertion allows a generous 15 ms spread, far above
// the sub-millisecond work difference a leak would have to hide in but far
// below the ~250 ms bcrypt-style gap such an oracle usually produces.
// If this ever fails on a loaded machine, the honest conclusion is "not
// stable enough to claim timing equality" — do NOT loosen the claim, fix
// the cause.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import crypto from 'node:crypto';
import { assertFixtureUntouched, cleanupTmp, tmpDir, openRaw } from './credentials/_fixture.mjs';
import { bootServer } from './credentials/_server.mjs';
import { scheme3Credentials } from './helpers/scheme3.mjs';

let srv, workDir;

before(async () => {
    workDir = tmpDir();
    srv = await bootServer(path.join(workDir, 'fresh.db'), workDir, {
        // This file deliberately sends ~150 requests; the limiter itself is
        // covered in tests/recovery-login-server.test.mjs with the defaults.
        RECOVERY_START_MAX_PER_10_MIN: '1000',
        RECOVERY_START_USER_MAX_PER_HOUR: '1000',
    });
});

after(async () => { await srv?.stop(); cleanupTmp(); assertFixtureUntouched(); });

async function makeUser(username) {
    const c = scheme3Credentials(`${username}-password-1`);
    const reg = await srv.call('POST', '/api/auth/register', {
        body: { username, email: `${username}@x.invalid`, auth_key: c.authKey, kdf_salt: c.salt, kdf_iterations: c.iterations },
    });
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    const login = await srv.call('POST', '/api/auth/login', { body: { username, auth_key: c.authKey } });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    return { username, salt: c.salt, authKey: c.authKey, token: login.body.token };
}

test('recovery start: unknown user, no record and wrong key are indistinguishable by timing', async () => {
    const withRecord = await makeUser('rt-with-record');
    const withoutRecord = await makeUser('rt-without-record');

    // Insert a record row directly (the 11.2 endpoint requires an identity;
    // /start only reads the row, so this exercises the same code path).
    const recoveryKey = crypto.randomBytes(32).toString('base64');
    const authHash = crypto.createHash('sha256').update(Buffer.from(recoveryKey, 'base64')).digest('hex');
    const dbPath = path.join(workDir, 'fresh.db');
    const d = openRaw(dbPath);
    try {
        const userId = d.prepare('SELECT id FROM users WHERE username = ?').get(withRecord.username).id;
        d.prepare(`
            INSERT INTO recovery_keys (user_id, version, iv, ciphertext, public_key, recovery_auth_hash, created_at)
            VALUES (?, 1, ?, ?, ?, ?, ?)
        `).run(
            userId,
            crypto.randomBytes(12).toString('base64'),
            crypto.randomBytes(77).toString('base64'),
            crypto.randomBytes(32).toString('base64'),
            authHash,
            new Date().toISOString()
        );
    } finally {
        d.close();
    }

    const groups = {
        'unknown user': () => srv.call('POST', '/api/auth/recovery/start', {
            body: { username: `rt-nobody-${crypto.randomBytes(4).toString('hex')}`, recovery_auth_key: recoveryKey },
        }),
        'no record': () => srv.call('POST', '/api/auth/recovery/start', {
            body: { username: withoutRecord.username, recovery_auth_key: recoveryKey },
        }),
        'wrong key': () => srv.call('POST', '/api/auth/recovery/start', {
            body: { username: withRecord.username, recovery_auth_key: crypto.randomBytes(32).toString('base64') },
        }),
    };

    // Warm-up: JIT, connection pool, first SQLite statement plans.
    for (let i = 0; i < 10; i++) {
        for (const run of Object.values(groups)) {
            const res = await run();
            assert.equal(res.status, 401);
        }
    }

    const samples = { 'unknown user': [], 'no record': [], 'wrong key': [] };
    const names = Object.keys(samples);
    const order = [];
    for (let i = 0; i < 40; i++) for (const name of names) order.push(name);
    // Fisher-Yates with a non-cryptographic shuffle: order must not correlate
    // with the shape, it only has to be mixed.
    for (let i = order.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [order[i], order[j]] = [order[j], order[i]];
    }

    for (const name of order) {
        const started = process.hrtime.bigint();
        const res = await groups[name]();
        const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
        assert.equal(res.status, 401);
        samples[name].push(elapsedMs);
    }

    const median = (values) => {
        const sorted = [...values].sort((a, b) => a - b);
        const mid = Math.floor(sorted.length / 2);
        return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    };

    const medians = Object.fromEntries(names.map((name) => [name, median(samples[name])]));
    const min = Math.min(...Object.values(medians));
    const max = Math.max(...Object.values(medians));
    const spread = max - min;

    // Printed so the report can quote the measured method and numbers.
    console.log('[recovery-timing] medians (ms):', JSON.stringify(medians), 'spread:', spread.toFixed(3));

    // 15 ms: orders of magnitude above the difference an actual side channel
    // would create here (one comparison), and generous for a shared CI box.
    assert.ok(
        spread <= 15,
        `start failure medians must be indistinguishable (spread ${spread.toFixed(3)} ms): ${JSON.stringify(medians)}`
    );
});
