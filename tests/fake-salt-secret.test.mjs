// tests/fake-salt-secret.test.mjs
//
// KDF_FAKE_SALT_SECRET (roadmap 06a): fake salts derive from the independent
// secret only — never JWT_SECRET — with HMAC-SHA256 and a fixed domain label.
// Startup refuses a missing/placeholder/short/example/equal-to-JWT value in
// BOTH development and production. The first-run pre-flight (and, on a
// completed setup whose .env predates the key, the same generation path)
// generates the secret once and persists it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const JWT_A = 'a'.repeat(48);
const JWT_B = 'b'.repeat(48);
const KDF_A = 'k'.repeat(48);
const KDF_B = 'z'.repeat(48);
const EXAMPLE = 'a7f3c9e2d1b80456fe2a8c91d4b673e5f01a9c8d7e3b2456a0c7d8e9f1b2c3d4';

function baseEnv(overrides = {}) {
    return {
        PATH: process.env.PATH || '',
        SystemRoot: process.env.SystemRoot || '',
        JWT_SECRET: JWT_A,
        EMAIL_VERIFICATION_SECRET: 'e'.repeat(48),
        KDF_FAKE_SALT_SECRET: KDF_A,
        TOTP_ENC_KEY: 't'.repeat(48),
        SETUP_COMPLETED: 'true',
        EMAIL_ENABLED: 'false',
        ALLOWED_SUBNET: '127.0.0.0/8',
        ...overrides,
    };
}

function fakeSaltInChild(env) {
    const run = spawnSync(
        process.execPath,
        ['-e', "const c = require('./utils/credentials.js'); console.log(c.fakeKdfSalt('UnknownUser'));"],
        { cwd: ROOT, encoding: 'utf8', env }
    );
    assert.equal(run.status, 0, `child must load: ${run.stderr} ${run.stdout}`);
    return run.stdout.trim().split('\n').pop();
}

test('fake salt: stable for a fixed KDF_FAKE_SALT_SECRET, independent of JWT_SECRET', () => {
    const first = fakeSaltInChild(baseEnv({ NODE_ENV: 'development' }));
    const again = fakeSaltInChild(baseEnv({ NODE_ENV: 'development' }));
    assert.equal(again, first, 'same secret, same fake salt (repeatable)');

    const jwtRotated = fakeSaltInChild(baseEnv({ NODE_ENV: 'development', JWT_SECRET: JWT_B }));
    assert.equal(jwtRotated, first, 'rotating JWT_SECRET must NOT change fake salts');

    const kdfChanged = fakeSaltInChild(baseEnv({ NODE_ENV: 'development', KDF_FAKE_SALT_SECRET: KDF_B }));
    assert.notEqual(kdfChanged, first, 'changing KDF_FAKE_SALT_SECRET changes fake salts (why it must not be rotated)');
});

test('fake salt: output shape matches a real salt (16 bytes, standard base64)', () => {
    const salt = fakeSaltInChild(baseEnv({ NODE_ENV: 'development' }));
    assert.equal(salt.length, 24, `24-char base64, got ${salt.length}: ${salt}`);
    assert.match(salt, /^[A-Za-z0-9+/]{22}==$/);
    assert.equal(Buffer.from(salt, 'base64').length, 16);
});

test('fakeKdfSalt never reads JWT_SECRET (static guard)', () => {
    const source = fs.readFileSync(path.join(ROOT, 'utils', 'credentials.js'), 'utf8');
    assert.doesNotMatch(source, /constants\.JWT_SECRET/, 'credentials.js must not read constants.JWT_SECRET');
    assert.match(source, /constants\.KDF_FAKE_SALT_SECRET/, 'fakeKdfSalt must key from KDF_FAKE_SALT_SECRET');
    assert.match(source, /wire-fake-kdf-salt-v1\|/, 'the fixed domain label is present');
});

function loadConstants(env) {
    return spawnSync(process.execPath, ['-e', "require('./config/constants.js'); console.log('loaded')"], {
        cwd: ROOT, encoding: 'utf8', env,
    });
}

