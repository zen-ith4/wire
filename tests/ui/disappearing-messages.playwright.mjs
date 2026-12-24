// tests/ui/disappearing-messages.playwright.mjs
//
// Roadmap R6.3 acceptance: the disappearing-message header flow over
// the real app (real users, real server, real CSP, real encryption):
//
//   dm-header     — open a DM, the clock control is there and reads
//                   "off"; the menu offers Off / 1h / 24h / 7d /
//                   custom; choosing 1 hour lights the control and
//                   drops the system notice into the thread
//   dm-peer-sync  — bob opens the same DM: his control lit without
//                   any action of his (the event landed); a sent
//                   message carries a countdown label on BOTH sides;
//                   alice's list row carries the clock glyph
//   dm-turn-off   — turning it off dims the control, retires the
//                   notice, clears the list glyph
//   custom-range  — the custom option validates hours inline (error
//                   keeps the menu open; a valid value applies)
//   group-elevate — a plain member sees the group menu read-only;
//                   after promotion the same member gets the full menu
//   phone         — 390px viewport: the menu opens, no sideways scroll
//
// Expiry itself (rows vanishing at TTL) is unit-covered by
// tests/chat-expiry.test.mjs — waiting out a server-stamped timer in
// a browser test would mean waiting an hour, so the acceptance stops
// at the setting UI and the rendered expiry affordances.
//
//   CHROMIUM_DIR=/usr/lib/node_modules/playwright PW_USE_BUNDLED=1 \
//     node --env-file=tests/test.env tests/ui/disappearing-messages.playwright.mjs

import assert from 'node:assert/strict';
import {
    startRealApp, launch, signIn, registerUser, resetRegisterRateLimit,
    openMessagesTab, startDmFromPicker, sendDm, createGroupViaApi,
    addGroupMembersViaApi, promoteGroupAdminViaApi, openGroupByName,
    refreshGroupList, tokenFromPage, reloadAndUnlock, shot, step, failures,
    assertNoCsp, cspProblems, sleep,
} from './_helpers.mjs';

const dmTimerBtn = (page, id) =>
    page.locator(`#dm-thread-top .timer-control[data-timer-kind="dm"][data-timer-id="${id}"]`);

const groupTimerBtn = (page, id) =>
    page.locator(`#group-active-panel .timer-control[data-timer-kind="group"][data-timer-id="${id}"]`);

async function openMenu(page, btn) {
    await btn.click();
    await page.waitForSelector('.timer-menu', { timeout: 5000 });
    return page.locator('.timer-menu').first();
}

async function closeMenu(page, btn) {
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('.timer-menu'), null, { timeout: 5000 });
    return btn;
}

async function menuItemLabels(page) {
    return page.$$eval('.timer-menu .timer-menu-item', (els) => els.map((e) => e.textContent.trim()));
}

async function pick(page, label) {
    const item = page.locator('.timer-menu .timer-menu-item', { hasText: label }).first();
    await item.click();
    await page.waitForFunction(() => !document.querySelector('.timer-menu'), null, { timeout: 5000 });
}

async function userIds(origin, tokens) {
    const out = {};
    for (const [name, token] of Object.entries(tokens)) {
        const r = await fetch(`${origin}/api/me`, { headers: { Authorization: `Bearer ${token}` } });
        const body = await r.json();
        assert.equal(r.status, 200, `/api/me for ${name}`);
        out[name] = body.id ?? body.user?.id;
    }
    return out;
}

