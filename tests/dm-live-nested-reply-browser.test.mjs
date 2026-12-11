// tests/dm-live-nested-reply-browser.test.mjs
//
// REGRESSION: a v2 DM that replies to a message which is ITSELF a reply could not
// be opened when it arrived over the SOCKET, while the same row opened fine after
// a reload. Both sides showed "Unable to decrypt" live, and the reload read it.
//
// Why: a v2 envelope binds replyToId into its AAD. To open the QUOTED row the
// receiver must pass the quoted row's own reply_to_id. The REST reads attach it
// (controllers/dm.controller.js attachDmReplyToIds), but the live socket payload is
// services/dm.service.js shapeReplyTo(), which never put it inside `reply_to`.
// decryptDmMessage() therefore passed 0 for a quote that was bound to a real id,
// and AES-GCM failed with "operation-specific reason" - the exact live signature.
//
// This test drives the real composer, the real thread and the real socket, then
// reloads and proves the REST path disagrees with the live one. It must fail
// before the fix and pass after it.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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
import { Database, cleanupTmp, tmpDir, FIXTURE_DB } from './credentials/_fixture.mjs';
import { sendComposerMessage } from './_dm-ui-helpers.mjs';

const PLACEHOLDER = 'Unable to decrypt';
const AN = 'nreprlya';
const BN = 'nreprlyb';

let workDir = null;
let dbPath = null;
let server = null;
let PAIR = null;

async function pollUntil(probe, { timeout = 20000, step = 50, what = 'a condition', describe = null } = {}) {
    const deadline = Date.now() + timeout;
    let last = null;
    while (Date.now() < deadline) {
        last = await probe();
        if (last) return last;
        await new Promise((r) => setTimeout(r, step));
    }
    const detail = describe ? `; ${await describe(last)}` : `; last probe ${JSON.stringify(last)}`;
    throw new Error(`timed out after ${timeout}ms waiting for ${what}${detail}`);
}

const withDb = (fn) => {
    const db = new Database(dbPath, { readonly: false });
    try {
        return fn(db);
    } finally {
        db.close();
    }
};

const lastRow = () => withDb((db) => db.prepare(
    'SELECT id, sender_id, recipient_id, reply_to_id FROM direct_messages ORDER BY id DESC LIMIT 1'
).get());

const rowsInThread = (page) => page.evaluate(() => [...document.querySelectorAll('#dm-messages > .chat-msg')].map((el) => ({
    id: Number(el.dataset.msgId),
    bubble: (el.querySelector('.chat-bubble')?.textContent ?? el.textContent ?? '').trim(),
})));

const placeholderIds = async (page) => (await rowsInThread(page))
    .filter((r) => r.bubble === PLACEHOLDER)
    .map((r) => r.id);

const waitForRow = (page, id, what) => pollUntil(
    async () => (await rowsInThread(page)).some((r) => r.id === id),
    { what, describe: async () => JSON.stringify(await rowsInThread(page)) }
);

const sendOnce = async (page, text) => {
    await page.type('#dm-input', text);
    await sendComposerMessage(page);
};

/** Enter reply mode through the app's own handler, then wait for the active bar. */
const replyTo = (page, id) => page.waitForFunction((pid) => {
    window.replyToDmMessage(pid);
    return !!document.querySelector('#dm-reply-preview.active .reply-preview-body');
}, { timeout: 20000, polling: 100 }, id);

async function reloadUser(page) {
    await page.reload({ waitUntil: 'domcontentloaded' });
    const locked = await page.waitForSelector('#unlock-password', { timeout: 20000 }).then(() => true, () => false);
    if (locked) {
        await page.waitForFunction(() => {
            const f = document.getElementById('unlock-form');
            return !!f && typeof f.onsubmit === 'function';
        }, { timeout: 20000 });
        await page.type('#unlock-password', PASSWORD);
        await page.evaluate(() => document.getElementById('unlock-form').requestSubmit());
    }
    await page.waitForSelector('.nav-link[data-view="messages"]', { timeout: 60000 });
    await pollUntil(
        () => page.evaluate(async () => !!(await import('/js/crypto/identity-service.js')).getCurrentIdentity()),
        { timeout: 30000, what: 'the identity to be unlocked again' }
    );
}

