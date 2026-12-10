// tests/ui/composer-send-flow.playwright.mjs
//
// Regression tests for the composer send-flow rework (issues 4 + 5):
//
//   attach-no-pending-row — an ordinary attachment send must NOT create a
//     "sending…" pending chat row: the staging chip is its progress/failure
//     surface, the real message renders exactly once, and the input is
//     cleared the moment the send starts.
//   attach-fail-retry    — a FAILED upload lands on its staging chip with a
//     retry button (never a failed chat row); retry re-sends the original
//     caption and the message renders exactly once.
//   dm-typed-during-flight — text typed while an earlier send is still in
//     flight survives: the socket echo of a send must never clear the
//     composer (the composer clears at send START, not at completion).
//   group-concurrent-sends — three sends fired back-to-back all arrive
//     exactly once (no loss, no duplicates, no stuck pending rows), on both
//     the sender and the receiver, and text typed mid-flight survives the
//     group echo too.
//
//   node --env-file=tests/test.env tests/ui/composer-send-flow.playwright.mjs
//
// DM is used for the attachment flows because DM attachments ship enabled;
// group attachments are behind a feature flag and covered by
// tests/groups/group-attachment-browser.test.mjs. The composer code under
// test (attachment path, claim queue, pending-row policy) is shared between
// both surfaces.

import assert from 'node:assert/strict';
import {
    startRealApp, launch, registerUser, signIn, openMessagesTab,
    startDmFromPicker, sendDm,
    openGroupByName, createGroupViaApi, addGroupMembersViaApi,
    listUsersViaApi, tokenFromPage, refreshGroupList,
    step, failures, log, sleep,
} from './_helpers.mjs';

let server = null, io = null, browser = null;

/** Count rows in a thread whose bubble text matches exactly. */
async function bubbleCount(page, threadSel, text) {
    return page.$$eval(`${threadSel} .chat-msg`, (els, t) =>
        els.filter((e) => (e.querySelector('.chat-bubble')?.textContent ?? '').trim() === t).length, text);
}

async function pendingRowCount(page, threadSel) {
    return page.$$eval(`${threadSel} .chat-msg.pending-send`, (els) => els.length);
}

/** Release a gated route after a fixed delay, but never hang longer than `hold`. */
function gatedRoute(page, pattern, holdMs, { fail = false } = {}) {
    let released = false;
    const handler = async (route) => {
        await sleep(holdMs);
        released = true;
        if (fail) {
            await route.fulfill({
                status: 500,
                contentType: 'application/json',
                body: JSON.stringify({ error: 'injected upload failure' }),
            });
        } else {
            await route.continue();
        }
    };
    return {
        install: () => page.route(pattern, handler),
        release: () => { released = true; },
    };
}

