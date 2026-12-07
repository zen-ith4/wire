// tests/ui/members-dialog.playwright.mjs
//
// Group settings / members dialog. Steps:
//   owner   — rows, roles, "you" tag, title count; owner has no Remove;
//             remove Cancel keeps the member, confirm removes and updates the bar
//   add     — picker excludes existing members; add one, then several
//             ("Add 3 people"); chips/count and member bar update
//   admin   — a promoted admin sees Add/Remove, but not on the owner
//   member  — a plain member sees no Add section and no Remove buttons
//   leave   — Cancel keeps the group; confirming redirects to the list and the
//             group is gone from the member (and the API list)
//   failures— remove and add API 500s show visible error toasts and change nothing
//   scroll  — a 54-member group: the list scrolls inside the dialog, "everyone is
//             already here", dialog fits 320x568 with no page overflow
//   csp     — zero CSP violations, no empty style="" in the group UI/dialog
//
//   node --env-file=tests/test.env tests/ui/members-dialog.playwright.mjs   [STEPS=...]
//
// The 50 bulk users are seeded via REST for the scroll/roster case — they never
// sign in and no message is ever sent to them. All membership actions the test
// asserts are performed through the real dialog.

import assert from 'node:assert/strict';
import {
    startRealApp, launch, registerUser, signIn, openGroupByName,
    tokenFromPage, createGroupViaApi, listUsersViaApi, addGroupMembersViaApi,
    promoteGroupAdminViaApi, listGroupsViaApi, shot, step, failures, log,
    assertNoCsp, assertNoEmptyStyleAttrsInGroupUI, cspProblems, SHOTS,
    resetRegisterRateLimit,
} from './_helpers.mjs';

let server = null, io = null, browser = null;
const BULK = Array.from({ length: 50 }, (_, i) => `bulk${String(i + 1).padStart(2, '0')}`);

const memberRow = (page, name) => page.locator('.grp-member-row', { hasText: name }).first();

/** Visible roster snapshot: plain name, role, "you" tag, removable? */
function roster(page) {
    return page.$$eval('.grp-member-row', (rows) => rows.map((r) => ({
        name: r.querySelector('.grp-member-name')?.childNodes[0]?.textContent.trim() || '',
        you: !!r.querySelector('.grp-you'),
        role: r.querySelector('.grp-member-role')?.textContent.trim() || '',
        canRemove: !!r.querySelector('[data-remove-user]'),
    })));
}

async function openSettings(page) {
    if (await page.locator('dialog[open] #group-settings-close').count()) return;
    await page.click('.chat-top-bar [data-action="group-settings"]');
    await page.waitForSelector('dialog[open] #group-settings-close');
    await page.waitForSelector('dialog[open] .grp-member-row');
}

async function settingsFor(page, groupName) {
    if (await page.locator('dialog[open] #group-settings-close').count()) return;
    await openGroupByName(page, groupName);
    await openSettings(page);
}

async function closeSettings(page) {
    if (await page.locator('dialog[open] #group-settings-close').count()) {
        await page.click('dialog[open] #group-settings-close');
    }
    await page.waitForFunction(() => !document.querySelector('dialog[open]'), null, { timeout: 10000 });
}

function panelGeo(page) {
    return page.evaluate(() => {
        const p = document.querySelector('dialog[open] .files-dialog-panel');
        if (!p) return null;
        const r = p.getBoundingClientRect();
        return {
            vw: innerWidth, vh: innerHeight, top: r.top, bottom: r.bottom, height: r.height,
            docSw: document.documentElement.scrollWidth,
            panelSw: p.scrollWidth, panelCw: p.clientWidth,
        };
    });
}