before(async () => {
    workDir = tmpDir();
    dbPath = path.join(workDir, 'wire.db');
    fs.copyFileSync(FIXTURE_DB, dbPath);
    const { runMigrations } = await import('../database/migrations.js');
    const db0 = new Database(dbPath, { readonly: false });
    runMigrations(db0);
    db0.close();

    server = await startRealServer({
        work: workDir,
        extraEnv: { DB_PATH: dbPath, LOADTEST_DISABLE_RATE_LIMITS: 'true' },
    });

    withDb((db) => db.prepare('DELETE FROM direct_messages').run());

    await registerUser(server.origin, AN);
    await registerUser(server.origin, BN);
    const a = await newUserPage();
    const b = await newUserPage();
    await loginUi(a.page, server.origin, AN);
    await loginUi(b.page, server.origin, BN);
    const ids = await Promise.all([
        a.page.evaluate(async () => (await import('/js/core/auth.js')).getCurrentUser().id),
        b.page.evaluate(async () => (await import('/js/core/auth.js')).getCurrentUser().id),
    ]);
    PAIR = { a, b, aid: ids[0], bid: ids[1] };
});

after(async () => {
    await closeUserBrowsers();
    if (server) await server.stop();
    cleanupTmp();
});

test('live: a reply to a reply opens over the socket exactly as it does after a REST reload', { timeout: 240000 }, async () => {
    const { a, b, aid, bid } = PAIR;

    await openDmUi(a.page, bid, BN);
    await openDmUi(b.page, aid, AN);

    // 1. A sends the root.
    await sendOnce(a.page, 'nested-root');
    const root = lastRow();
    await waitForRow(b.page, root.id, 'bob to receive the root over the socket');

    // 2. B replies to the root. This reply is bound to replyToId = root.id.
    await replyTo(b.page, root.id);
    await sendOnce(b.page, 'nested-b-reply');
    const mid = lastRow();
    assert.equal(Number(mid.reply_to_id), Number(root.id), 'the server must keep the reply target');
    await waitForRow(a.page, mid.id, 'alice to receive bob\'s reply over the socket');

    // 3. A replies to THAT reply: the quoted row is itself a v2 reply, so opening
    //    it needs ITS reply_to_id, which the live payload did not carry.
    await replyTo(a.page, mid.id);
    await sendOnce(a.page, 'nested-a-child');
    const child = lastRow();
    assert.equal(Number(child.reply_to_id), Number(mid.id), 'the server must keep the nested reply target');

    await waitForRow(a.page, child.id, 'alice to process her own nested reply');
    await waitForRow(b.page, child.id, 'bob to process the nested reply');

    const live = {
        alice: await placeholderIds(a.page),
        bob: await placeholderIds(b.page),
    };

    // 4. The REST path attaches the quoted row's reply_to_id, so a reload can open
    //    the very same row. Reading it proves the live/REST divergence.
    await reloadUser(b.page);
    await openDmUi(b.page, aid, AN);
    await pollUntil(
        async () => (await rowsInThread(b.page)).length >= 3,
        { what: 'bob to reload the three rows from REST' }
    );
    const afterReload = {
        bob: await placeholderIds(b.page),
        rows: await rowsInThread(b.page),
    };

    console.log('NESTED-REPLY-SUMMARY ' + JSON.stringify({
        root: root.id,
        mid: mid.id,
        child: child.id,
        live,
        afterReload,
    }, null, 2));

    assert.deepEqual(live.alice, [], `alice's live nested reply must open; placeholders: ${JSON.stringify(live.alice)}`);
    assert.deepEqual(live.bob, [], `bob's live nested reply must open; placeholders: ${JSON.stringify(live.bob)}`);
    assert.deepEqual(afterReload.bob, [], 'the same row must open after a REST reload too');
});