async function main() {
    browser = await launch();
    const app = await startRealApp();
    server = app.server;
    io = app.io;
    const origin = app.origin;

    for (const u of ['alice', 'bob']) await registerUser(origin, u);
    const B = (await signIn(origin, 'bob')).page; // Bob's keys must exist before any DM/group send
    const A = (await signIn(origin, 'alice')).page;
    await A.setViewportSize({ width: 1280, height: 800 });
    await B.setViewportSize({ width: 1280, height: 800 });

    // Establish the DM conversation (and its session keys) with one message.
    await openMessagesTab(A);
    await startDmFromPicker(A, 'bob');
    await sendDm(A, 'seed-conversation');
    await B.waitForSelector('.dm-layout.showing-thread #dm-input', { timeout: 20000 }).catch(() => {});

    // ------------------------------------------------------------------
    // 1. An attachment send never shows a pending chat row.
    // ------------------------------------------------------------------
    await step('attach-no-pending-row', async () => {
        // Hold the upload response so the chip's "uploading" state and the
        // absence of a pending row can be observed mid-flight.
        const gate = gatedRoute(A, '**/api/dm/upload', 1500);
        await gate.install();

        try {
            await A.setInputFiles('#dm-file-input', [{
                name: 'note.txt',
                mimeType: 'text/plain',
                buffer: Buffer.from('a note for bob', 'utf8'),
            }]);
            await A.waitForSelector('#dm-attach-staging .attach-chip', { timeout: 10000 });

            await A.fill('#dm-input', 'attachment caption A');
            await A.click('[data-action="dm-send"]');

            // The chip is the progress surface…
            await A.waitForSelector('#dm-attach-staging .attach-chip.uploading', { timeout: 5000 });

            // …and while it uploads, NO "sending…" chat row exists, and the
            // input is already cleared (the composer clears at send START).
            await sleep(150);
            assert.equal(await pendingRowCount(A, '#dm-messages'), 0,
                'an attachment send must not create a pending chat row');
            for (let i = 0; i < 8; i++) {
                assert.equal(await pendingRowCount(A, '#dm-messages'), 0,
                    'no pending chat row appears at any point during the upload');
                assert.ok(await A.locator('#dm-attach-staging .attach-chip').count() >= 1,
                    'the staging chip stays visible while uploading');
                await sleep(100);
            }
            assert.equal(await A.inputValue('#dm-input'), '',
                'the input is cleared the moment the send starts');

            await gate.release();
            await sleep(300);

            // Upload completes: the chip disappears and the real message
            // renders EXACTLY ONCE.
            await A.waitForFunction(
                () => !document.querySelector('#dm-attach-staging .attach-chip'),
                null, { timeout: 15000 },
            );
            await A.waitForFunction(
                () => [...document.querySelectorAll('#dm-messages .chat-bubble')]
                    .some((e) => e.textContent.includes('attachment caption A')),
                null, { timeout: 25000 },
            );
            assert.equal(await bubbleCount(A, '#dm-messages', 'attachment caption A'), 1,
                'the attachment message renders exactly once');
            assert.equal(await pendingRowCount(A, '#dm-messages'), 0,
                'no pending chat row is left behind after a successful attachment send');
        } finally {
            await A.unroute('**/api/dm/upload').catch(() => {});
        }
    });

    // ------------------------------------------------------------------
    // 2. A failed upload lands on the chip (with retry), never a failed
    //    chat row — and retry re-sends the original caption.
    // ------------------------------------------------------------------
    await step('attach-fail-retry', async () => {
        await A.route('**/api/dm/upload', (route) => route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'injected upload failure' }),
        }));

        try {
            await A.setInputFiles('#dm-file-input', [{
                name: 'fail.txt',
                mimeType: 'text/plain',
                buffer: Buffer.from('this upload will fail', 'utf8'),
            }]);
            await A.waitForSelector('#dm-attach-staging .attach-chip', { timeout: 10000 });
            await A.fill('#dm-input', 'caption B');
            await A.click('[data-action="dm-send"]');

            // Failure surfaces on the chip: error state + retry button.
            await A.waitForSelector('#dm-attach-staging .attach-chip.error', { timeout: 15000 });
            assert.ok(
                await A.locator('#dm-attach-staging .attach-chip.error .attach-chip-retry').count() >= 1,
                'the failed chip offers a retry button'
            );

            // …NOT on the thread: no pending row, no failed row, and the
            // input was cleared at send start (the caption lives on the chip).
            assert.equal(await pendingRowCount(A, '#dm-messages'), 0,
                'a failed attachment send creates no pending chat row');
            assert.equal(await A.$$eval('#dm-messages .chat-msg.is-failed', (els) => els.length), 0,
                'a failed attachment send creates no failed chat row');
            assert.equal(await A.inputValue('#dm-input'), '',
                'the input is cleared at send start even though the send will fail');

            // Retry with the upload failing again would keep the chip in the
            // error state — check that, then let the retry succeed.
            await A.unroute('**/api/dm/upload').catch(() => {});
            await A.route('**/api/dm/upload', (route) => route.fulfill({
                status: 500,
                contentType: 'application/json',
                body: JSON.stringify({ error: 'injected upload failure' }),
            }));
            await A.click('#dm-attach-staging .attach-chip.error .attach-chip-retry');
            await A.waitForSelector('#dm-attach-staging .attach-chip.error .attach-chip-retry', { timeout: 15000 });
            assert.equal(await pendingRowCount(A, '#dm-messages'), 0,
                'a retry that fails again still creates no pending chat row');

            // Now let the retry succeed.
            await A.unroute('**/api/dm/upload').catch(() => {});
            await A.click('#dm-attach-staging .attach-chip.error .attach-chip-retry');
            await A.waitForFunction(
                () => !document.querySelector('#dm-attach-staging .attach-chip'),
                null, { timeout: 15000 },
            );
            await A.waitForFunction(
                () => [...document.querySelectorAll('#dm-messages .chat-bubble')]
                    .some((e) => e.textContent.includes('caption B')),
                null, { timeout: 25000 },
            );
            assert.equal(await bubbleCount(A, '#dm-messages', 'caption B'), 1,
                'the retried attachment message renders exactly once');
            assert.equal(await pendingRowCount(A, '#dm-messages'), 0,
                'no pending chat row is left behind after a retried attachment send');
        } finally {
            await A.unroute('**/api/dm/upload').catch(() => {});
        }
    });

    // ------------------------------------------------------------------
    // 3. Text typed while an earlier send is in flight is never cleared
    //    by the echo of the in-flight send (the composer clears at send
    //    START; the socket echo must not touch the input at all).
    // ------------------------------------------------------------------
    await step('dm-typed-during-flight', async () => {
        // Delay the server's HTTP response so the socket echo of the first
        // message is guaranteed to land while the second one is still
        // being typed — exactly the race the old echo-clear code lost.
        await A.route('**/api/dm/messages', async (route) => {
            if (route.request().method() === 'POST') {
                await sleep(400);
                return route.continue();
            }
            return route.continue();
        });

        try {
            await A.fill('#dm-input', 'flight-A');
            await A.press('#dm-input', 'Enter');
            await A.fill('#dm-input', 'typed-during-flight');

            await A.waitForFunction(
                () => [...document.querySelectorAll('#dm-messages .chat-bubble')]
                    .some((e) => e.textContent.trim() === 'flight-A'),
                null, { timeout: 25000 },
            );

            assert.equal(await A.inputValue('#dm-input'), 'typed-during-flight',
                'the echo of the in-flight send must not clear text typed afterwards');

            await A.press('#dm-input', 'Enter');
            await A.waitForFunction(
                () => [...document.querySelectorAll('#dm-messages .chat-bubble')]
                    .some((e) => e.textContent.trim() === 'typed-during-flight'),
                null, { timeout: 25000 },
            );

            assert.equal(await bubbleCount(A, '#dm-messages', 'flight-A'), 1,
                'the first message rendered exactly once');
            assert.equal(await bubbleCount(A, '#dm-messages', 'typed-during-flight'), 1,
                'the second message rendered exactly once');

            // The socket echo renders the real rows before the delayed
            // HTTP confirmations land; the confirmations must still clear
            // every optimistic row (no stuck "Sending…" placeholders).
            await A.waitForFunction(
                () => document.querySelectorAll('#dm-messages .chat-msg.pending-send').length === 0,
                null, { timeout: 15000 },
            );
            assert.equal(await pendingRowCount(A, '#dm-messages'), 0,
                'no pending rows are left behind once both sends confirmed');
        } finally {
            await A.unroute('**/api/dm/messages').catch(() => {});
        }
    });

    // ------------------------------------------------------------------
    // 4. Three sends fired back-to-back all arrive exactly once — on both
    //    the sender and the receiver — with no stuck pending rows, and text
    //    typed mid-flight survives the group echo as well.
    // ------------------------------------------------------------------
    await step('group-concurrent-sends', async () => {
        const token = await tokenFromPage(A);
        const users = await listUsersViaApi(origin, token);
        const group = await createGroupViaApi(origin, token, 'SendRace');
        await addGroupMembersViaApi(origin, token, group.id,
            users.find((u) => u.username === 'bob').id);
        await refreshGroupList(A);
        await refreshGroupList(B);
        await openGroupByName(A, 'SendRace');
        await openGroupByName(B, 'SendRace');
        await sleep(500); // let the KDM exchange settle

        // Delay only the POSTs: GETs (history fetches, since-polls) must
        // keep flowing. The socket echo of each send lands before its
        // delayed HTTP response, which is the window the old echo-clear
        // code lost text in.
        await A.route('**/api/groups/*/messages', async (route) => {
            if (route.request().method() === 'POST') {
                await sleep(300);
                return route.continue();
            }
            return route.continue();
        });

        try {
            const texts = ['grp-race-1', 'grp-race-2', 'grp-race-3'];
            for (const t of texts) {
                await A.fill('#group-input', t);
                await A.press('#group-input', 'Enter');
            }

            // Typed while the three sends are still in flight — it must
            // survive every echo that lands.
            await A.fill('#group-input', 'grp-typed-during-flight');

            for (const t of texts) {
                await A.waitForFunction(
                    (tx) => [...document.querySelectorAll('#group-messages .chat-bubble')]
                        .some((e) => e.textContent.trim() === tx),
                    t, { timeout: 25000 },
                );
            }

            // The fourth message is typed but NOT sent yet: it must still
            // be in the input after every echo of the three in-flight
            // sends has landed (the group echo handler used to clear it).
            assert.equal(await A.inputValue('#group-input'), 'grp-typed-during-flight',
                'text typed during in-flight group sends survives');

            await A.press('#group-input', 'Enter');
            await A.waitForFunction(
                () => [...document.querySelectorAll('#group-messages .chat-bubble')]
                    .some((e) => e.textContent.trim() === 'grp-typed-during-flight'),
                null, { timeout: 25000 },
            );
            await A.waitForFunction(
                () => document.querySelectorAll('#group-messages .chat-msg.pending-send').length === 0,
                null, { timeout: 15000 },
            );

            const all = [...texts, 'grp-typed-during-flight'];
            for (const t of all) {
                assert.equal(await bubbleCount(A, '#group-messages', t), 1,
                    `"${t}" rendered exactly once on the sender`);
                assert.equal(await bubbleCount(B, '#group-messages', t), 1,
                    `"${t}" rendered exactly once on the receiver`);
            }
            assert.equal(await pendingRowCount(A, '#group-messages'), 0,
                'no pending rows are stuck on the sender');
            assert.equal(await B.$$eval('#group-messages .chat-msg.is-failed', (els) => els.length), 0,
                'no failed rows on the receiver');
        } finally {
            await A.unroute('**/api/groups/*/messages').catch(() => {});
        }
    });
}

try {
    await main();
} catch (e) {
    failures.push(`fatal: ${e.stack || e.message}`);
} finally {
    await browser?.close().catch(() => {});
    if (io) await new Promise((r) => io.close(() => r()));
    if (server?.listening) await new Promise((r) => server.close(r));
}

if (failures.length) {
    console.error('\nFAILED:\n - ' + failures.join('\n - '));
    process.exit(1);
}
log('ALL PASSED. Screenshots in', 'composer-send-flow');
process.exit(0);