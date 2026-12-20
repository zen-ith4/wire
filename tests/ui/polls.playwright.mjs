// tests/ui/polls.playwright.mjs
//
// Roadmap R6.8 acceptance (docs/POLLS_DESIGN.md §5): polls over the
// REAL app — real users, real server, real CSP, real encryption:
//
//   create-vote  — alice creates a group poll via the composer dialog,
//                  bob votes, both clients show the updated counts;
//                  alice changes her vote and the count moves
//   dm-poll      — a poll in a DM works the same way
//   phone        — 390px viewport: the card fits without sideways scroll
//
//   CHROMIUM_DIR=/usr/lib/node_modules/playwright PW_USE_BUNDLED=1 \
//     node --env-file=tests/test.env tests/ui/polls.playwright.mjs

import assert from 'node:assert/strict';
import {
    startRealApp, launch, signIn, registerUser, resetRegisterRateLimit,
    openMessagesTab, openGroupsTab, startDmFromPicker, openGroupByName,
    createGroupViaApi, refreshGroupList, listUsersViaApi, addGroupMembersViaApi,
    tokenFromPage, step, failures, sleep, PASSWORD,
} from './_helpers.mjs';

/** Creates a poll through the composer dialog. */
async function createPoll(page, pollAction, question, options) {
    await page.click(`[data-action="${pollAction}"]`);
    await page.waitForSelector('.poll-dialog', { timeout: 15000 });
    await page.fill('.poll-question-input', question);
    const inputs = page.locator('.poll-option-input');
    for (let i = 0; i < options.length; i++) {
        await inputs.nth(i).fill(options[i]);
    }
    await page.click('.poll-submit');
    await page.waitForFunction(
        (q) => [...document.querySelectorAll('.chat-poll-question')]
            .some((e) => e.textContent.includes(q)),
        question,
        { timeout: 30000 }
    );
}

async function waitForCount(page, optionIndex, count) {
    await page.waitForFunction(
        ([idx, want]) => {
            const btn = document.querySelector(
                `.chat-poll-option[data-option-index="${idx}"] .chat-poll-option-count`);
            return btn && btn.textContent.trim() === String(want);
        },
        [optionIndex, count],
        { timeout: 30000 }
    );
}

async function vote(page, optionIndex) {
    await page.locator(`.chat-poll-option[data-option-index="${optionIndex}"]`).first().click();
}

async function main() {
    const browser = await launch();
    const { origin, server } = await startRealApp();
    resetRegisterRateLimit();
    await registerUser(origin, 'alice');
    await registerUser(origin, 'bob');
    resetRegisterRateLimit();

    const alice = (await signIn(origin, 'alice')).page;
    const bob = (await signIn(origin, 'bob')).page;
    const aliceToken = await tokenFromPage(alice);
    const users = await listUsersViaApi(origin, aliceToken);
    const byName = Object.fromEntries(users.map((u) => [u.username, u.id]));
    const group = await createGroupViaApi(origin, aliceToken, 'polls');
    await addGroupMembersViaApi(origin, aliceToken, group.id, [byName.bob]);
    await refreshGroupList(alice);
    await refreshGroupList(bob);

    await step('create-vote', async () => {
        await openGroupsTab(alice);
        await openGroupByName(alice, 'polls');
        await openGroupsTab(bob);
        await openGroupByName(bob, 'polls');

        await createPoll(alice, 'group-poll', 'Lunch?', ['Pizza', 'Salad']);
        await page_waitCard(bob);
        await waitForCount(bob, 0, 0);

        await vote(alice, 0);
        await waitForCount(bob, 0, 1);

        await vote(bob, 0);
        await waitForCount(alice, 0, 2);
        await waitForCount(bob, 0, 2);

        // Alice changes her vote: the count moves (latest wins).
        await vote(alice, 1);
        await waitForCount(alice, 0, 1);
        await waitForCount(alice, 1, 1);
        await waitForCount(bob, 0, 1);
        await waitForCount(bob, 1, 1);
    });

    await step('dm-poll', async () => {
        await openMessagesTab(alice);
        await startDmFromPicker(alice, 'bob');
        await openMessagesTab(bob);
        await startDmFromPicker(bob, 'alice');

        await createPoll(alice, 'dm-poll', 'Ship it?', ['Yes', 'No']);
        await page_waitCard(bob);
        await vote(bob, 0);
        await waitForCount(alice, 0, 1);
        await waitForCount(bob, 0, 1);
    });

    await step('phone', async () => {
        const phone = (await signIn(origin, 'alice', {
            viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
        })).page;
        await openGroupsTab(phone);
        await openGroupByName(phone, 'polls');
        await page_waitCard(phone);
        const overflow = await phone.evaluate(() =>
            document.documentElement.scrollWidth - window.innerWidth);
        assert.ok(overflow <= 1, `sideways scroll on phone viewport: ${overflow}px`);
    });

    await browser.close();
    server.close();
}

async function page_waitCard(page) {
    await page.waitForSelector('.chat-poll-card', { timeout: 30000 });
}

try {
    await main();
    if (failures.length) {
        console.log(`polls: ${failures.length} step(s) failed`);
        process.exit(1);
    }
    console.log('polls: all steps passed');
} catch (e) {
    console.error('polls: fatal', e);
    process.exit(1);
}
