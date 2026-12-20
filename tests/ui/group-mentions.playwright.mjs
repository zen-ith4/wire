// tests/ui/group-mentions.playwright.mjs
//
// Roadmap R6.2 acceptance (docs/GROUP_MENTIONS_DESIGN.md §8): @mentions
// over the REAL app — real users, real server, real CSP, real encryption:
//
//   chip          — a message mentioning a member renders a chip on both
//                   clients; unknown names stay plain; a mention inside
//                   bold chips too
//   autocomplete  — keyboard-only: typing @b opens the popup, ArrowDown
//                   moves, Enter accepts and inserts "@bobby "
//   mute-bypass   — a muted group stays silent for plain messages but a
//                   verified mention of the current user notifies
//                   (web dispatch; Notification stubbed to record)
//   phone         — 390px viewport: the popup is reachable and chips
//                   render without sideways scroll
//
//   CHROMIUM_DIR=/usr/lib/node_modules/playwright PW_USE_BUNDLED=1 \
//     node --env-file=tests/test.env tests/ui/group-mentions.playwright.mjs

import assert from 'node:assert/strict';
import {
    startRealApp, launch, signIn, registerUser, resetRegisterRateLimit,
    newPage, waitForAppShell, openGroupByName, createGroupViaApi,
    refreshGroupList, listUsersViaApi, addGroupMembersViaApi,
    tokenFromPage, shot, step, failures, sleep,
    assertNoCsp, waitBubble, PASSWORD,
} from './_helpers.mjs';

/** Install a recording Notification stub, then reload so it is in place.
 *  The identity key is in-memory only, so the reload lands on the unlock
 *  screen — re-authenticate with the same credentials. */
