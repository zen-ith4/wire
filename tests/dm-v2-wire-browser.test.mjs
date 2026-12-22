// tests/dm-v2-wire-browser.test.mjs
//
// STEP 1B: real browsers, one process per account. v2 happy path.
//
// ROADMAP 13.2a: no legacy fixture, no raw passwords. The server boots on a
// fresh empty DB (schema-3), alice and bob are registered through the real
// scheme-3 path (registerUser -> /api/auth/register with a derived auth_key)
// and log in through the real UI (loginUi with PASSWORD). A fresh DB has no
// seed admin, so the ids are read from the pages instead of hardcoded ones.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import {
    startRealServer,
    newUserPage,
    closeUserBrowsers,
    openDmUi,
    registerUser,
    loginUi,
    PASSWORD,
} from './_acceptance-harness.mjs';
import { cleanupTmp, tmpDir } from './credentials/_fixture.mjs';
import { sendComposerMessage } from './_dm-ui-helpers.mjs';

const ALICE_NAME = 'alice';
const BOB_NAME = 'bob';

let server = null;

before(async () => {
    const dir = tmpDir();
    const dbPath = path.join(dir, 'wire.db');
    server = await startRealServer({ work: dir, extraEnv: { DB_PATH: dbPath } });

    await registerUser(server.origin, ALICE_NAME);
    await registerUser(server.origin, BOB_NAME);
});

after(async () => {
    await closeUserBrowsers();
    if (server) await server.stop();
    cleanupTmp();
});

test('v2 text end to end', async () => {
    const a = await newUserPage();
    const b = await newUserPage();
    await loginUi(a.page, server.origin, ALICE_NAME);
    await loginUi(b.page, server.origin, BOB_NAME);

    const ids = await Promise.all([
        a.page.evaluate(async () => (await import('/js/core/auth.js')).getCurrentUser().id),
        b.page.evaluate(async () => (await import('/js/core/auth.js')).getCurrentUser().id),
    ]);
    const [aliceId, bobId] = ids;

    // alice opens DM to bob
    await openDmUi(a.page, bobId, BOB_NAME);
    await a.page.type('#dm-input', 'hello v2');
    await sendComposerMessage(a.page);
    await a.page.waitForFunction(() => document.querySelectorAll('#dm-thread .chat-msg').length > 0, { timeout: 30000 });

    // bob opens DM to alice and should see the decrypted text
    await openDmUi(b.page, aliceId, ALICE_NAME);
    await b.page.waitForFunction(() => /hello v2/.test(document.body.innerText), { timeout: 30000 });

    await closeUserBrowsers();
});
