// tests/ui/saved-messages.playwright.mjs
//
// Roadmap R6.7 acceptance: Saved messages over the real app (real users,
// real server, real CSP, real encryption):
//
//   pinned-row   — before any save, the DM list carries a pinned
//                   "Saved messages" row at the top keyed by alice's own
//                   id, with the bookmark glyph
//   save         — save a DM message from bob's thread; the "Saved"
//                   toast fires and a real self-conversation now exists
//                   server-side
//   saved-thread — open the saved conversation: label in the header, no
//                   Block/Report/Verify buttons, "Saved messages"
//                   composer placeholder, and EXACTLY ONE rendered copy
//                   of the saved message (the sender+recipient double
//                   emit is absorbed by the client dedup)
//   phone        — 390px viewport: the pinned row opens the thread with
//                   no sideways scroll
//
//   CHROMIUM_DIR=/usr/lib/node_modules/playwright PW_USE_BUNDLED=1 \
//     node --env-file=tests/test.env tests/ui/saved-messages.playwright.mjs

import assert from 'node:assert/strict';
import {
    startRealApp, launch, signIn, registerUser, resetRegisterRateLimit,
    openMessagesTab, startDmFromPicker, sendDm, shot, step, failures,
    assertNoCsp, cspProblems, sleep, tokenFromPage, reloadAndUnlock,
} from './_helpers.mjs';

async function meId(origin, token) {
    const r = await fetch(`${origin}/api/me`, { headers: { Authorization: `Bearer ${token}` } });
    const body = await r.json();
    assert.equal(r.status, 200, '/api/me');
    return Number(body.id ?? body.user?.id);
}

