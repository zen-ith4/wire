// tests/clock.test.mjs
//
// Roadmap 07.1 effective-clock behaviour (docs/CLOCK_MODEL.md), driven by a
// fake time source: raw and monotonic advance/jump independently, exactly
// the no-RTC/no-NTP failure modes. Persistence is checked against a real
// temp database file. The child-process test proves SQL-side expiry uses
// the bound effective timestamp while SQLite's own clock disagrees.

import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { Database, tmpDir, cleanupTmp, assertFixtureUntouched } from './credentials/_fixture.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const clock = require(path.join(ROOT, 'utils/clock.js'));
const jwtUtil = require(path.join(ROOT, 'utils/jwt.js'));

const T0 = Date.parse('2026-06-01T12:00:00.000Z');
const YEAR_MS = 366 * 24 * 60 * 60 * 1000;

let raw = T0;
let mono = 0;
const fakeSource = {
    nowMs: () => raw,
    monoMs: () => mono,
};

function tempDb() {
    const dir = tmpDir();
    const db = new Database(path.join(dir, 'clock.db'), { readonly: false });
    return { db, dir };
}

beforeEach(() => {
    clock._resetClockForTests();
    raw = T0;
    mono = 0;
    clock._setTimeSourceForTests(fakeSource);
});

after(() => {
    clock._resetClockForTests();
    cleanupTmp();
    assertFixtureUntouched();
});

test('clock jumps back 1 year while running: effective time never decreases (nothing revives)', () => {
    const { db } = tempDb();
    clock.initClock(db);

    mono += 60_000; raw += 60_000;
    const before = clock.effectiveNowMs();
    assert.equal(before, T0 + 60_000);

    raw -= YEAR_MS; // wall clock jumps backwards a year; monotonic unchanged
    const afterJump = clock.effectiveNowMs();
    assert.ok(afterJump >= before, `effective must not decrease: ${afterJump} >= ${before}`);
    assert.equal(afterJump, T0 + 60_000, 'effective follows anchor+monotonic, not the jumped raw clock');

    mono += 10_000; // monotonic still advances real elapsed time
    assert.equal(clock.effectiveNowMs(), T0 + 70_000);
    db.close();
});

test('clock jumps forward 1 year: JWTs expire (fail-early) and the server stays usable', () => {
    const { db } = tempDb();
    clock.initClock(db);
    const user = { id: 7, username: 'clockuser', is_admin: false, token_version: 3 };

    const token = jwtUtil.signToken(user);
    assert.equal(jwtUtil.verifyToken(token).username, 'clockuser');

    raw += YEAR_MS; mono += YEAR_MS; // a year passes (effective jumps forward)
    assert.throws(() => jwtUtil.verifyToken(token), /expired/i, 'the old session must be expired');

    const fresh = jwtUtil.signToken(user); // logging in again works at the new time
    assert.equal(jwtUtil.verifyToken(fresh).username, 'clockuser');
    db.close();
});

test('an expired JWT is not revived by a backwards clock jump', () => {
    const { db } = tempDb();
    clock.initClock(db);
    const user = { id: 7, username: 'clockuser', is_admin: false, token_version: 3 };
    const token = jwtUtil.signMediaToken(user, { type: 'dm', id: 5 });

    mono += 100_000; raw += 100_000; // past the 90 s media TTL
    assert.throws(() => jwtUtil.verifyMediaToken(token, { type: 'dm', id: 5 }), /expired/i);

    raw -= YEAR_MS; // jump back: effective must stay past expiry
    assert.throws(() => jwtUtil.verifyMediaToken(token, { type: 'dm', id: 5 }), /expired/i, 'expired media token must not revive');
    db.close();
});