async function stubNotifications(page) {
    await page.addInitScript(() => {
        window.__notifs = [];
        window.Notification = class {
            static get permission() { return 'granted'; }
            constructor(title, opts) { window.__notifs.push({ title, opts }); }
            close() {}
        };
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.fill('#unlock-password', PASSWORD);
    await Promise.all([
        page.click('#unlock-form button[type="submit"], #unlock-form button'),
        waitForAppShell(page),
    ]);
    await sleep(800);
}

async function notificationCount(page) {
    return page.evaluate(() => window.__notifs?.length ?? -1);
}

async function waitForNotificationCount(page, n, what) {
    await page.waitForFunction(
        (want) => (window.__notifs?.length ?? 0) >= want,
        n,
        { timeout: 25000 }
    );
    return what;
}

/** Mute the currently open group via the header mute menu. */
async function muteOpenGroup(page) {
    await page.locator('.mute-control').first().click();
    await page.waitForSelector('.mute-menu-item', { timeout: 15000 });
    await page.locator('.mute-menu-item').first().click();
    await page.waitForFunction(() => !document.querySelector('.mute-menu'), null, { timeout: 10000 });
}

async function main() {
    let browser = null, server = null, io = null, origin = '';

    try {
        browser = await launch();
        ({ origin, server, io } = await startRealApp());
        resetRegisterRateLimit();
        await registerUser(origin, 'alice');
        await registerUser(origin, 'bob');
        await registerUser(origin, 'bobby');
        await registerUser(origin, 'carol');
        resetRegisterRateLimit();

        // Everyone signs in once so identity keys exist before any group
        // membership happens (adding a member whose key is unpublished
        // breaks sender-key rotation).
        const alice = (await signIn(origin, 'alice')).page;
        const bob = (await signIn(origin, 'bob')).page;
        await signIn(origin, 'bobby');
        await signIn(origin, 'carol');
        const aliceToken = await tokenFromPage(alice);

        const users = await listUsersViaApi(origin, aliceToken);
        const byName = Object.fromEntries(users.map((u) => [u.username, u.id]));

        const groupA = await createGroupViaApi(origin, aliceToken, 'mentions-a');
        const groupB = await createGroupViaApi(origin, aliceToken, 'mentions-b');
        await addGroupMembersViaApi(origin, aliceToken, groupA.id, [byName.bob, byName.bobby]);
        await addGroupMembersViaApi(origin, aliceToken, groupB.id, [byName.bob]);
        await refreshGroupList(alice);
        await refreshGroupList(bob);

        // ---------------------------------------------------------------- 1
        await step('chip', async () => {
            await openGroupByName(alice, 'mentions-a');
            await alice.fill('#group-input', 'hey @bob, welcome!');
            await alice.click('[data-action="group-send"]');
            await waitBubble(alice, 'hey @bob, welcome!');
            const chip = alice.locator('.chat-msg .chat-mention', { hasText: '@bob' });
            await chip.first().waitFor({ timeout: 15000 });
            assert.equal(await chip.first().getAttribute('data-user-id'), String(byName.bob),
                'the chip carries the resolved user id');

            await openGroupByName(bob, 'mentions-a');
            await waitBubble(bob, 'hey @bob, welcome!');
            const bobChip = bob.locator('.chat-msg .chat-mention', { hasText: '@bob' });
            await bobChip.first().waitFor({ timeout: 15000 });
            assert.equal(await bobChip.first().getAttribute('data-user-id'), String(byName.bob),
                'bob sees the chip on his client too');

            // Unknown name: plain text, no chip.
            await alice.fill('#group-input', 'hey @nobody, hi');
            await alice.click('[data-action="group-send"]');
            await waitBubble(alice, 'hey @nobody, hi');
            await sleep(600);
            assert.equal(
                await alice.locator('.chat-msg .chat-mention', { hasText: '@nobody' }).count(),
                0,
                'an unknown name must not chip'
            );

            // A mention inside bold chips too.
            await alice.fill('#group-input', '**hi @bob**');
            await alice.click('[data-action="group-send"]');
            await alice.waitForFunction(
                () => [...document.querySelectorAll('.chat-msg strong .chat-mention')]
                    .some((e) => e.textContent === '@bob'),
                null, { timeout: 15000 }
            );
            await shot(alice, 'mention-chip');
        });

        // ---------------------------------------------------------------- 2
        await step('autocomplete', async () => {
            await openGroupByName(alice, 'mentions-a');
            const input = alice.locator('#group-input');
            await input.click();
            await alice.keyboard.type('@b');
            const popup = alice.locator('.mention-popup');
            await popup.waitFor({ timeout: 15000 });
            assert.equal(await popup.locator('.mention-popup-option').count(), 2,
                'bob and bobby are suggested (alice is self, excluded)');
            await alice.keyboard.press('ArrowDown');
            assert.equal(
                await popup.locator('.mention-popup-option.is-active').textContent(),
                '@bobby'
            );
            await alice.keyboard.press('Enter');
            assert.equal(await input.inputValue(), '@bobby ',
                'Enter accepts the active candidate and inserts with a trailing space');
            assert.equal(await popup.isHidden(), true, 'popup closes after accept');

            // Escape closes without inserting.
            await input.click();
            await alice.keyboard.press('Control+a');
            await alice.keyboard.press('Backspace');
            await alice.keyboard.type('@bo');
            await popup.waitFor({ timeout: 15000 });
            await alice.keyboard.press('Escape');
            assert.equal(await popup.isHidden(), true);
            assert.equal(await input.inputValue(), '@bo', 'Escape leaves the fragment untouched');
            await shot(alice, 'mention-autocomplete');
        });

        // ---------------------------------------------------------------- 3
        await step('mute-bypass', async () => {
            await stubNotifications(bob);

            await openGroupByName(bob, 'mentions-a');
            await muteOpenGroup(bob);

            // Move on to another group so mentions-a is no longer active.
            await openGroupByName(bob, 'mentions-b');
            assert.equal(await notificationCount(bob), 0, 'no notifications yet');

            // A plain message in the muted group: silent.
            await openGroupByName(alice, 'mentions-a');
            await alice.fill('#group-input', 'plain hello');
            await alice.click('[data-action="group-send"]');
            await waitBubble(alice, 'plain hello');
            await sleep(2500);
            assert.equal(await notificationCount(bob), 0,
                'a plain message in a muted group must not notify');

            // A mention of bob: notifies despite the mute.
            await alice.fill('#group-input', '@bob check this out');
            await alice.click('[data-action="group-send"]');
            await waitForNotificationCount(bob, 1, 'mention notification');
            const payload = await bob.evaluate(() => window.__notifs[0]);
            assert.equal(payload.title, 'alice', 'the notification names the sender');
            assert.match(payload.opts.body, /@bob check this out/, 'the preview carries the mention text');
            await shot(bob, 'mention-notification');
        });

        // ---------------------------------------------------------------- 4
        await step('phone', async () => {
            await addGroupMembersViaApi(origin, aliceToken, groupA.id, [byName.carol]);
            const { page: phone } = await newPage(origin, {
                viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, label: 'phone',
            });
            await phone.fill('#auth-username', 'carol');
            await phone.fill('#auth-password', PASSWORD);
            await Promise.all([
                phone.click('#auth-form button'),
                waitForAppShell(phone),
            ]);
            await sleep(600);
            await openGroupByName(phone, 'mentions-a');
            const input = phone.locator('#group-input');
            await input.click();
            await phone.keyboard.type('@b');
            const popup = phone.locator('.mention-popup');
            await popup.waitFor({ timeout: 15000 });
            assert.ok(await popup.isVisible(), 'the popup is visible at 390px');
            const overflow = await phone.evaluate(() =>
                document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
            assert.equal(overflow, false, 'no sideways scroll with the popup open');
            await phone.keyboard.press('Escape');
            await shot(phone, 'mention-phone');
        });

        // ---------------------------------------------------------------- CSP sweep
        await assertNoCsp(alice, 'alice');
        await assertNoCsp(bob, 'bob');

        if (failures.length) {
            console.error(`group-mentions: ${failures.length} step(s) failed`);
            process.exitCode = 1;
        } else {
            console.log('group-mentions: all steps passed');
        }
    } finally {
        if (browser) await browser.close().catch(() => {});
        if (server) server.close();
    }
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
