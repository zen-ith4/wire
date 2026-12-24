// tests/ui/create-dialog.playwright.mjs
//
// "New group" dialog. Steps: validation (empty/whitespace + 100-char limit and
// counter), picker (chips, multi-select, search/No matches, Space/Enter),
// keyboard Tab order + Escape, Cancel/Escape/backdrop close, Enter submits,
// 0-member create, double-click creates one, create API 500 keeps the dialog and
// retries, member-add 500 partial-failure toast, phone bottom sheet, CSP.
//
//   node --env-file=tests/test.env tests/ui/create-dialog.playwright.mjs   [STEPS=...]

import assert from 'node:assert/strict';
import {
    startRealApp, launch, registerUser, signIn, openGroupsTab,
    openCreateGroupDialog, closeDialog, ensureGroupsList, tokenFromPage,
    listGroupsViaApi, shot, sleep, step, failures, log, assertNoCsp,
    assertNoEmptyStyleAttrsInGroupUI, cspProblems, SHOTS,
} from './_helpers.mjs';

let server = null;
let io = null;
let browser = null;

const dialogCount = (page) => page.locator('dialog[open]').count();
const nameValue = (page) => page.inputValue('#new-group-name');

/** Geometry of the open dialog's panel, for the bottom-sheet assertions. */
function sheetGeo(page) {
    return page.evaluate(() => {
        const p = document.querySelector('dialog[open] .files-dialog-panel');
        if (!p) return null;
        const r = p.getBoundingClientRect();
        return {
            vw: innerWidth, vh: innerHeight,
            left: r.left, right: r.right, bottom: r.bottom, height: r.height,
            radius: getComputedStyle(p).borderTopLeftRadius,
            buttons: [...p.querySelectorAll('.grp-dialog-actions .btn')].map((b) => {
                const br = b.getBoundingClientRect();
                return { l: br.left, r: br.right, w: br.width };
            }),
            docSw: document.documentElement.scrollWidth,
            panelSw: p.scrollWidth, panelCw: p.clientWidth,
        };
    });
}

