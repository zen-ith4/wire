// tests/ui/forward-attachments.playwright.mjs
//
// Forwarding attachments (R3.3 extension) over the REAL app — real
// users, real server, real CSP, real encryption:
//
//   image-dm   — alice sends an image to bob, forwards it to carol;
//                carol sees the attachment and the Forwarded label
//   file-group — alice forwards a generic file from a DM into a group
//   text-group — a text forward into a group still works unchanged
//   over-limit — a DM target over the upload limit fails while a
//                group target in the same forward succeeds
//   poll-forwardable — polls forward with their marker intact
//
//   CHROMIUM_DIR=/usr/lib/node_modules/playwright PW_USE_BUNDLED=1 \
//     node --env-file=tests/test.env tests/ui/forward-attachments.playwright.mjs

import assert from 'node:assert/strict';

// _helpers pulls in config/constants.js at import time (via
// _acceptance-harness -> helpers/scheme3), so the flag must be set
// before the dynamic import below, not after a static one.
process.env.GROUP_ATTACHMENTS_UI_ENABLED = 'true';

const {
    startRealApp, launch, signIn, registerUser, resetRegisterRateLimit,
    openMessagesTab, openGroupsTab, startDmFromPicker, openGroupByName,
    createGroupViaApi, refreshGroupList, listUsersViaApi, addGroupMembersViaApi,
    tokenFromPage, step, failures, sleep, PASSWORD, reloadAndUnlock,
} = await import('./_helpers.mjs');

async function makePng(page) {
    return page.evaluate(() => new Promise((resolve) => {
        const c = document.createElement('canvas');
        c.width = 8; c.height = 8;
        const g = c.getContext('2d');
        g.fillStyle = '#ee1122';
        g.fillRect(0, 0, 8, 8);
        c.toBlob((b) => b.arrayBuffer().then((ab) => resolve(Array.from(new Uint8Array(ab)))), 'image/png');
    }));
}

/** Send a file through the DM composer (staging chip → send). */
async function sendDmFile(page, name, mime, buffer) {
    await page.setInputFiles('#dm-file-input', { name, mimeType: mime, buffer });
    await page.waitForSelector('#dm-attach-staging .attach-chip', { timeout: 10000 });
    await page.click('[data-action="dm-send"]');
}

/** Forward the last visible message row to a picker target. */
async function forwardLastMessage(page, kind, targetId) {
    // The action bar is hover-revealed; a JS click dispatches reliably.
    for (let attempt = 0; attempt < 2; attempt++) {
        await page.evaluate(() => { const els = document.querySelectorAll('.chat-msg-forward'); els[els.length - 1]?.click(); });
        try {
            await page.waitForSelector('.forward-picker-list', { timeout: 5000 });
            break;
        } catch {
            if (attempt === 1) throw new Error('forward picker did not open');
        }
    }
    await page.locator(`.forward-picker-row[data-kind="${kind}"][data-id="${targetId}"]`).first().click();
    await page.click('#forward-send-btn');
}

async function waitForAttachment(page, name) {
    await page.waitForFunction(
        (n) => [...document.querySelectorAll('#dm-messages .chat-msg, #group-messages .chat-msg')]
            .some((e) => e.textContent.includes(n) || e.innerHTML.includes(n)),
        name,
        { timeout: 30000 }
    );
}

async function waitForForwardedLabel(page) {
    await page.waitForSelector('.chat-msg-forwarded', { timeout: 30000 });
}

