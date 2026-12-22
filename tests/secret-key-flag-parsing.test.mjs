// ROADMAP 13.2c: SECRET_KEY_UPGRADE_ENABLED is parsed strictly.
//
// The kill switch is validated in a child process through the real
// config/constants.js startup path (and server.js for the pre-constants
// placement):
//   * unset / empty / whitespace => false
//   * exact "true" / "false" after trimming => that boolean
//   * every other value (TRUE, 1, yes, ture, ...) => FATAL naming the
//     variable and accepted values, never echoing the value (a sentinel
//     that looks like a secret is used to prove it never appears);
//   * near-miss variable names whose uppercased name with non-alphanumerics
//     removed starts with SECRETKEYUPGRADE but is not the canonical name =>
//     FATAL naming the offending variable and the correct name;
//   * unrelated variables are untouched and do not affect parsing.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CANONICAL = 'SECRET_KEY_UPGRADE_ENABLED';
const LOAD_SNIPPET = "const c = require('./config/constants.js'); console.log('flag=' + String(c.SECRET_KEY_UPGRADE_ENABLED));";

// Minimal valid environment for config/constants.js (test mode, no DB open in
// constants; all four secrets are usable and mutually distinct).
const BASE_ENV = {
    PATH: process.env.PATH || '',
    SystemRoot: process.env.SystemRoot || '',
    NODE_ENV: 'test',
    SETUP_COMPLETED: 'true',
    JWT_SECRET: 'j'.repeat(48),
    KDF_FAKE_SALT_SECRET: 'k'.repeat(48),
    TOTP_ENC_KEY: 't'.repeat(48),
    EMAIL_VERIFICATION_SECRET: 'e'.repeat(48),
    DEFAULT_ADMIN_USER: '',
    DEFAULT_ADMIN_PASS: '',
};

function runNode(args, extraEnv = {}, timeout = 15000) {
    const env = { ...BASE_ENV };
    for (const [key, value] of Object.entries(extraEnv)) {
        if (value === undefined) delete env[key];
        else env[key] = value;
    }
    return spawnSync(process.execPath, args, {
        cwd: ROOT,
        encoding: 'utf8',
        env,
        timeout,
    });
}

function loadConstants(extraEnv = {}) {
    return runNode(['-e', LOAD_SNIPPET], extraEnv);
}

function assertFatalFlagValue(run, value, label) {
    assert.equal(run.status, 1, `${label}: must exit 1, got ${run.status}: ${run.stdout} ${run.stderr}`);
    const output = run.stderr + run.stdout;
    assert.match(output, /FATAL/);
    assert.match(output, new RegExp(CANONICAL));
    assert.match(output, /must be exactly "true" or "false"/);
    assert.match(output, /unset or empty means false/i);
    if (typeof value === 'string' && value.length > 0) {
        assert.equal(output.includes(value), false, `${label}: startup error must not echo the raw value`);
    }
}

test('flag parsing: unset/empty/whitespace and exact true/false after trim load with the expected boolean', () => {
    const cases = [
        { label: 'unset', env: {}, expected: false },
        { label: 'empty string', env: { [CANONICAL]: '' }, expected: false },
        { label: 'whitespace only', env: { [CANONICAL]: '   \t\n ' }, expected: false },
        { label: 'exact true', env: { [CANONICAL]: 'true' }, expected: true },
        { label: 'exact false', env: { [CANONICAL]: 'false' }, expected: false },
        { label: 'spaces around true', env: { [CANONICAL]: '  true  ' }, expected: true },
        { label: 'tabs/newline around false', env: { [CANONICAL]: '\tfalse\n' }, expected: false },
        { label: 'spaces around false', env: { [CANONICAL]: ' false ' }, expected: false },
    ];

    for (const { label, env, expected } of cases) {
        const run = loadConstants(env);
        assert.equal(run.status, 0, `${label}: must load cleanly, got ${run.status}: ${run.stdout} ${run.stderr}`);
        assert.equal(run.stdout.trim(), `flag=${expected}`, `${label}: wrong parsed value (stderr: ${run.stderr})`);
    }
});

test('flag parsing: every non-boolean value is FATAL naming the variable and accepted values, never echoing the value', () => {
    const invalidValues = [
        'TRUE',
        'False',
        '1',
        '0',
        'yes',
        'no',
        'on',
        'off',
        'ture',
        'enabled',
        'true1',
        'true false',
        'VALIDATION_SECRET_SENTINEL_9f3a7c2e',
    ];

    for (const value of invalidValues) {
        const run = loadConstants({ [CANONICAL]: value });
        assertFatalFlagValue(run, value, `invalid value ${JSON.stringify(value)}`);
    }
});

