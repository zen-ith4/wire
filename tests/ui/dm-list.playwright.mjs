// tests/ui/dm-list.playwright.mjs
//
// The Messages conversation list (DM list).
//
//   list-empty    — a user with no conversations sees the empty state
//   list-rows     — a real conversation row shows name, preview, time, unread
//   list-aria     — the list follows the group-list ARIA pattern (FINDING)
//   list-keyboard — rows are keyboard-reachable (FINDING, same root cause)
//   search        — filter by username and by message preview, no-match state
//   responsive    — no horizontal scroll at 320 / 390 / 768 / 1280
//   hostile       — hostile markup in a preview and in search stays inert
//   unread        — unread badge appears, then clears when the thread opens
//   error         — a forced 500 shows "Failed to load", then recovers
//   phone         — 390 px touch: list, open thread, no sideways scroll
//   csp           — zero CSP violations, no CSP console errors
//
//   CHROMIUM_DIR=/usr/lib/node_modules/playwright PW_USE_BUNDLED=1 \
//     node --env-file=tests/test.env tests/ui/dm-list.playwright.mjs
//
// FINDING (DM-A11Y): the DM conversation list does not follow the group-list
// ARIA pattern. public/js/chat/group.js paintGroupList() sets
// role="listbox" + aria-label on #group-list while option rows exist, and
// puts role="option" tabindex="0" aria-selected on each row, with Enter/Space
// keydown handlers. #dm-conv-list and its .dm-conv rows carry no role, no
// tabindex and no aria-selected, and the list has no keydown handler — so the
// list is not a listbox to assistive tech and its rows are not keyboard
// reachable. list-aria and list-keyboard assert the correct behaviour and fail
// until it is fixed. (The DM *picker* list, #dm-picker-list, does follow the
// pattern, so the fix is local to the conversation list.)

import assert from 'node:assert/strict';
import {
    startRealApp,
    launch,
    signIn,
    registerUser,
    resetRegisterRateLimit,
    openMessagesTab,
    startDmFromPicker,
    sendDm,
    noHScroll,
    shot,
    step,
    failures,
    log,
    assertNoCsp,
    cspProblems,
    sleep,
    SHOTS,
} from './_helpers.mjs';

let server = null;
let io = null;
let browser = null;
let origin = '';