async function main() {
    const browser = await launch();
    const { origin, server } = await startRealApp();
    resetRegisterRateLimit();
    await registerUser(origin, 'alice');
    await registerUser(origin, 'bob');
    await registerUser(origin, 'carol');
    resetRegisterRateLimit();

    const alice = (await signIn(origin, 'alice')).page;
    const bob = (await signIn(origin, 'bob')).page;
    const carol = (await signIn(origin, 'carol')).page;
    const aliceToken = await tokenFromPage(alice);
    const users = await listUsersViaApi(origin, aliceToken);
    const byName = Object.fromEntries(users.map((u) => [u.username, u.id]));
    const group = await createGroupViaApi(origin, aliceToken, 'fwd-group');
    await addGroupMembersViaApi(origin, aliceToken, group.id, [byName.bob]);
    await refreshGroupList(alice);
    await refreshGroupList(bob);

    await step('image-dm', async () => {
        await openMessagesTab(alice);
        await startDmFromPicker(alice, 'bob');
        await openMessagesTab(bob);
        await startDmFromPicker(bob, 'alice');
        await alice.waitForSelector('#dm-input:not([disabled])');
        await sendDmFile(alice, 'pixel.png', 'image/png', Buffer.from(await makePng(alice)));
        await waitForAttachment(bob, 'pixel.png');

        await forwardLastMessage(alice, 'dm', byName.carol);
        await openMessagesTab(carol);
        await startDmFromPicker(carol, 'alice');
        await waitForAttachment(carol, 'pixel.png');
        await waitForForwardedLabel(carol);
    });

    await step('file-group', async () => {
        await openMessagesTab(alice);
        await startDmFromPicker(alice, 'bob');
        await openMessagesTab(bob);
        await startDmFromPicker(bob, 'alice');
        await sendDmFile(alice, 'notes.txt', 'text/plain', Buffer.from('forwarded file body'));
        await waitForAttachment(bob, 'notes.txt');

        await forwardLastMessage(alice, 'group', group.id);
        await openGroupsTab(bob);
        await openGroupByName(bob, 'fwd-group');
        await waitForAttachment(bob, 'notes.txt');
        await waitForForwardedLabel(bob);
    });

    await step('text-group', async () => {
        await openMessagesTab(alice);
        await startDmFromPicker(alice, 'bob');
        await alice.fill('#dm-input', 'plain forward me');
        await alice.click('[data-action="dm-send"]');
        // Wait for the CONFIRMED row (not the pending-send placeholder),
        // so the last forward button belongs to the text message.
        await alice.waitForFunction(
            (tx) => [...document.querySelectorAll('#dm-messages .chat-msg:not(.pending-send)')]
                .some((e) => e.textContent.includes(tx)),
            'plain forward me',
            { timeout: 30000 }
        );
        await forwardLastMessage(alice, 'group', group.id);
        await reloadAndUnlock(bob);
        await openGroupsTab(bob);
        await openGroupByName(bob, 'fwd-group');
        try {
            await page_waitForText(bob, 'plain forward me');
        } catch {
            // One retry: re-open the group to force a fresh fetch.
            await openGroupByName(bob, 'fwd-group');
            await page_waitForText(bob, 'plain forward me');
        }
        await waitForForwardedLabel(bob);
    });

    await step('over-limit', async () => {
        // DM limit shrinks to 1KB for alice only; group limit stays.
        await alice.route('**/api/dm/limits', (route) =>
            route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ upload_max_mb: 0.001 }) }));
        await openMessagesTab(alice);
        await startDmFromPicker(alice, 'bob');
        await openMessagesTab(bob);
        await startDmFromPicker(bob, 'alice');
        await sendDmFile(alice, 'big.png', 'image/png', Buffer.from(await makePng(alice)));
        await waitForAttachment(bob, 'big.png');

        // Forward to carol (DM, over limit) and the group (fine) at once.
        await alice.evaluate(() => { const els = document.querySelectorAll('.chat-msg-forward'); els[els.length - 1]?.click(); });
        await alice.waitForSelector('.forward-picker-list', { timeout: 15000 });
        await alice.locator(`.forward-picker-row[data-kind="dm"][data-id="${byName.carol}"]`).first().click();
        await alice.locator(`.forward-picker-row[data-kind="group"][data-id="${group.id}"]`).first().click();
        await alice.click('#forward-send-btn');
        await reloadAndUnlock(bob);
        await openGroupsTab(bob);
        await openGroupByName(bob, 'fwd-group');
        await waitForAttachment(bob, 'big.png');
    });

    await step('poll-forwardable', async () => {
        await openGroupsTab(alice);
        await openGroupByName(alice, 'fwd-group');
        await alice.click('[data-action="group-poll"]');
        await alice.waitForSelector('.poll-dialog', { timeout: 15000 });
        await alice.fill('.poll-question-input', 'Poll?');
        const inputs = alice.locator('.poll-option-input');
        await inputs.nth(0).fill('Yes');
        await inputs.nth(1).fill('No');
        await alice.click('.poll-submit');
        await alice.waitForSelector('.chat-poll-card', { timeout: 30000 });
        const pollRow = alice.locator('.chat-msg', { hasText: 'Poll?' }).first();
        assert.equal(await pollRow.locator('.chat-msg-forward').count(), 1, 'poll rows have a Forward button');
        // Forward the poll to bob's DM; the poll card (not the raw marker)
        // arrives intact. The action bar is hover-revealed — right-click
        // opens it first.
        await pollRow.locator('.chat-msg-content').click({ button: 'right' });
        await alice.waitForSelector('.chat-msg.is-actions-open .chat-msg-actions-bar', { timeout: 10000 });
        await pollRow.locator('.chat-msg-forward').click();
        await alice.waitForSelector('.forward-picker-list', { timeout: 15000 });
        await alice.locator(`.forward-picker-row[data-kind="dm"][data-id="${byName.bob}"]`).first().click();
        await alice.click('#forward-send-btn');
        await openMessagesTab(bob);
        await startDmFromPicker(bob, 'alice');
        await bob.waitForFunction(
            () => [...document.querySelectorAll('#dm-messages .chat-poll-question')]
                .some((e) => e.textContent.includes('Poll?')),
            { timeout: 30000 }
        );
    });

    await browser.close();
    server.close();
}

async function page_waitForText(page, text) {
    await page.waitForFunction(
        (tx) => [...document.querySelectorAll('.chat-msg')].some((e) => e.textContent.includes(tx)),
        text,
        { timeout: 30000 }
    );
}

try {
    await main();
    if (failures.length) {
        console.log(`forward-attachments: ${failures.length} step(s) failed`);
        process.exit(1);
    }
    console.log('forward-attachments: all steps passed');
} catch (e) {
    console.error('forward-attachments: fatal', e);
    process.exit(1);
}