async function main() {
    let browser = null, server = null, io = null, origin = '';

    try {
        browser = await launch();
        ({ origin, server, io } = await startRealApp());
        resetRegisterRateLimit();
        await registerUser(origin, 'alice');
        await registerUser(origin, 'bob');
        resetRegisterRateLimit();

        const alicePage = (await signIn(origin, 'alice')).page;
        const bobPage = (await signIn(origin, 'bob')).page;
        const aliceId = await meId(origin, await tokenFromPage(alicePage));

        // ---------------------------------------------------------------- 1
        await step('pinned-row', async () => {
            await openMessagesTab(alicePage);
            const row = alicePage.locator('#dm-conv-list .dm-conv').first();
            await row.waitFor({ timeout: 20000 });
            // No conversation exists yet, so the ONLY row is the pinned
            // synthetic one — and it must be alice's own id.
            assert.equal(
                await alicePage.locator('#dm-conv-list .dm-conv').count(),
                1,
                'before any save there is exactly one row: the pinned one'
            );
            assert.equal(await row.getAttribute('data-peer'), String(aliceId));
            assert.equal(await row.getAttribute('data-saved'), '1');
            assert.match(await row.locator('.dm-conv-name').textContent(), /Saved messages/i);
            // No avatar: the bookmark glyph stands in.
            assert.ok(await row.locator('.conv-avatar--saved').count(), 'bookmark glyph rendered');
            // Saved messages are your own messages — never an unseen badge.
            assert.equal(await row.locator('.dm-unread-badge').count(), 0, 'no unseen badge on the Saved row');
            await shot(alicePage, 'pinned-saved-row');
        });

        // ---------------------------------------------------------------- 2
        await step('save', async () => {
            await startDmFromPicker(alicePage, 'bob');
            await alicePage.waitForSelector('#dm-input', { timeout: 20000 });
            await sendDm(alicePage, 'a note to self in waiting');
            const bubble = alicePage.locator('#dm-messages .chat-msg', { hasText: 'a note to self in waiting' }).first();
            await bubble.waitFor({ timeout: 20000 });

            // Forwarding to Saved messages (the self-conversation) replaces
            // the old Save button: open the Forward picker and pick the
            // pinned Saved messages entry.
            await bubble.locator('.chat-msg-content').click({ button: 'right' });
            await alicePage.waitForSelector(
                '.chat-msg.is-actions-open .chat-msg-actions-bar',
                { timeout: 10000 }
            );
            await bubble.locator('.chat-msg-forward').click();
            await alicePage.waitForSelector('.forward-picker-list', { timeout: 10000 });
            await alicePage.locator('.forward-picker-row', { hasText: 'Saved messages' }).first().click();
            await alicePage.click('#forward-send-btn');

            // A real server row now exists: the pinned synthetic row is
            // replaced by the server one on the next list load (which the
            // sender-room echo triggers). Bob's conversation exists too,
            // so the assertion counts only rows for alice's own id.
            await sleep(1500);
            const serverRow = alicePage.locator(
                `#dm-conv-list .dm-conv[data-peer="${aliceId}"]`
            );
            await serverRow.waitFor({ timeout: 10000 });
            assert.equal(
                await alicePage.locator(`#dm-conv-list .dm-conv[data-peer="${aliceId}"]`).count(),
                1,
                'exactly one saved row — synthetic replaced, not duplicated'
            );
            await shot(alicePage, 'saved-toast');
        });

        // ---------------------------------------------------------------- 3
        await step('saved-thread', async () => {
            await alicePage.locator(`#dm-conv-list .dm-conv[data-peer="${aliceId}"]`).first().click();
            await alicePage.waitForSelector('#dm-messages .chat-msg', { timeout: 20000 });

            // Exactly one copy: emitNewDirectMessage fans out to the
            // sender room AND the recipient room — the same room twice —
            // and the client dedup must absorb it.
            await sleep(1000);
            assert.equal(
                await alicePage.locator('#dm-messages .chat-msg', { hasText: 'a note to self in waiting' }).count(),
                1,
                'the double emit renders exactly one row'
            );

            // Header: label instead of a peer name, bookmark stand-in.
            assert.match(
                await alicePage.locator('#dm-thread-top .chat-top-name').textContent(),
                /Saved messages/i
            );

            // No Block / Report / Verify (the server refuses all three),
            // no presence line, no profile card action.
            assert.equal(await alicePage.locator('#dm-block-btn').count(), 0, 'no block button');
            assert.equal(await alicePage.locator('#dm-report-btn').count(), 0, 'no report button');
            assert.equal(await alicePage.locator('#dm-key-verify-open').count(), 0, 'no verify button');
            assert.equal(await alicePage.locator('#dm-thread-status').count(), 0, 'no presence line');
            assert.equal(
                await alicePage.locator('#dm-thread-top [data-action="dm-open-profile-card"]').count(),
                0,
                'no profile card action'
            );

            // Composer placeholder names the conversation, not a peer.
            const placeholder = await alicePage.locator('#dm-input').getAttribute('placeholder');
            assert.match(placeholder, /Saved messages/i, `placeholder says "Saved messages", got "${placeholder}"`);

            // Sending from the self-conversation works and lands.
            await alicePage.locator('#dm-input').fill('second saved note');
            await alicePage.keyboard.press('Enter');
            const second = alicePage.locator('#dm-messages .chat-msg', { hasText: 'second saved note' }).first();
            await second.waitFor({ timeout: 20000 });
            await shot(alicePage, 'saved-thread');
        });

        // ---------------------------------------------------------------- 4
        await step('phone', async () => {
            const phone = await alicePage.context().newPage();
            await phone.setViewportSize({ width: 390, height: 844 });
            await phone.goto(origin);
            await reloadAndUnlock(phone);
            await openMessagesTab(phone);

            const row = phone.locator(`#dm-conv-list .dm-conv[data-peer="${aliceId}"]`).first();
            await row.waitFor({ timeout: 20000 });
            await row.click();
            await phone.waitForSelector('#dm-messages .chat-msg', { timeout: 20000 });

            const scroll = await phone.evaluate(() => ({
                w: window.innerWidth,
                sw: document.documentElement.scrollWidth,
            }));
            assert.ok(scroll.sw <= scroll.w, 'no sideways scroll with the saved thread open');
            await shot(phone, 'phone-saved-thread');
            await phone.close();
        });

        await assertNoCsp(alicePage, 'alice');
        await assertNoCsp(bobPage, 'bob');
        assert.equal(
            cspProblems.length,
            0,
            `console CSP problems: ${cspProblems.slice(0, 5).join(' | ')}`
        );
    } finally {
        if (io) io.close();
        if (server) server.close();
        if (browser) await browser.close();
    }

    if (failures.length) {
        console.error(`\n${failures.length} failure(s):`);
        for (const f of failures) console.error(`  - ${f}`);
        process.exitCode = 1;
    } else {
        console.log('\nsaved-messages: all steps passed');
    }
}

await main();