test('flag parsing: near-miss environment names are FATAL naming the offending name and the correct name', () => {
    const nearMisses = [
        'SECRET_KEY_UPGRADE_ENABLE',
        'SECRET_KEY_UPGRADE_ENABLEDD',
        'SECRET_KEY_UPGRADE_ENABLED_EXTRA',
        'SECRETKEYUPGRADE_ENABLED',
        'SECRET-KEY-UPGRADE-ENABLED',
        'secret_key_upgrade_enabled',
        'secretKeyUpgradeEnabled',
        'SECRET_KEY_UPGRADE',
    ];

    for (const offending of nearMisses) {
        // The canonical variable is unset here; a typo must not silently mean
        // "flag off".
        const run = loadConstants({ [offending]: 'true' });
        assert.equal(run.status, 1, `${offending}: must exit 1, got ${run.status}: ${run.stdout} ${run.stderr}`);
        const output = run.stderr + run.stdout;
        assert.match(output, /FATAL/);
        assert.match(output, /Near-miss environment variable/);
        assert.ok(output.includes(offending), `${offending}: error must name the offending variable: ${output}`);
        assert.ok(output.includes(CANONICAL), `${offending}: error must name the correct variable: ${output}`);
    }

    // Even when the canonical variable is also explicitly valid, a near-miss
    // alias is still refused (no silent shadowing).
    for (const offending of ['SECRET_KEY_UPGRADE_ENABLEDD', 'SECRETKEYUPGRADE_ENABLED']) {
        const run = loadConstants({ [CANONICAL]: 'true', [offending]: 'false' });
        assert.equal(run.status, 1, `${offending} + canonical: must still exit 1`);
        const output = run.stderr + run.stdout;
        assert.ok(output.includes(offending) && output.includes(CANONICAL), output);
    }

    // The value of a near-miss variable is never printed.
    const sentinel = 'NEAR_MISS_SECRET_SENTINEL_1a2b3c4d';
    const sentinelRun = loadConstants({ SECRET_KEY_UPGRADE_ENABLE: sentinel });
    assert.equal(sentinelRun.status, 1);
    assert.equal((sentinelRun.stderr + sentinelRun.stdout).includes(sentinel), false);
});

test('flag parsing: unrelated environment variables are ignored (values never validated by the flag parser)', () => {
    const env = {
        GROUPS_ENABLED: 'not-a-boolean',
        FAIL_SECRET_KEY_UPGRADE_ENABLED: 'not-a-boolean',
        SECRET_KEY_ROTATION_ENABLED: 'not-a-boolean',
        X_SECRET_KEY_UPGRADE_ENABLED: 'not-a-boolean',
    };
    const run = loadConstants(env);
    assert.equal(run.status, 0, `unrelated vars must not fatal: ${run.status}: ${run.stdout} ${run.stderr}`);
    assert.equal(run.stdout.trim(), 'flag=false');

    // And unrelated vars do not rescue a valid value or alter it.
    const runTrue = loadConstants({ ...env, [CANONICAL]: 'true' });
    assert.equal(runTrue.status, 0, `${runTrue.stdout} ${runTrue.stderr}`);
    assert.equal(runTrue.stdout.trim(), 'flag=true');
});

test('flag parsing: server.js validates the flag before requiring config/constants.js, and the helper is dependency-free', () => {
    const helper = fs.readFileSync(path.join(ROOT, 'utils', 'envFlags.js'), 'utf8');
    assert.doesNotMatch(helper, /\brequire\s*\(/, 'utils/envFlags.js must stay dependency-free');
    assert.match(helper, /process\.exit\(1\)/);

    const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    const preConstantsCheck = server.indexOf('readSecretKeyUpgradeEnabled();');
    const constantsRequire = server.indexOf("require('./config/constants')");
    assert.ok(preConstantsCheck > 0, 'server.js must call readSecretKeyUpgradeEnabled()');
    assert.ok(constantsRequire > 0, 'server.js must require config/constants');
    assert.ok(
        preConstantsCheck < constantsRequire,
        'server.js must validate the flag before requiring config/constants.js'
    );

    // Real server entry point with a bad value: exits fatally on the flag
    // before any port is bound or database opened.
    const run = runNode(['server.js'], { [CANONICAL]: 'ture' }, 15000);
    assert.equal(run.status, 1, `server.js must exit 1, got ${run.status}: ${run.stdout} ${run.stderr}`);
    assert.match(run.stderr + run.stdout, /SECRET_KEY_UPGRADE_ENABLED must be exactly "true" or "false"/);
    assert.equal((run.stderr + run.stdout).includes('ture'), false);
});