test('restart with raw clock at 1970: effective resumes from last_seen and advances monotonically', () => {
    const { db } = tempDb();
    clock.initClock(db);
    mono += 3_600_000; raw += 3_600_000;
    clock.flushClock({ force: true });
    const persisted = clock.loadLastSeen(db);
    assert.equal(persisted, T0 + 3_600_000);
    db.close();

    // Simulate a reboot: 1970 raw clock, monotonic restarted at 0, same DB.
    clock._resetClockForTests();
    raw = 1000; mono = 0;
    clock._setTimeSourceForTests(fakeSource);
    const db2 = new Database(path.join(path.dirname(db.name), 'clock.db'), { readonly: false });
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...a) => warnings.push(a.join(' '));
    try {
        clock.initClock(db2);
    } finally {
        console.warn = origWarn;
    }
    assert.ok(warnings.some((w) => w.includes('BEHIND') && w.includes(String(persisted - 1000))), `behind warning with numbers: ${warnings.join(' | ')}`);
    assert.equal(clock.effectiveNowMs(), persisted, 'effective resumes at last_seen, not 1970');

    mono += 5_000; // advance ONLY the monotonic source: no freeze
    assert.equal(clock.effectiveNowMs(), persisted + 5_000);
    db2.close();
});

test('restart with raw clock far ahead: warning logged, boots, effective follows raw', () => {
    const { db } = tempDb();
    clock.initClock(db);
    clock.flushClock({ force: true });
    const persisted = clock.loadLastSeen(db);
    db.close();

    clock._resetClockForTests();
    raw = persisted + 2 * 86_400_000; mono = 0;
    clock._setTimeSourceForTests(fakeSource);
    const db2 = new Database(path.join(path.dirname(db.name), 'clock.db'), { readonly: false });
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...a) => warnings.push(a.join(' '));
    try {
        clock.initClock(db2);
    } finally {
        console.warn = origWarn;
    }
    assert.ok(warnings.some((w) => w.includes('AHEAD') && w.includes(String(2 * 86_400_000))), `ahead warning with numbers: ${warnings.join(' | ')}`);
    assert.equal(clock.effectiveNowMs(), raw, 'effective follows the ahead raw clock (fail-early)');
    db2.close();
});

test('last_seen persistence: throttled (not per call), written on flush, never backwards except CLI reset', () => {
    const { db } = tempDb();
    clock.initClock(db);
    const atInit = clock.loadLastSeen(db);
    assert.equal(atInit, T0);

    mono += 1000; raw += 1000;
    assert.equal(clock.flushClock(), false, 'flush inside the interval is throttled away');
    assert.equal(clock.loadLastSeen(db), atInit, 'DB unchanged by a throttled flush');

    mono += clock.CLOCK_FLUSH_INTERVAL_MS; raw += clock.CLOCK_FLUSH_INTERVAL_MS;
    assert.equal(clock.flushClock(), true, 'flush after the interval writes');
    const afterFlush = clock.loadLastSeen(db);
    assert.ok(afterFlush > atInit, 'last_seen advanced');

    raw -= YEAR_MS; // backwards jump must not move the persisted value back
    clock.flushClock({ force: true });
    assert.equal(clock.loadLastSeen(db), afterFlush, 'last_seen never moves backwards on flush');

    clock.resetLastSeenInDb(db, T0); // the CLI reset path (allowBackwards)
    assert.equal(clock.loadLastSeen(db), T0, 'explicit reset is the only way backwards');
    db.close();
});