async function main() {
    let browser = null, server = null, io = null, origin = '';
    const tokens = {};

    try {
        browser = await launch();
        ({ origin, server, io } = await startRealApp());
        resetRegisterRateLimit();
        await registerUser(origin, 'alice');
        await registerUser(origin, 'bob');
        await registerUser(origin, 'carol');
        resetRegisterRateLimit();

        const alicePage = (await signIn(origin, 'alice')).page;
        const bobPage = (await signIn(origin, 'bob')).page;
        tokens.alice = await tokenFromPage(alicePage);
        tokens.bob = await tokenFromPage(bobPage);
        const ids = await userIds(origin, tokens);

        // ---------------------------------------------------------------- 1
        await step('dm-open', async () => {
            // Both pages open the SAME DM before anything changes: this
            // puts both sockets (and both header controls) in a known
            // state, so the sync step below tests live event delivery
            // instead of racing socket startup against a setting change.
            await openMessagesTab(alicePage);
            await startDmFromPicker(alicePage, 'bob');
            await openMessagesTab(bobPage);
            await startDmFromPicker(bobPage, 'alice');
            await alicePage.waitForSelector('#dm-input', { timeout: 20000 });
            await bobPage.waitForSelector('#dm-input', { timeout: 20000 });
            await sleep(500); // let both sockets settle
            // Record every timers-changed event bob's window sees.
            await bobPage.evaluate(() => {
                window.__timerEvents = [];
                window.addEventListener('wire:timers-changed', (e) => {
                    window.__timerEvents.push(e.detail ?? {});
                });
            });
        });

        // ---------------------------------------------------------------- 2
        await step('dm-header', async () => {
            const btn = dmTimerBtn(alicePage, ids.bob);
            await btn.waitFor({ timeout: 10000 });
            assert.match(
                await btn.getAttribute('aria-label'),
                /off/i,
                'the control starts in the OFF state'
            );
            assert.equal(await btn.getAttribute('aria-haspopup'), 'menu');

            await openMenu(alicePage, btn);
            const labels = await menuItemLabels(alicePage);
            assert.deepEqual(
                labels,
                ['Off', '1 hour', '24 hours', '7 days', 'Custom…'],
                'the menu offers exactly the standard options'
            );
            await shot(alicePage, 'dm-timer-menu-open');

            await pick(alicePage, '1 hour');
            assert.ok(
                await btn.evaluate((el) => el.classList.contains('is-on')),
                'the control lights up after applying'
            );
            assert.match(await btn.getAttribute('aria-label'), /1 hour/i);

            const notice = alicePage.locator('#dm-messages .chat-timer-notice');
            await notice.waitFor({ timeout: 5000 });
            assert.match(await notice.textContent(), /disappear after 1 hour/i);
            assert.equal(await notice.getAttribute('role'), 'status');

            // The optimistic store update alone would pass everything
            // above even if the PUT failed — give the server answer a
            // moment and make sure nothing reverted or toasted.
            await sleep(1500);
            assert.ok(
                await btn.evaluate((el) => el.classList.contains('is-on')),
                'the setting survived the server round-trip (no revert)'
            );
            const errorToasts = await alicePage.$$eval('.toast.error', (els) =>
                els.map((e) => e.textContent.trim())
            );
            assert.deepEqual(errorToasts, [], 'no error toast after applying');
            await shot(alicePage, 'dm-timer-notice');
        });

        // ---------------------------------------------------------------- 3
        await step('dm-peer-sync', async () => {
            // Bob never touched the setting: the socket event from
            // alice's change must light his control while he watches.
            const bBtn = dmTimerBtn(bobPage, ids.alice);
            await bBtn.waitFor({ timeout: 10000 });
            try {
                await bobPage.waitForFunction(
                    (id) => document
                        .querySelector(`#dm-thread-top .timer-control[data-timer-id="${id}"]`)
                        ?.classList.contains('is-on'),
                    ids.alice,
                    { timeout: 10000 }
                );
            } catch (e) {
                // Failure diagnostics: which timers-changed events bob's
                // window saw, what the store says, and what the server
                // actually stored (an empty list means alice's PUT never
                // landed — usually a content-type or validation issue,
                // not a delivery race).
                const dump = await bobPage.evaluate(async (peer) => {
                    const m = await import('/js/chat/timers.js');
                    const token = localStorage.getItem('token::' + location.origin)
                        || localStorage.getItem('token');
                    const serverList = await fetch('/api/settings/disappearing', {
                        headers: { Authorization: `Bearer ${token}` },
                    }).then((r) => r.json()).catch((err) => ({ error: String(err) }));
                    return {
                        events: window.__timerEvents,
                        store: m.getTimer('dm', peer),
                        serverList,
                    };
                }, ids.alice);
                console.log('[pw] bob state dump:', JSON.stringify(dump));
                throw e;
            }
            const bNotice = bobPage.locator('#dm-messages .chat-timer-notice');
            await bNotice.waitFor({ timeout: 5000 });
            assert.match(await bNotice.textContent(), /disappear after 1 hour/i);

            // Alice sends: both sides get the countdown label.
            await sendDm(alicePage, 'timed hello');
            const aRow = alicePage.locator('#dm-messages .chat-msg', { hasText: 'timed hello' }).first();
            await aRow.locator('.chat-expiry').first().waitFor({ timeout: 10000 });
            const aLabel = await aRow.locator('.chat-expiry').first().textContent();
            assert.match(aLabel, /^\d+[smh]$/, `a compact countdown renders, got "${aLabel}"`);

            const bRow = bobPage.locator('#dm-messages .chat-msg', { hasText: 'timed hello' }).first();
            await bRow.waitFor({ timeout: 10000 });
            await bRow.locator('.chat-expiry').first().waitFor({ timeout: 10000 });
            assert.equal(
                await bRow.locator('.chat-expiry').first().textContent(),
                aLabel,
                'both sides show the same countdown'
            );

            // Alice's list row carries the clock glyph. On desktop the
            // list and the thread are side by side, so the row is in
            // the DOM without leaving the thread.
            const glyph = alicePage.locator(
                `#dm-conv-list .dm-conv[data-peer="${ids.bob}"] .conv-timer-badge`
            );
            await glyph.waitFor({ timeout: 10000 });
            assert.match(await glyph.getAttribute('title'), /1 hour/i);
            // Visible text beside the icon: the configured duration
            // (or the remaining time once an expiry is known).
            const rowText = glyph.locator('.conv-timer-text');
            await rowText.waitFor({ timeout: 10000 });
            assert.match(await rowText.textContent(), /^\d+[smhd]$/, 'timer text is visible, not icon-only');
            await shot(alicePage, 'dm-conv-list-glyph');
        });

        // ---------------------------------------------------------------- 4
        await step('dm-turn-off', async () => {
            const btn = dmTimerBtn(alicePage, ids.bob);
            await btn.waitFor({ timeout: 10000 });
            await btn.click();
            await pick(alicePage, 'Off');
            // Bob also goes back to OFF.
            await bobPage.waitForFunction(
                (id) => !document
                    .querySelector(`#dm-thread-top .timer-control[data-timer-id="${id}"]`)
                    ?.classList.contains('is-on'),
                ids.alice,
                { timeout: 10000 }
            );
            // The notice retires on turn-off, and the list glyph goes
            // with it (the list repaints when the timer store changes).
            await alicePage.waitForFunction(
                () => !document.querySelector('#dm-messages .chat-timer-notice'),
                null,
                { timeout: 5000 }
            );
            await alicePage.waitForFunction(
                (peer) => !document.querySelector(
                    `#dm-conv-list .dm-conv[data-peer="${peer}"] .conv-timer-badge`
                ),
                ids.bob,
                { timeout: 10000 }
            );
        });

        // ---------------------------------------------------------------- 5
        await step('custom-range', async () => {
            const btn = dmTimerBtn(alicePage, ids.bob);
            await openMenu(alicePage, btn);
            // Clicking Custom does NOT close the menu — it replaces the
            // item list with the hours row — so this click has no
            // wait-for-close semantics like pick() has.
            await alicePage
                .locator('.timer-menu .timer-menu-item', { hasText: 'Custom…' })
                .first()
                .click();
            const input = alicePage.locator('.timer-menu-custom-input');
            await input.waitFor({ timeout: 5000 });

            // Out of range: inline error, menu stays open, nothing applied.
            await input.fill('0');
            await alicePage.locator('.timer-menu-custom-ok').click();
            await alicePage.waitForSelector('.timer-menu-error', { timeout: 5000 });
            assert.ok(
                await alicePage.locator('.timer-menu').count(),
                'the menu stays open for a fix'
            );

            // In range: applies.
            await input.fill('12');
            await alicePage.locator('.timer-menu-custom-ok').click();
            await alicePage.waitForFunction(() => !document.querySelector('.timer-menu'), null, { timeout: 5000 });
            assert.match(await btn.getAttribute('aria-label'), /12 hours/i);

            await openMenu(alicePage, btn); // applying closed the menu
            await pick(alicePage, 'Off'); // leave it off for later steps
        });

        // ---------------------------------------------------------------- 6
        await step('group-elevate', async () => {
            const group = await createGroupViaApi(origin, tokens.alice, 'Disappearing plans');
            const gid = group.id;
            await addGroupMembersViaApi(origin, tokens.alice, gid, [ids.bob, ids.carol]);
            // Both pages were loaded before the group existed; re-run
            // their own group-list loader so the rows appear.
            await refreshGroupList(alicePage);
            await refreshGroupList(bobPage);

            // Bob is a plain member: read-only menu.
            await openGroupByName(bobPage, 'Disappearing plans');
            await bobPage.waitForSelector('#group-input', { timeout: 20000 });
            const gBtn = groupTimerBtn(bobPage, gid);
            await gBtn.waitFor({ timeout: 10000 });

            let menu = await openMenu(bobPage, gBtn);
            assert.equal(
                (await menu.locator('.timer-menu-item').count()),
                0,
                'a plain member gets no actionable items'
            );
            assert.match(await menu.textContent(), /Only owners and admins/i);
            await shot(bobPage, 'group-timer-readonly');
            await closeMenu(bobPage, gBtn);

            // Promote bob (alice owns the group), reload bob so the new
            // role lands, reopen the group.
            await promoteGroupAdminViaApi(origin, tokens.alice, gid, ids.bob);
            await reloadAndUnlock(bobPage);
            await openGroupByName(bobPage, 'Disappearing plans');

            menu = await openMenu(bobPage, gBtn);
            const labels = await menuItemLabels(bobPage);
            assert.deepEqual(
                labels,
                ['Off', '1 hour', '24 hours', '7 days', 'Custom…'],
                'an admin gets the full menu'
            );

            // Alice opens the group too — her control has to exist in
            // the DOM before it can reflect bob's change.
            await openGroupByName(alicePage, 'Disappearing plans');
            const aBtn = alicePage
                .locator(`#group-active-panel .timer-control[data-timer-kind="group"][data-timer-id="${gid}"]`)
                .first();
            await aBtn.waitFor({ timeout: 10000 });

            // Apply as bob: alice (the owner, viewing the group) gets
            // the event and her control lights up.
            await pick(bobPage, '24 hours');
            assert.ok(
                await gBtn.evaluate((el) => el.classList.contains('is-on')),
                'bob applied 24 hours'
            );
            await alicePage.waitForFunction(
                (id) => document
                    .querySelector(`.timer-control[data-timer-kind="group"][data-timer-id="${id}"]`)
                    ?.classList.contains('is-on'),
                gid,
                { timeout: 10000 }
            );

            // Cleanup: turn it off so nothing leaks into later runs.
            await openMenu(bobPage, gBtn); // applying closed the menu
            await pick(bobPage, 'Off');
            await alicePage.waitForFunction(
                (id) => !document
                    .querySelector(`.timer-control[data-timer-kind="group"][data-timer-id="${id}"]`)
                    ?.classList.contains('is-on'),
                gid,
                { timeout: 10000 }
            );
        });

        // ---------------------------------------------------------------- 7
        await step('phone', async () => {
            const phone = await alicePage.context().newPage();
            await phone.setViewportSize({ width: 390, height: 844 });
            await phone.goto(origin);
            await reloadAndUnlock(phone);
            await openMessagesTab(phone);
            await startDmFromPicker(phone, 'bob');
            await phone.waitForSelector('#dm-input', { timeout: 20000 });

            // At phone width the header actions live behind the
            // hamburger overflow menu; open it first.
            await phone.click('#dm-header-overflow-btn');
            await phone.waitForSelector('.dm-header-menu.open', { timeout: 5000 });
            const btn = phone.locator('#dm-thread-top .timer-control[data-timer-kind="dm"]').first();
            await btn.waitFor({ state: 'visible', timeout: 10000 });
            await btn.click();
            await phone.waitForSelector('.timer-menu', { timeout: 5000 });
            await shot(phone, 'phone-timer-menu');

            const scroll = await phone.evaluate(() => ({
                w: window.innerWidth,
                sw: document.documentElement.scrollWidth,
            }));
            assert.ok(scroll.sw <= scroll.w, 'no sideways scroll with the menu open');
            // Close only the phone page — its context is shared with
            // alice's and bob's pages (context.close() would take them
            // down and the CSP sweep below would crash).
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
        console.log('\ndisappearing-messages: all steps passed');
    }
}

await main();