async function main() {
    browser = await launch();
    ({ origin, server, io } = await startRealApp());
    resetRegisterRateLimit();
    await registerUser(origin, 'alice');
    await registerUser(origin, 'bob');
    await registerUser(origin, 'carol'); // used only by the error-state step
    resetRegisterRateLimit();

    const alice = await signIn(origin, 'alice');
    const bob = await signIn(origin, 'bob');
    const page = bob.page;
    const tracked = [alice.page, bob.page];

    // Bob opens Messages with an empty list, before any message exists.
    await openMessagesTab(page);
    await page.waitForFunction(() => {
        const l = document.getElementById('dm-conv-list');
        return l && !l.querySelector('.loading-state');
    }, null, { timeout: 20000 });

    await step('list-empty', async () => {
        const list = page.locator('#dm-conv-list');
        assert.equal(await list.locator('.dm-conv:not([data-saved])').count(), 0, 'no peer conversation rows for a new user');
        assert.equal(await list.locator('.dm-conv[data-saved]').count(), 1, 'the Saved messages row is pinned');
        // The pinned Saved row is a selectable option, so the list is a
        // listbox even with no peer conversations.
        assert.equal(await list.getAttribute('role'), 'listbox', 'list with the Saved row is a listbox');
        await shot(page, 'dm-list-empty');
    });

    // Seed: Alice DMs Bob over the real E2EE composer.
    await openMessagesTab(alice.page);
    await startDmFromPicker(alice.page, 'bob');
    await sendDm(alice.page, 'hello bob');

    await step('list-rows', async () => {
        const row = page.locator('#dm-conv-list .dm-conv[data-peer="1"]');
        await row.waitFor({ timeout: 25000 });
        assert.match(await row.locator('.dm-conv-name').textContent(), /alice/i, 'row shows the peer name');
        // The preview decrypts asynchronously; wait for the text, not the row.
        await page.waitForFunction(
            () => document.querySelector('#dm-conv-list .dm-conv[data-peer="1"] .dm-conv-preview')?.textContent.includes('hello bob'),
            null, { timeout: 30000 }
        );
        assert.match(await row.locator('.dm-conv-preview').textContent(), /hello bob/, 'row shows the decrypted preview');
        assert.ok((await row.locator('.conv-time').textContent()).trim(), 'row shows a timestamp');
        assert.match(await row.locator('.dm-unread-badge').textContent(), /^\d+$/, 'row shows an unread badge');
        await shot(page, 'dm-list-row');
    });

    await step('list-aria', async () => {
        // The group list (public/js/chat/group.js paintGroupList) sets
        // role="listbox" + aria-label on the container while option rows
        // exist, and role="option" tabindex="0" aria-selected on each row.
        // The DM conversation list must match that pattern.
        const list = page.locator('#dm-conv-list');
        await list.locator('.dm-conv[data-peer="1"]').waitFor({ timeout: 10000 });
        const row = list.locator('.dm-conv[data-peer="1"]');
        const deficiencies = [];
        const role = await list.getAttribute('role');
        if (role !== 'listbox') deficiencies.push(`container role="${role}" (expected "listbox")`);
        if (!(await list.getAttribute('aria-label'))) deficiencies.push('container has no aria-label');
        const rowRole = await row.getAttribute('role');
        if (rowRole !== 'option') deficiencies.push(`row role="${rowRole}" (expected "option")`);
        if (await row.getAttribute('tabindex') !== '0') deficiencies.push(`row tabindex="${await row.getAttribute('tabindex')}" (expected "0")`);
        if ((await row.getAttribute('aria-selected')) === null) deficiencies.push('row has no aria-selected');
        await shot(page, 'dm-list-aria');
        assert.equal(deficiencies.length, 0,
            'DM conversation list does not follow the group-list ARIA pattern: ' + deficiencies.join('; '));
    });

    await step('list-keyboard', async () => {
        // Rows should be reachable with Tab and openable with Enter, like the
        // group list (group rows are tabindex="0" with Enter/Space handlers).
        const row = page.locator('#dm-conv-list .dm-conv[data-peer="1"]');
        await row.waitFor({ timeout: 10000 });
        await row.focus();
        const focused = await page.evaluate(() =>
            !!document.activeElement && document.activeElement.classList.contains('dm-conv'));
        await shot(page, 'dm-list-keyboard');
        assert.equal(focused, true, 'a conversation row receives keyboard focus');
    });

    await step('search', async () => {
        const search = page.locator('#dm-conv-search');
        await search.fill('ali');
        await page.waitForFunction(() => document.querySelectorAll('#dm-conv-list .dm-conv').length === 1, null, { timeout: 5000 });
        assert.match(await page.locator('#dm-conv-list .dm-conv-name').first().textContent(), /alice/i);

        // Filtering also matches the decrypted message preview.
        await search.fill('hello');
        await page.waitForFunction(() => document.querySelectorAll('#dm-conv-list .dm-conv').length === 1, null, { timeout: 5000 });

        await search.fill('zzzzz-no-match');
        await page.waitForFunction(() => /No conversations found/.test(document.getElementById('dm-conv-list').textContent), null, { timeout: 5000 });
        assert.equal(await page.locator('#dm-conv-list .dm-conv').count(), 0, 'no match hides all rows');

        await search.fill('');
        // Both rows return: the peer conversation and the pinned Saved row.
        await page.waitForFunction(() => document.querySelectorAll('#dm-conv-list .dm-conv').length === 2, null, { timeout: 5000 });
    });

    await step('responsive', async () => {
        for (const width of [320, 390, 768, 1280]) {
            await page.setViewportSize({ width, height: 900 });
            await sleep(150);
            const scroll = await noHScroll(page);
            assert.ok(scroll.sw <= scroll.w + 1, `${width}px has no sideways scroll: ${JSON.stringify(scroll)}`);
        }
        await page.setViewportSize({ width: 1280, height: 900 });
    });

    await step('hostile', async () => {
        const payload = '<img src=x onerror="window.__pwned=1">';
        // Alice is already in Bob's thread from the seed step.
        await sendDm(alice.page, payload);

        await page.waitForFunction(() => {
            const prev = document.querySelector('#dm-conv-list .dm-conv[data-peer="1"] .dm-conv-preview');
            return prev && prev.textContent.includes('onerror');
        }, null, { timeout: 25000 });

        const state = await page.evaluate(() => ({
            pwned: window.__pwned,
            injected: document.querySelectorAll('#dm-conv-list img, #dm-conv-list [onerror]').length,
            preview: document.querySelector('#dm-conv-list .dm-conv[data-peer="1"] .dm-conv-preview')?.textContent || '',
        }));
        assert.equal(state.pwned, undefined, 'hostile markup did not execute');
        assert.equal(state.injected, 0, 'no injected element in the list');

        // Hostile text typed into the search box must stay inert too.
        await page.fill('#dm-conv-search', '<img src=x onerror="window.__pwned2=1">');
        await page.waitForFunction(() => /No conversations found/.test(document.getElementById('dm-conv-list').textContent), null, { timeout: 5000 });
        assert.equal(await page.evaluate(() => window.__pwned2), undefined, 'hostile search stays inert');
        await page.fill('#dm-conv-search', '');
    });

    await step('unread', async () => {
        const badge = page.locator('#dm-conv-list .dm-unread-badge').first();
        await badge.waitFor({ timeout: 15000 });
        assert.ok((await badge.textContent()).trim().length > 0, 'unread badge present before opening');

        await page.locator('#dm-conv-list .dm-conv[data-peer="1"]').click();
        await page.waitForSelector('#dm-input', { timeout: 15000 });
        await page.waitForFunction(() => document.querySelector('.dm-layout')?.classList.contains('showing-thread'), null, { timeout: 10000 });
        await page.waitForFunction(() => !document.querySelector('#dm-conv-list .dm-unread-badge'), null, { timeout: 10000 });
        await shot(page, 'dm-thread-open');
    });

    await step('error', async () => {
        // The "Failed to load" state only renders on the FIRST list-load
        // failure, so it needs a fresh page load with the endpoint failing.
        // A fresh context gives a clean module state; a reload of a loaded
        // page does not reset the in-module "already loaded" flag.
        const { page: errPage } = await signIn(origin, 'carol', { viewport: { width: 1280, height: 900 } });
        tracked.push(errPage);
        await errPage.route('**/api/dm/conversations**', (r) => r.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'conversations unavailable' }),
        }));
        await errPage.evaluate(() => { window.location.hash = '#messages'; });
        await errPage.waitForFunction(() => {
            const t = document.querySelector('#dm-conv-list .empty-state .title');
            return t && t.textContent.trim() === 'Failed to load';
        }, null, { timeout: 20000 });
        assert.match(await errPage.textContent('#dm-conv-list .empty-state .sub'), /conversations unavailable/,
            'error state shows the server message');
        await shot(errPage, 'dm-list-error');

        // Recovery: drop the intercept, leave Messages and come back.
        await errPage.unroute('**/api/dm/conversations**');
        await errPage.evaluate(() => { window.location.hash = '#files'; });
        await errPage.waitForTimeout(400);
        await errPage.evaluate(() => { window.location.hash = '#messages'; });
        // Recovery: the list paints again (the pinned Saved row returns).
        await errPage.waitForSelector('#dm-conv-list .dm-conv[data-saved]', { timeout: 20000 });
    });

    await step('phone', async () => {
        const { page: phone } = await signIn(origin, 'bob', {
            viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
        });
        tracked.push(phone);
        await openMessagesTab(phone);
        const row = phone.locator('#dm-conv-list .dm-conv[data-peer="1"]');
        await row.waitFor({ timeout: 20000 });
        let scroll = await noHScroll(phone);
        assert.ok(scroll.sw <= scroll.w + 1, `list has no sideways scroll: ${JSON.stringify(scroll)}`);
        await shot(phone, 'dm-list-phone');
        await row.tap();
        await phone.waitForSelector('#dm-input', { timeout: 15000 });
        await phone.waitForFunction(() => document.querySelector('.dm-layout')?.classList.contains('showing-thread'), null, { timeout: 10000 });
        scroll = await noHScroll(phone);
        assert.ok(scroll.sw <= scroll.w + 1, `open thread has no sideways scroll: ${JSON.stringify(scroll)}`);
    });

    await step('csp', async () => {
        for (const p of tracked) {
            if (p.isClosed()) continue;
            await assertNoCsp(p, 'dm-list page');
        }
        assert.equal(cspProblems.length, 0, `console CSP problems: ${cspProblems.slice(0, 5).join(' | ')}`);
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
log('ALL PASSED. Screenshots in', SHOTS);
process.exit(0);