for (const mode of ['development', 'production']) {
    test(`startup refusal (${mode}): missing KDF_FAKE_SALT_SECRET is fatal`, () => {
        const env = baseEnv({ NODE_ENV: mode });
        delete env.KDF_FAKE_SALT_SECRET;
        const run = loadConstants(env);
        assert.notEqual(run.status, 0, `must refuse to start: ${run.stdout} ${run.stderr}`);
        assert.match(run.stderr + run.stdout, /KDF_FAKE_SALT_SECRET/);
    });

    test(`startup refusal (${mode}): placeholder KDF_FAKE_SALT_SECRET is fatal`, () => {
        const run = loadConstants(baseEnv({ NODE_ENV: mode, KDF_FAKE_SALT_SECRET: 'CHANGE_ME' }));
        assert.notEqual(run.status, 0);
        assert.match(run.stderr + run.stdout, /KDF_FAKE_SALT_SECRET is unsafe/);
    });

    test(`startup refusal (${mode}): too-short KDF_FAKE_SALT_SECRET is fatal`, () => {
        const run = loadConstants(baseEnv({ NODE_ENV: mode, KDF_FAKE_SALT_SECRET: 'k'.repeat(31) }));
        assert.notEqual(run.status, 0);
        assert.match(run.stderr + run.stdout, /KDF_FAKE_SALT_SECRET is unsafe: it must be at least 32 characters/);
    });

    test(`startup refusal (${mode}): example KDF_FAKE_SALT_SECRET is fatal`, () => {
        const run = loadConstants(baseEnv({ NODE_ENV: mode, KDF_FAKE_SALT_SECRET: EXAMPLE }));
        assert.notEqual(run.status, 0);
        assert.match(run.stderr + run.stdout, /KDF_FAKE_SALT_SECRET is unsafe: it is the example value/);
    });

    test(`startup refusal (${mode}): KDF_FAKE_SALT_SECRET equal to JWT_SECRET is fatal`, () => {
        const run = loadConstants(baseEnv({ NODE_ENV: mode, KDF_FAKE_SALT_SECRET: JWT_A }));
        assert.notEqual(run.status, 0);
        assert.match(run.stderr + run.stdout, /KDF_FAKE_SALT_SECRET must be independent of JWT_SECRET/);
    });

    test(`startup (${mode}): a valid independent KDF_FAKE_SALT_SECRET loads`, () => {
        const run = loadConstants(baseEnv({ NODE_ENV: mode }));
        assert.equal(run.status, 0, `must load: ${run.stderr} ${run.stdout}`);
        assert.match(run.stdout, /loaded/);
    });
}

function withCapturedLog(fn) {
    const lines = [];
    const orig = console.log;
    console.log = (...args) => lines.push(args.join(' '));
    try {
        return { result: fn(), lines };
    } finally {
        console.log = orig;
    }
}

test('pre-flight on a completed setup without the key: generates once, persists, logs once, mode not widened', (t) => {
    const { prepareFirstRunSecrets } = require(path.join(ROOT, 'utils', 'envSecrets.js'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-fakesalt-'));
    try {
        const envPath = path.join(dir, '.env');
        const original = [
            'SETUP_COMPLETED=true',
            `JWT_SECRET=${JWT_A}`,
            `EMAIL_VERIFICATION_SECRET=${'e'.repeat(48)}`,
            '',
        ].join('\n');
        fs.writeFileSync(envPath, original);
        if (process.platform !== 'win32') fs.chmodSync(envPath, 0o640);
        const modeBefore = fs.statSync(envPath).mode & 0o777;

        const env = { SETUP_COMPLETED: 'true', JWT_SECRET: JWT_A, EMAIL_VERIFICATION_SECRET: 'e'.repeat(48) };
        const { result, lines } = withCapturedLog(() => prepareFirstRunSecrets({ envPath, env }));
        assert.equal(result.firstRun, false);
        assert.match(env.KDF_FAKE_SALT_SECRET, /^[0-9a-f]{64}$/, 'a generated 64-hex secret is in process.env');

        const written = fs.readFileSync(envPath, 'utf8');
        assert.match(written, /^KDF_FAKE_SALT_SECRET=[0-9a-f]{64}$/m, 'the generated key is persisted in .env');
        assert.ok(written.includes(`JWT_SECRET=${JWT_A}`), 'other lines untouched');
        assert.equal(written.match(/^KDF_FAKE_SALT_SECRET=/gm).length, 1, 'exactly one KDF line');
        assert.ok(lines.some((l) => l.includes('Fake salts changed once') && l.includes('must not be rotated')), `one clear log line: ${lines.join(' | ')}`);
        if (process.platform !== 'win32') {
            assert.equal(fs.statSync(envPath).mode & 0o777, modeBefore, 'file mode not widened');
        }

        // Second start: value already usable — nothing changes, no new log line.
        const beforeSecond = fs.readFileSync(envPath, 'utf8');
        const second = withCapturedLog(() => prepareFirstRunSecrets({ envPath, env }));
        assert.equal(second.result.changed, false);
        assert.equal(fs.readFileSync(envPath, 'utf8'), beforeSecond, 'second start does not change the file');
        assert.ok(!second.lines.some((l) => l.includes('Fake salts changed once')), 'no regeneration log on second start');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('pre-flight first run: a .env without the key gets a usable generated value', () => {
    const { prepareFirstRunSecrets } = require(path.join(ROOT, 'utils', 'envSecrets.js'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-fakesalt-'));
    try {
        const envPath = path.join(dir, '.env');
        fs.writeFileSync(envPath, 'SETUP_COMPLETED=false\n');
        const env = { SETUP_COMPLETED: 'false' };
        const { result, lines } = withCapturedLog(() => prepareFirstRunSecrets({ envPath, env }));
        assert.equal(result.firstRun, true);
        assert.match(env.KDF_FAKE_SALT_SECRET, /^[0-9a-f]{64}$/);
        assert.match(fs.readFileSync(envPath, 'utf8'), /^KDF_FAKE_SALT_SECRET=[0-9a-f]{64}$/m);
        assert.ok(lines.some((l) => l.includes('must not be rotated')), 'generation is logged');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