async function main() {
    browser = await launch();
    const app = await startRealApp();
    server = app.server; io = app.io;
    const origin = app.origin;

    for (const u of ['alice', 'bob', 'carol', 'dave', ...BULK]) {
        resetRegisterRateLimit();
        await registerUser(origin, u);
    }
    const bob = await signIn(origin, 'bob');
    const carol = await signIn(origin, 'carol');
    await signIn(origin, 'dave');
    const A = (await signIn(origin, 'alice')).page;
    const B = bob.page, C = carol.page;
    await A.setViewportSize({ width: 1280, height: 800 });

    const token = await tokenFromPage(A);
    const users = await listUsersViaApi(origin, token);
    const idOf = (name) => users.find((u) => u.username === name).id;
    const core = await createGroupViaApi(origin, token, 'Core group');
    await addGroupMembersViaApi(origin, token, core.id, ['bob', 'carol', 'dave'].map(idOf));
    const allHands = await createGroupViaApi(origin, token, 'All hands');
    await addGroupMembersViaApi(origin, token, allHands.id, users.map((u) => u.id)); // everyone but Alice
    await promoteGroupAdminViaApi(origin, token, core.id, idOf('bob'));

    await step('owner', async () => {
        await openGroupByName(A, 'Core group');
        await openSettings(A);
        const rows = await roster(A);
        assert.equal(rows.length, 4, 'four members are listed');
        assert.equal(await A.textContent('.grp-dialog-sub'), '4', 'title shows the member count');
        const by = Object.fromEntries(rows.map((r) => [r.name, r]));
        assert.equal(by.alice.role, 'owner', 'Alice is the owner');
        assert.equal(by.alice.you, true, 'Alice carries the you tag');
        assert.equal(by.alice.canRemove, false, 'the owner cannot be removed');
        assert.equal(by.bob.role, 'admin', 'Bob was promoted to admin');
        assert.equal(by.bob.canRemove, true, 'the admin has a Remove button (not on the owner)');
        assert.equal(by.bob.you, false, 'Bob has no you tag for Alice');
        for (const n of ['carol', 'dave']) {
            assert.equal(by[n].role, 'member', `${n} is a member`);
            assert.equal(by[n].canRemove, true, `${n} has a Remove button`);
            assert.equal(by[n].you, false, `${n} has no you tag`);
        }
        // Cancel keeps the member.
        await memberRow(A, 'dave').locator('[data-remove-user]').click();
        await A.waitForSelector('#confirm-modal.active');
        assert.equal(await A.textContent('#confirm-modal-title'), 'Remove member', 'confirm title');
        assert.match(await A.textContent('#confirm-modal-message'), /Remove this member/, 'confirm explains the removal');
        await A.click('#confirm-modal-cancel');
        await A.waitForFunction(() => !document.querySelector('#confirm-modal.active'));
        assert.equal((await roster(A)).some((r) => r.name === 'dave'), true, 'Cancel keeps dave');
        // Confirm removes him.
        await memberRow(A, 'dave').locator('[data-remove-user]').click();
        await A.waitForSelector('#confirm-modal.active');
        await A.click('#confirm-modal-ok');
        await A.waitForFunction(() => ![...document.querySelectorAll('.grp-member-name')].some((e) => e.childNodes[0]?.textContent.trim() === 'dave'), null, { timeout: 20000 });
        assert.equal((await roster(A)).length, 3, 'confirm removes dave');
        assert.match(await A.textContent('#group-member-bar'), /3 members/, 'the member bar updates');
        await shot(A, 'members-owner');
    });

    await step('add', async () => {
        await settingsFor(A, 'Core group');
        // Existing members are not offered.
        await A.fill('#add-member-search', 'carol');
        await A.waitForSelector('#add-member-list .empty-state', { timeout: 10000 });
        assert.equal(await A.textContent('#add-member-list .empty-state .title'), 'No matches', 'existing members are excluded from the picker');
        // Add one.
        await A.fill('#add-member-search', 'dave');
        await A.waitForSelector('#add-member-list .grp-picker-row', { timeout: 10000 });
        await A.locator('#add-member-list .grp-picker-row', { hasText: 'dave' }).click();
        assert.equal(await A.isDisabled('#add-member-btn'), false, 'Add enables after a pick');
        assert.equal(await A.textContent('#add-member-btn'), 'Add', 'button says Add for one');
        await A.click('#add-member-btn');
        await A.waitForFunction(() => [...document.querySelectorAll('.grp-member-name')].some((e) => e.childNodes[0]?.textContent.trim() === 'dave'), null, { timeout: 25000 });
        // Add three -> "Add 3 people".
        for (const n of ['bulk01', 'bulk02', 'bulk03']) {
            await A.fill('#add-member-search', n);
            await A.waitForFunction((nm) => [...document.querySelectorAll('#add-member-list .grp-picker-row')].some((r) => r.textContent.includes(nm)), n, { timeout: 10000 });
            await A.locator('#add-member-list .grp-picker-row', { hasText: n }).click();
        }
        assert.equal(await A.textContent('#add-member-btn'), 'Add 3 people', 'button says Add 3 people');
        assert.match(await A.textContent('#add-member-count'), /3 selected/, 'count says 3 selected');
        await A.click('#add-member-btn');
        await A.waitForFunction(() => document.querySelectorAll('.grp-member-row').length === 7, null, { timeout: 25000 });
        assert.match(await A.textContent('#group-member-bar'), /7 members/, 'member bar shows 7 after adding 3');
        await shot(A, 'members-add-many');
    });

    await step('admin', async () => {
        await openGroupByName(B, 'Core group');
        await openSettings(B);
        const rows = await roster(B);
        const by = Object.fromEntries(rows.map((r) => [r.name, r]));
        assert.equal(by.bob.role, 'admin', 'Bob is an admin');
        assert.equal(by.bob.you, true, 'Bob carries the you tag');
        assert.equal(by.alice.role, 'owner', 'Alice is still owner');
        assert.equal(by.alice.canRemove, false, 'the admin cannot remove the owner');
        assert.equal(by.carol.canRemove, true, 'the admin can remove a member');
        assert.equal(await B.locator('#add-member-list').count(), 1, 'the admin sees the Add people section');
        assert.equal(await B.isDisabled('#add-member-btn'), true, 'Add is disabled until someone is picked');
        await shot(B, 'members-admin');
        await closeSettings(B);
    });

    await step('member', async () => {
        await openGroupByName(C, 'Core group');
        await openSettings(C);
        const rows = await roster(C);
        const me = rows.find((r) => r.name === 'carol');
        assert.equal(me.role, 'member', 'Carol is a plain member');
        assert.equal(me.you, true, 'Carol carries the you tag');
        assert.equal(await C.locator('#add-member-list').count(), 0, 'plain members see no Add people section');
        assert.equal(await C.locator('[data-remove-user]').count(), 0, 'plain members see no Remove buttons');
        assert.equal(await C.isVisible('#leave-group-btn'), true, 'plain members can leave');
        await closeSettings(C);
    });

    await step('leave', async () => {
        await settingsFor(C, 'Core group');
        await C.click('#leave-group-btn');
        await C.waitForSelector('#confirm-modal.active');
        assert.equal(await C.textContent('#confirm-modal-title'), 'Leave group', 'leave confirm title');
        assert.equal(await C.textContent('#confirm-modal-ok'), 'Leave', 'leave confirm button says Leave');
        await C.click('#confirm-modal-cancel');
        await C.waitForFunction(() => !document.querySelector('#confirm-modal.active'));
        assert.equal(await C.locator('#group-settings-close').count(), 1, 'Cancel keeps the settings dialog');
        await C.click('#leave-group-btn');
        await C.waitForSelector('#confirm-modal.active');
        await C.click('#confirm-modal-ok');
        await C.waitForFunction(() => !document.querySelector('dialog[open]'), null, { timeout: 15000 });
        await C.waitForSelector('#group-list');
        await C.waitForFunction(() => ![...document.querySelectorAll('#group-list .group-row')].some((r) => r.textContent.includes('Core group')), null, { timeout: 15000 });
        const groups = await listGroupsViaApi(origin, await tokenFromPage(C));
        assert.equal(groups.some((g) => g.name === 'Core group'), false, 'Carol is gone from Core group');
        assert.equal(groups.some((g) => g.name === 'All hands'), true, 'Carol is still in the other group');
    });

    await step('failures', async () => {
        await settingsFor(A, 'Core group');
        await A.route('**/api/groups/*/members/*', (route) => route.request().method() === 'DELETE'
            ? route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Could not remove this member' }) })
            : route.continue());
        await memberRow(A, 'bulk01').locator('[data-remove-user]').click();
        await A.waitForSelector('#confirm-modal.active');
        await A.click('#confirm-modal-ok');
        await A.waitForSelector('dialog[open] .toast.error', { timeout: 10000 });
        assert.match(await A.textContent('dialog[open] .toast.error'), /Could not remove this member/, 'remove failure is toasted');
        assert.equal((await roster(A)).some((r) => r.name === 'bulk01'), true, 'a failed remove keeps the member');
        await A.unroute('**/api/groups/*/members/*');

        await A.route('**/api/groups/*/members', (route) => route.request().method() === 'POST'
            ? route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Could not add this member' }) })
            : route.continue());
        await A.fill('#add-member-search', 'bulk04');
        await A.waitForSelector('#add-member-list .grp-picker-row', { timeout: 10000 });
        await A.locator('#add-member-list .grp-picker-row', { hasText: 'bulk04' }).click();
        await A.click('#add-member-btn');
        await A.waitForFunction(() => [...document.querySelectorAll('dialog[open] .toast.error')]
            .some((e) => /Could not add this member/.test(e.textContent)), null, { timeout: 10000 });
        assert.equal((await roster(A)).some((r) => r.name === 'bulk04'), false, 'a failed add does not list the user');
        await A.unroute('**/api/groups/*/members');
        await closeSettings(A);
    });

    await step('scroll', async () => {
        await A.setViewportSize({ width: 320, height: 568 });
        await openGroupByName(A, 'All hands');
        await openSettings(A);
        const rows = await roster(A);
        assert.equal(rows.length, 54, 'all 54 members are listed');
        assert.equal(rows.filter((r) => r.you).length, 1, 'only Alice has the you tag');
        assert.equal(await A.textContent('#add-member-list .empty-state .title'), 'Everyone is already here', 'nobody addable state');
        assert.equal(await A.isVisible('#add-member-btn'), false, 'Add is hidden when nobody is addable');
        const list = await A.$eval('.grp-member-list', (el) => ({
            sh: el.scrollHeight, ch: el.clientHeight, oy: getComputedStyle(el).overflowY,
        }));
        assert.ok(list.sh > list.ch + 10, `the member list scrolls (${list.sh} > ${list.ch})`);
        assert.equal(list.oy, 'auto', 'member list uses overflow-y:auto');
        const reach = await A.evaluate(() => {
            const l = document.querySelector('.grp-member-list');
            l.scrollTop = l.scrollHeight;
            const last = [...l.querySelectorAll('.grp-member-row')].pop();
            const lr = l.getBoundingClientRect(), rr = last.getBoundingClientRect();
            return { scrolled: l.scrollTop > 0, inView: rr.bottom <= lr.bottom + 1 && rr.top >= lr.top - 1 };
        });
        assert.equal(reach.scrolled, true, 'the member list actually scrolled');
        assert.equal(reach.inView, true, 'the last member is reachable by scrolling');
        const geo = await panelGeo(A);
        assert.ok(geo && geo.top >= -1 && geo.bottom <= geo.vh + 1 && geo.height <= geo.vh, 'the dialog fits inside 320x568');
        assert.ok(geo.docSw <= geo.vw, 'no horizontal page scroll at 320px');
        assert.ok(geo.panelSw <= geo.panelCw + 1, 'the dialog panel does not overflow horizontally');
        await shot(A, 'members-phone-scroll');
        await closeSettings(A);
        await A.setViewportSize({ width: 1280, height: 800 });
    });

    await step('csp', async () => {
        await settingsFor(A, 'Core group');
        await assertNoCsp(A, 'alice');
        await assertNoCsp(B, 'bob');
        await assertNoCsp(C, 'carol');
        assert.equal(cspProblems.length, 0, `console CSP problems: ${cspProblems.slice(0, 5).join(' | ')}`);
        await assertNoEmptyStyleAttrsInGroupUI(A);
        await closeSettings(A);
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