test('integration (child): share link + challenge code expire on effective time; SQL cutoff uses bound effective timestamp', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-clock-it-'));
    const dbPath = path.join(dir, 'wire.db');
    const script = `
      const clock = require('./utils/clock');
      const T0 = Date.parse('2026-06-01T12:00:00.000Z');
      const YEAR = 366 * 24 * 60 * 60 * 1000;
      let raw = T0, mono = 0;
      clock._setTimeSourceForTests({ nowMs: () => raw, monoMs: () => mono });
      let captured = null;
      const emailSvc = require('./services/email.service');
      emailSvc.sendEmail = async ({ text }) => { captured = text; };
      const { initDatabase, getDb } = require('./config/database');
      const db = initDatabase();
      const result = {};
      (async () => {
        const user = db.prepare("INSERT INTO users (username, email, password_hash, auth_scheme) VALUES ('clockuser', 'c@x.invalid', 'h', 1)").run();
        const userId = Number(user.lastInsertRowid);
        const folder = db.prepare("INSERT INTO folders (path, display_name, owner_id) VALUES ('clockfolder', 'Clock Folder', ?)").run(userId);
        const share = require('./services/shareLink.service');
        const link = share.createLink({ folderId: Number(folder.lastInsertRowid), relPath: 'f.txt', fileName: 'f.txt', createdBy: userId, expiresInSeconds: 3600 });
        result.linkActiveAtStart = share.findActiveLinkByToken(link.token) !== null;
        const ev = require('./services/emailVerification.service');
        await ev.createAndSendVerificationCode({ id: userId, email: 'c@x.invalid' });
        const code = (String(captured || '').match(/(\\d{6})/) || [])[1];
        result.codeCaptured = Boolean(code);
        // Two hours pass (raw and monotonic together), then the wall clock jumps back a year.
        mono += 2 * 3600 * 1000; raw += 2 * 3600 * 1000;
        result.linkActiveAfterExpiry = share.findActiveLinkByToken(link.token) !== null;
        raw -= YEAR;
        result.linkActiveAfterJumpBack = share.findActiveLinkByToken(link.token) !== null;
        const verify = await ev.verifyEmailCode(userId, code);
        result.codeVerifyAfterJumpBackSuccess = verify.success === true;
        // SQL-side cutoff: a legacy user whose last login stamp (SQLite-format,
        // real-clock based) is NEWER than a raw-clock cutoff would allow, but
        // OLDER than the effective cutoff (effective is ~200 days ahead).
        const stamp = new Date().toISOString().slice(0, 19).replace('T', ' ');
        db.prepare("INSERT INTO users (username, email, password_hash, auth_scheme, legacy_last_login_at) VALUES ('legacyone', 'l@x.invalid', 'h', 1, ?)").run(stamp);
        const admin = require('./services/credentialAdmin.service');
        mono += 400 * 24 * 3600 * 1000; raw += 400 * 24 * 3600 * 1000;
        const cand = admin.inactiveLegacyCandidates(90, userId);
        result.sqlCutoffIncludesLegacyUser = cand.users.some((u) => u.username === 'legacyone');
        result.effectiveIso = clock.effectiveIso();
        console.log('RESULT=' + JSON.stringify(result));
      })().catch((e) => { console.error('CHILD-ERR', e && e.stack || e); process.exit(2); });
    `;
    const run = spawnSync(process.execPath, ['-e', script], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 120000,
        env: {
            PATH: process.env.PATH || '',
            SystemRoot: process.env.SystemRoot || '',
            NODE_ENV: 'test',
            JWT_SECRET: 'k'.repeat(48),
            KDF_FAKE_SALT_SECRET: 'z'.repeat(48),
            TOTP_ENC_KEY: 't'.repeat(48),
            EMAIL_VERIFICATION_SECRET: 'e'.repeat(48),
            EMAIL_ENABLED: 'true',
            DB_PATH: dbPath,
            USER_DATA_ROOT: dir,
            GROUPS_ENABLED: 'false',
            BCRYPT_ROUNDS: '4',
            SETUP_COMPLETED: 'true',
        },
    });
    try {
        assert.equal(run.status, 0, `child failed: ${run.stderr} ${run.stdout}`);
        const line = run.stdout.split('\n').find((l) => l.startsWith('RESULT='));
        assert.ok(line, `child printed no RESULT: ${run.stdout} ${run.stderr}`);
        const result = JSON.parse(line.slice('RESULT='.length));
        assert.equal(result.linkActiveAtStart, true);
        assert.equal(result.codeCaptured, true);
        assert.equal(result.linkActiveAfterExpiry, false, 'share link expires on effective time');
        assert.equal(result.linkActiveAfterJumpBack, false, 'share link is NOT revived by a backwards jump');
        assert.equal(result.codeVerifyAfterJumpBackSuccess, false, 'challenge code is NOT revived by a backwards jump');
        assert.equal(result.sqlCutoffIncludesLegacyUser, true, 'SQL cutoff uses the bound effective timestamp, not SQLite now');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
