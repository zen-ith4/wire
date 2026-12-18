// tests/groups/group-attachments-env-flag.test.mjs
//
// The operator switch for the group attachments UI.
//
// GROUP_ATTACHMENTS_UI_ENABLED in .env used to be a client-side source
// constant nobody could turn on without editing the tree. It is now read by
// config/constants.js and reported by GET /api/me as
// group_attachments_enabled, and core/auth.js applies it to the client flag
// (tests/auth-set-current-user.test.mjs). This file pins the two ends that
// live on the server:
//
//   - only the exact string "true" enables it (an unset .env, "1", "yes" and
//     "false" all stay OFF, which is the shipped default);
//   - with the flag on, the REAL server really advertises it on /api/me.
//
// Deliberately NOT a browser test: the composer markup under flag-on is
// covered by group-attachment-browser.test.mjs through the test hook.

import './_env.mjs'; // must be first: it sets the env constants.js reads

// Must be set before the (dynamic, below) import of _test-server.mjs, which
// pulls in config/constants.js. A static import would be hoisted above this
// line and the flag would still be off.
process.env.GROUP_ATTACHMENTS_UI_ENABLED = 'true';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { ROOT } from '../credentials/_fixture.mjs';

const require = createRequire(import.meta.url);
const cred = require('../../utils/credentials.js');

const { startTestServer } = await import('./_test-server.mjs');

test('only the exact string "true" enables the env switch', () => {
    const read = 'console.log(JSON.stringify(require("./config/constants.js").GROUP_ATTACHMENTS_UI_ENABLED))';

    for (const [value, expected] of [
        [undefined, false], // no .env entry: the shipped default
        ['true', true],
        ['false', false],
        ['1', false],
        ['yes', false],
        ['TRUE', false],
    ]) {
        const env = { ...process.env };
        delete env.GROUP_ATTACHMENTS_UI_ENABLED;
        if (value !== undefined) env.GROUP_ATTACHMENTS_UI_ENABLED = value;

        const run = spawnSync(process.execPath, ['-e', read], { cwd: ROOT, env, encoding: 'utf8' });
        // constants.js exits when the required secrets are missing; the runner
        // supplies them, so silence is not an acceptable "off" here.
        assert.equal(run.status, 0, run.stderr);
        assert.equal(JSON.parse(run.stdout.trim()), expected, `GROUP_ATTACHMENTS_UI_ENABLED=${value}`);
    }
});

test('GET /api/me advertises the operator switch', async (t) => {
    const server = await startTestServer();
    t.after(() => server.stop());

    const salt = cred.newKdfSalt();
    const { authKey } = cred.deriveCredentialsNode('a very long flag probe password', salt);
    const credentials = {
        username: 'flagprobe',
        email: 'flagprobe@x.invalid',
        auth_key: authKey,
        kdf_salt: salt,
        kdf_iterations: cred.KDF_ITERATIONS,
    };

    const registered = await fetch(`${server.origin}/api/auth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(credentials),
    });
    assert.equal(registered.status, 201, await registered.text());

    const login = await fetch(`${server.origin}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: credentials.username, auth_key: authKey }),
    });
    const { token } = await login.json();
    assert.equal(login.status, 200);

    const me = await fetch(`${server.origin}/api/me`, {
        headers: { authorization: `Bearer ${token}` },
    });
    const body = await me.json();
    assert.equal(me.status, 200);
    assert.equal(body.group_attachments_enabled, true, 'GROUP_ATTACHMENTS_UI_ENABLED=true must reach /api/me');
    assert.equal(body.groups_enabled, true);
});
