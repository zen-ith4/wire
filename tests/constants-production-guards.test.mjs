// tests/constants-production-guards.test.mjs
//
// Production startup guards in config/constants.js, exercised the way
// startup exercises them: a child process in production mode requiring
// the module. The wildcard-subnet refusal is the claim in
// docs/SECURITY_CLAIMS.md ("Public domain mode: ipRestrict cannot be the
// only gate"); these tests are its named tests.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadConstantsInProduction(extraEnv) {
    return spawnSync(
        process.execPath,
        ['-e', "const c = require('./config/constants.js'); console.log('subnet=' + c.ALLOWED_SUBNET);"],
        {
            cwd: ROOT,
            encoding: 'utf8',
            env: {
                PATH: process.env.PATH || '',
                SystemRoot: process.env.SystemRoot || '',
                NODE_ENV: 'production',
                JWT_SECRET: crypto.randomBytes(32).toString('hex'),
                // Production also refuses to start without this secret
                // (checked while the constants object is built, before the
                // wildcard-subnet guard at the bottom of the module).
                EMAIL_VERIFICATION_SECRET: crypto.randomBytes(32).toString('hex'),
                KDF_FAKE_SALT_SECRET: 'k'.repeat(48),
                TOTP_ENC_KEY: 't'.repeat(48),
                SETUP_COMPLETED: 'true',
                ...extraEnv,
            },
        }
    );
}

test('production refuses ALLOWED_SUBNET=0.0.0.0/0 at startup', () => {
    const run = loadConstantsInProduction({ ALLOWED_SUBNET: '0.0.0.0/0' });
    assert.equal(run.status, 1, `must exit 1, got ${run.status}: ${run.stdout} ${run.stderr}`);
    assert.match(run.stderr + run.stdout, /FATAL: ALLOWED_SUBNET must be restricted in production/);
});

test('production refuses ALLOWED_SUBNET=::/0 at startup', () => {
    const run = loadConstantsInProduction({ ALLOWED_SUBNET: '::/0' });
    assert.equal(run.status, 1, `must exit 1, got ${run.status}: ${run.stdout} ${run.stderr}`);
    assert.match(run.stderr + run.stdout, /FATAL: ALLOWED_SUBNET must be restricted in production/);
});

test('production starts with a restricted ALLOWED_SUBNET', () => {
    const run = loadConstantsInProduction({ ALLOWED_SUBNET: '10.0.0.0/8' });
    assert.equal(run.status, 0, `must load cleanly, got ${run.status}: ${run.stdout} ${run.stderr}`);
    assert.match(run.stdout, /subnet=10\.0\.0\.0\/8/);
});