async function main() {
    browser = await launch();
    const app = await startRealApp();
    server = app.server;
    io = app.io;
    const origin = app.origin;

    for (const u of ['alice', 'bob', 'carol', 'dave']) await registerUser(origin, u);
    // People must sign in once first: their identity keys are needed to be added.
    const bob = await signIn(origin, 'bob');
    await signIn(origin, 'carol');
    await signIn(origin, 'dave');
    const A = (await signIn(origin, 'alice')).page;
    const B = bob.page;
    await A.setViewportSize({ width: 1280, height: 800 });
    await openGroupsTab(A);

    await step('validation', async () => {
        await openCreateGroupDialog(A);
        assert.equal(await A.textContent('#new-group-name-count'), '0/100', 'counter starts at 0/100');
        assert.equal(await A.getAttribute('#new-group-name', 'maxlength'), '100', 'input allows 100 chars');
        await A.click('#new-group-create');
        assert.equal(await A.isVisible('#new-group-name-error'), true, 'empty name shows the validation error');
        assert.equal(await A.locator('#new-group-name.has-error').count(), 1, 'empty name marks the input');
        assert.equal(await dialogCount(A), 1, 'a rejected name keeps the dialog open');
        await A.fill('#new-group-name', '   ');
        await A.click('#new-group-create');
        assert.equal(await A.isVisible('#new-group-name-error'), true, 'whitespace-only name is rejected');
        await A.fill('#new-group-name', '');
        await A.locator('#new-group-name').focus();
        await A.keyboard.type('x'.repeat(105));
        assert.equal((await nameValue(A)).length, 100, 'typing is capped at 100 characters');
        assert.equal(await A.textContent('#new-group-name-count'), '100/100', 'counter shows 100/100');
        assert.equal(await A.isVisible('#new-group-name-error'), false, 'typing a real name clears the error');
        await shot(A, 'create-dialog-validation');
        await closeDialog(A);
    });

    await step('picker', async () => {
        await openCreateGroupDialog(A);
        assert.equal(await A.locator('#new-group-list .grp-picker-row').count(), 3, 'bob, carol and dave are offered');
        assert.equal(await A.locator('#new-group-chips .grp-chip').count(), 0, 'no chips before picking');
        assert.equal(await A.isVisible('#new-group-chips'), false, 'chip row is hidden when empty');
        await A.fill('#new-group-search', 'bo');
        await A.waitForFunction(() => document.querySelectorAll('#new-group-list .grp-picker-row').length === 1, null, { timeout: 10000 });
        await A.fill('#new-group-search', 'zzz');
        await A.waitForSelector('#new-group-list .empty-state', { timeout: 10000 });
        assert.equal(await A.textContent('#new-group-list .empty-state .title'), 'No matches', 'search shows No matches');
        await A.fill('#new-group-search', '');
        await A.waitForFunction(() => document.querySelectorAll('#new-group-list .grp-picker-row').length === 3, null, { timeout: 10000 });

        await A.locator('#new-group-list .grp-picker-row', { hasText: 'bob' }).click();
        assert.equal(await A.locator('#new-group-chips .grp-chip').count(), 1, 'clicking a row adds one chip');
        assert.match(await A.textContent('#new-group-count'), /1 selected/, 'count says 1 selected');
        assert.equal(await A.locator('#new-group-list .grp-picker-row', { hasText: 'bob' }).getAttribute('aria-selected'), 'true', 'selected row is aria-selected');
        await A.click('#new-group-chips .grp-chip');
        assert.equal(await A.locator('#new-group-chips .grp-chip').count(), 0, 'clicking the chip removes it');
        assert.equal(await A.isVisible('#new-group-chips'), false, 'chip row hides again');

        await A.locator('#new-group-list .grp-picker-row', { hasText: 'bob' }).click();
        await A.locator('#new-group-list .grp-picker-row', { hasText: 'carol' }).click();
        assert.equal(await A.locator('#new-group-chips .grp-chip').count(), 2, 'two people can be selected');
        await A.locator('#new-group-list .grp-picker-row', { hasText: 'dave' }).focus();
        await A.keyboard.press(' ');
        assert.equal(await A.locator('#new-group-chips .grp-chip').count(), 3, 'Space on a focused row selects it');
        await A.locator('#new-group-list .grp-picker-row', { hasText: 'dave' }).focus();
        await A.keyboard.press('Enter');
        assert.equal(await A.locator('#new-group-chips .grp-chip').count(), 2, 'Enter on the same row deselects it');
        await shot(A, 'create-dialog-filled');
        await closeDialog(A);
    });

    await step('keyboard', async () => {
        await openCreateGroupDialog(A);
        await A.focus('#new-group-name');
        await A.keyboard.press('Tab');
        assert.equal(await A.evaluate(() => document.activeElement?.id), 'new-group-search', 'Tab goes name -> people search');
        await A.keyboard.press('Tab');
        assert.equal(await A.evaluate(() => document.activeElement?.classList.contains('grp-picker-row')), true, 'then into the people rows');
        await A.keyboard.press('Tab'); // carol
        await A.keyboard.press('Tab'); // dave
        await A.keyboard.press('Tab'); // Cancel
        assert.equal(await A.evaluate(() => document.activeElement?.id), 'new-group-cancel', 'Tab reaches Cancel');
        await A.keyboard.press('Tab');
        assert.equal(await A.evaluate(() => document.activeElement?.id), 'new-group-create', 'Tab reaches Create');
        await A.keyboard.press('Escape');
        await A.waitForFunction(() => !document.querySelector('dialog[open]'), null, { timeout: 10000 });
        assert.equal(await dialogCount(A), 0, 'Escape closes the dialog');
    });

    await step('close', async () => {
        for (const how of ['cancel', 'escape', 'backdrop']) {
            await openCreateGroupDialog(A);
            if (how === 'cancel') await A.click('#new-group-cancel');
            else if (how === 'escape') await A.keyboard.press('Escape');
            else await A.mouse.click(5, 5);
            await A.waitForFunction(() => !document.querySelector('dialog[open]'), null, { timeout: 10000 });
            assert.equal(await dialogCount(A), 0, `${how} closes the dialog`);
        }
    });

    await step('enter', async () => {
        await openCreateGroupDialog(A);
        await A.fill('#new-group-name', 'Enter creates group');
        await A.keyboard.press('Enter');
        await A.waitForFunction(() => document.querySelector('.chat-top-name')?.textContent.trim() === 'Enter creates group', null, { timeout: 25000 });
        assert.equal(await dialogCount(A), 0, 'Enter closes the dialog and opens the new group');
        const groups = await listGroupsViaApi(origin, await tokenFromPage(A));
        assert.equal(groups.filter((g) => g.name === 'Enter creates group').length, 1, 'Enter created exactly one group');
    });

    await step('zero', async () => {
        await openCreateGroupDialog(A);
        await A.fill('#new-group-name', 'Solo group');
        assert.equal(await A.locator('#new-group-chips .grp-chip').count(), 0, 'no members are selected');
        await A.click('#new-group-create');
        await A.waitForFunction(() => document.querySelector('.chat-top-name')?.textContent.trim() === 'Solo group', null, { timeout: 25000 });
        await A.waitForFunction(() => /1 member/.test(document.getElementById('group-member-bar')?.textContent || ''), null, { timeout: 15000 });
        assert.match(await A.textContent('#group-member-bar'), /1 member/, 'a 0-member create leaves just the owner');
    });

    await step('double', async () => {
        await openCreateGroupDialog(A);
        await A.fill('#new-group-name', 'Double click once');
        const box = await A.locator('#new-group-create').boundingBox();
        await A.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
        await A.waitForFunction(() => document.querySelector('.chat-top-name')?.textContent.trim() === 'Double click once', null, { timeout: 25000 });
        const groups = await listGroupsViaApi(origin, await tokenFromPage(A));
        assert.equal(groups.filter((g) => g.name === 'Double click once').length, 1, 'a double click on Create creates exactly one group');
    });

    await step('failure-create', async () => {
        const name = 'API failure group';
        await A.route('**/api/groups', (route) => route.request().method() === 'POST'
            ? route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Could not create this group' }) })
            : route.continue());
        await openCreateGroupDialog(A);
        await A.fill('#new-group-name', name);
        await A.click('#new-group-create');
        await A.waitForSelector('dialog[open] .toast.error', { timeout: 10000 });
        assert.match(await A.textContent('dialog[open] .toast.error'), /Could not create this group/, 'the server error is toasted');
        assert.equal(await dialogCount(A), 1, 'a failed create keeps the dialog open');
        assert.equal(await nameValue(A), name, 'the typed name is kept for retry');
        assert.equal(await A.isDisabled('#new-group-create'), false, 'Create is usable again after the failure');
        await shot(A, 'create-dialog-error');
        await A.unroute('**/api/groups');
        await A.click('#new-group-create');
        await A.waitForFunction((n) => document.querySelector('.chat-top-name')?.textContent.trim() === n, name, { timeout: 25000 });
        const groups = await listGroupsViaApi(origin, await tokenFromPage(A));
        assert.equal(groups.filter((g) => g.name === name).length, 1, 'the retry created the group once');
    });

    await step('failure-members', async () => {
        const name = 'Partial members group';
        await A.route('**/api/groups/*/members', (route) => route.request().method() === 'POST'
            ? route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Could not add this member' }) })
            : route.continue());
        // Log every toast insertion, even if the app removes it immediately.
        await A.evaluate(() => {
            window.__toastLog = [];
            new MutationObserver((ms) => { for (const m of ms) for (const n of m.addedNodes) if (n.nodeType === 1 && n.classList?.contains('toast')) window.__toastLog.push(n.textContent); })
                .observe(document.body, { childList: true, subtree: true });
        });
        await openCreateGroupDialog(A);
        await A.fill('#new-group-name', name);
        await A.locator('#new-group-list .grp-picker-row', { hasText: 'bob' }).click();
        await A.click('#new-group-create');
        await A.waitForFunction((n) => document.querySelector('.chat-top-name')?.textContent.trim() === n, name, { timeout: 25000 });
        await A.waitForFunction(() => (window.__toastLog || []).some((t) => /Couldn.t add 1 person/.test(t)), null, { timeout: 10000 });
        await sleep(700);
        const live = await A.$$eval('.toast', (els) => els.map((e) => e.textContent));
        assert.ok(live.some((t) => /Couldn.t add 1 person/.test(t)),
            'partial-failure toast is still visible after the create dialog closes');
        await A.unroute('**/api/groups/*/members');
    });

    await step('phone', async () => {
        await A.setViewportSize({ width: 390, height: 844 });
        await ensureGroupsList(A);
        await openCreateGroupDialog(A);
        const g390 = await sheetGeo(A);
        assert.ok(g390, 'the dialog panel is rendered');
        assert.ok(g390.left <= 1 && g390.right >= g390.vw - 1, `390px: sheet spans the width (${g390.left}..${g390.right} of ${g390.vw})`);
        assert.ok(Math.abs(g390.bottom - g390.vh) <= 1, `390px: docked to the bottom (${g390.bottom} of ${g390.vh})`);
        assert.equal(g390.radius, '18px', '390px: top corners are rounded');
        assert.ok(g390.height <= g390.vh, '390px: the sheet fits vertically');
        assert.ok(g390.docSw <= g390.vw, '390px: no horizontal page scroll');
        assert.ok(g390.panelSw <= g390.panelCw + 1, '390px: the panel does not overflow horizontally');
        assert.equal(g390.buttons.length, 2, '390px: Cancel and Create are both present');
        for (const b of g390.buttons) assert.ok(b.l >= 0 && b.r <= g390.vw && b.w > 60, `390px: action button inside the viewport (${b.l}..${b.r})`);
        await A.setViewportSize({ width: 320, height: 568 });
        await sleep(250); // let the fixed sheet re-lay out before measuring/screenshotting
        const g320 = await sheetGeo(A);
        assert.ok(g320.left <= 1 && g320.right >= g320.vw - 1, `320px: sheet spans the width (${g320.left}..${g320.right} of ${g320.vw})`);
        assert.ok(Math.abs(g320.bottom - g320.vh) <= 1, '320px: docked to the bottom');
        assert.ok(g320.height <= g320.vh, '320px: the sheet fits vertically');
        assert.ok(g320.docSw <= g320.vw, '320px: no horizontal page scroll');
        assert.ok(g320.panelSw <= g320.panelCw + 1, '320px: the panel does not overflow horizontally');
        for (const b of g320.buttons) assert.ok(b.l >= 0 && b.r <= g320.vw && b.w > 60, `320px: action button inside the viewport (${b.l}..${b.r})`);
        await shot(A, 'create-dialog-phone');
        await closeDialog(A);
        await A.setViewportSize({ width: 1280, height: 800 });
    });

    await step('csp', async () => {
        await ensureGroupsList(A);
        await openCreateGroupDialog(A);
        await assertNoCsp(A, 'alice');
        await assertNoCsp(B, 'bob');
        assert.equal(cspProblems.length, 0, `console CSP problems: ${cspProblems.slice(0, 5).join(' | ')}`);
        await assertNoEmptyStyleAttrsInGroupUI(A);
        await closeDialog(A);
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
