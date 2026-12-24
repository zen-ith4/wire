// tests/ui/admin.playwright.mjs
//
// Admin area (file 12): /api/admin/* behind middleware/adminOnly, rendered by
// public/js/settings/admin.js (Users / Shared Folders / Permissions / Audit
// log / WireGuard views, ADMIN_NAV_ITEMS in core/app.js).
//
//   admin-nav       — desktop sidebar shows all five admin entries with their
//                     labels; clicking one opens the view
//   admin-users     — users table: self row ("You (admin)", no destructive
//                     buttons), other users get Transfer/Delete, badges
//   admin-add-user  — inline validation (empty username, short temp password,
//                     hostile username, duplicate), successful create with the
//                     "Must change password" badge, cleared inputs
//   admin-folders   — invalid / forbidden path errors, valid add (hostile
//                     display name rendered inert), delete with confirm
//                     (cancel keeps the row, confirm removes it)
//   admin-permissions — grant with write, revoke, row lifecycle
//   admin-delete-user — confirm modal (cancel + confirm), wrong-password
//                     rejection ("Current password or Secret Key is incorrect"), successful delete
//   admin-audit     — every action above is logged (newest first), admin is
//                     named, hostile folder name is stored/displayed inertly
//   responsive      — 1280/768/390/320: no horizontal scroll; sidebar swaps
//                     to the top-bar "more" menu on phones; touch tap opens
//                     the menu and navigates
//   admin-transfer  — cancel, wrong password, real transfer: page reloads to
//                     the unlock screen, old admin loses the admin nav AND
//                     direct URLs/API calls 403; the new admin signs in and
//                     sees the admin area with flipped roles
//   denials         — signed-out visitor on #admin-users gets the login
//                     screen; unauthenticated/admin API calls 401
//   csp             — zero CSP violations
//
// Admin provisioning: there is no API to grant admin (unique index
// idx_users_one_admin), so helpers.registerAdmin() registers a user through
// the real API and promotes it in the in-memory DB, exactly like
// database/seed.js does.
//
//   CHROMIUM_DIR=/usr/lib/node_modules/playwright PW_USE_BUNDLED=1 \
//     node --env-file=tests/test.env tests/ui/admin.playwright.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
    startRealApp, launch, signIn, registerUser, registerAdmin, newPage,
    waitForAppShell, noHScroll, shot, step,
    failures, log, assertNoCsp, cspProblems, PASSWORD, SHOTS,
    tokenFromPage,
} from './_helpers.mjs';

const ADMIN = 'adminui';        // promoted to admin in the DB (helpers.registerAdmin)
const NEW_ADMIN = 'norma1';     // plain user until the transfer step hands over the crown
const TEMP_USER = 'tempui';     // created through the admin UI, later deleted

const ADMIN_VIEWS = [
    ['admin-users', 'Users'],
    ['admin-folders', 'Shared Folders'],
    ['admin-permissions', 'Permissions'],
    ['admin-reports', 'Reports'],
    ['admin-audit', 'Audit log'],
    ['admin-registration', 'Registration'],
    ['admin-wireguard', 'WireGuard'],
];

let browser = null;
let server = null;
let io = null;
let origin = '';
let page = null;               // admin's desktop page
const tempDirs = [];           // mkdtemp'd dirs inside USER_DATA_ROOT for folder tests

const navLinks = (p) => p.locator('.nav-link[data-view^="admin-"]');
const rowOf = (p, text) => p.locator('.file-table tbody tr').filter({ hasText: text });
const toastText = (p, text) => p.waitForFunction(
    (t) => [...document.querySelectorAll('.toast')].some((n) => n.textContent.includes(t)),
    text, { timeout: 15000 });

const waitModalOpen = (p) => p.waitForFunction(
    () => !!document.querySelector('#confirm-modal.active'), null, { timeout: 10000 });
const waitModalClosed = (p) => p.waitForFunction(
    () => !document.querySelector('#confirm-modal.active'), null, { timeout: 10000 });
// askPassword() builds a live <div class="modal active"> (no id); the static
// confirm modal is excluded so selectors stay unambiguous.
const PW_INPUT = '.modal.active:not(#confirm-modal) .confirm-modal-input';
const PW_OK = '.modal.active:not(#confirm-modal) .confirm-modal-actions .btn-danger';
const waitPwModal = (p) => p.waitForSelector(PW_INPUT, { timeout: 30000 });
const waitPwGone = (p) => p.waitForFunction(
    () => !document.querySelector('.modal.active:not(#confirm-modal)'), null, { timeout: 10000 });

const waitErrorText = (p, id, text) => p.waitForFunction(
    (args) => {
        const el = document.getElementById(args.id);
        return el && el.textContent.includes(args.text);
    },
    { id, text }, { timeout: 10000 });

const rowGone = (p, text) => p.waitForFunction(
    (t) => ![...document.querySelectorAll('.file-table tbody tr')].some((r) => r.textContent.includes(t)),
    text, { timeout: 10000 });

const rowExists = async (p, text) => (await rowOf(p, text).count()) > 0;

/** Click an admin nav item and wait for its view's first interactive element. */
async function openView(p, view, marker) {
    await p.click(`.nav-link[data-view="${view}"]`);
    await p.waitForSelector(marker, { timeout: 15000 });
}

async function main() {
    browser = await launch();
    ({ origin, server, io } = await startRealApp());

    await registerAdmin(origin, ADMIN);
    await registerUser(origin, NEW_ADMIN);
    page = (await signIn(origin, ADMIN)).page;

    // ---------------------------------------------------------------- 1
    await step('admin-nav', async () => {
        assert.equal(await navLinks(page).count(), 7, 'seven admin nav links');
        for (const [view, label] of ADMIN_VIEWS) {
            const el = page.locator(`.nav-link[data-view="${view}"]`);
            assert.equal(await el.count(), 1, `${view} nav link`);
            assert.ok((await el.textContent()).includes(label), `${view} label "${label}"`);
        }
        await shot(page, 'admin-nav-desktop');
        await openView(page, 'admin-users', '#new-username');
        // Order-independent: main's server-clock card renders above the
        // Users card, so assert the Users card opened rather than its
        // position.
        assert.ok(
            (await page.locator('.card-title').allTextContents()).some((t) => t.includes('Users')),
            'the Users card opened'
        );
    });

    // ---------------------------------------------------------------- 2
    await step('admin-users', async () => {
        const adminRow = rowOf(page, ADMIN);
        assert.equal(await adminRow.count(), 1, 'admin listed');
        const adminText = await adminRow.textContent();
        assert.ok(adminText.includes('You (admin)'), 'self row marked "You (admin)"');
        assert.ok(adminText.includes('Upgraded'), 'self row migrated badge');
        assert.equal(await adminRow.locator('[data-transfer-admin]').count(), 0, 'no self-transfer');
        assert.equal(await adminRow.locator('[data-delete-user]').count(), 0, 'no self-delete');

        const other = rowOf(page, NEW_ADMIN);
        assert.equal(await other.count(), 1, 'other user listed');
        const otherText = await other.textContent();
        assert.ok(otherText.includes('User'), 'role column says User');
        assert.ok(otherText.includes('Upgraded'), 'scheme-3 badge: every account is scheme 3 by construction');
        assert.equal(await other.locator('[data-transfer-admin]').count(), 1);
        assert.equal(await other.locator('[data-delete-user]').count(), 1);
    });

    // ---------------------------------------------------------------- 3
    await step('admin-add-user', async () => {
        // Empty username -> server-side validation message.
        await page.fill('#new-username', '');
        await page.fill('#new-email', 'ok@example.com');
        await page.fill('#new-password', PASSWORD);
        await page.click('[data-action="admin-add-user"]');
        await waitErrorText(page, 'admin-user-error', 'Username is required');

        // Too-short password -> client-side check before any request.
        await page.fill('#new-username', 'shortpwuser');
        await page.fill('#new-password', 'Sh0rt');
        await page.click('[data-action="admin-add-user"]');
        await waitErrorText(page, 'admin-user-error', 'at least 12');

        // Hostile username -> server rejects (bad characters), nothing is
        // injected. Kept under the 32-char cap so the bad-character rule is
        // what fires, not the length rule.
        const hostile = '<img src=x onerror="__pwned=1">';
        await page.fill('#new-username', hostile);
        await page.fill('#new-password', PASSWORD);
        await page.click('[data-action="admin-add-user"]');
        await waitErrorText(page, 'admin-user-error', 'may only contain');
        assert.equal(await page.evaluate(() => typeof window.__pwned), 'undefined');

        // Duplicate username -> 409 surfaced inline.
        await page.fill('#new-username', ADMIN);
        await page.click('[data-action="admin-add-user"]');
        await waitErrorText(page, 'admin-user-error', 'already exists');

        // Valid creation.
        await page.fill('#new-username', TEMP_USER);
        await page.fill('#new-email', `${TEMP_USER}@example.com`);
        await page.fill('#new-password', PASSWORD);
        await page.click('[data-action="admin-add-user"]');
        await toastText(page, 'User created');
        await page.waitForFunction(
            () => [...document.querySelectorAll('.file-table tbody tr')]
                .some((r) => r.textContent.includes('tempui') && r.textContent.includes('Must change password')),
            null, { timeout: 10000 });
        assert.equal(await page.$eval('#new-username', (e) => e.value), '');
        assert.equal(await page.$eval('#new-email', (e) => e.value), '');
        assert.equal(await page.$eval('#new-password', (e) => e.value), '');
        assert.equal(await page.$eval('#admin-user-error', (e) => e.textContent), '');
        await shot(page, 'admin-users-after-add');
    });

    // ---------------------------------------------------------------- 4
    await step('admin-folders', async () => {
        await openView(page, 'admin-folders', '#new-folder-path');

        // Folder policy only accepts paths under the allowed root, which the
        // test harness points at a temp dir (tests/groups/_env.mjs).
        const root = process.env.USER_DATA_ROOT;
        assert.ok(root, 'USER_DATA_ROOT is set by tests/groups/_env.mjs');
        const dir1 = fs.mkdtempSync(path.join(root, 'ui-admin-hostile-'));
        const dir2 = fs.mkdtempSync(path.join(root, 'ui-admin-shared-'));
        tempDirs.push(dir1, dir2);

        await page.fill('#new-folder-path', '/nope-ui-admin-xyz');
        await page.click('[data-action="admin-add-folder"]');
        await waitErrorText(page, 'admin-folder-error', 'does not exist');

        await page.fill('#new-folder-path', '/etc');
        await page.click('[data-action="admin-add-folder"]');
        await waitErrorText(page, 'admin-folder-error', 'outside the allowed locations');

        // Hostile display name must render as inert text.
        await page.fill('#new-folder-path', dir1);
        await page.fill('#new-folder-name', '<script>window.__pwned=1</script>');
        await page.click('[data-action="admin-add-folder"]');
        await toastText(page, 'Folder added');
        await page.waitForFunction(
            () => [...document.querySelectorAll('.file-table tbody tr')]
                .some((r) => r.textContent.includes('__pwned')), null, { timeout: 10000 });
        assert.equal(await page.evaluate(() => typeof window.__pwned), 'undefined');
        assert.ok((await rowOf(page, '__pwned').textContent()).includes('<script>'), 'escaped, visible as text');

        await page.fill('#new-folder-path', dir2);
        await page.fill('#new-folder-name', 'Shared test folder');
        await page.click('[data-action="admin-add-folder"]');
        await toastText(page, 'Folder added');
        await page.waitForFunction(
            () => [...document.querySelectorAll('.file-table tbody tr')]
                .some((r) => r.textContent.includes('Shared test folder')), null, { timeout: 10000 });

        // Delete: cancel keeps the row, confirm removes it.
        const hostileRow = rowOf(page, '__pwned');
        await hostileRow.locator('[data-action="admin-delete-folder"]').click();
        await waitModalOpen(page);
        assert.equal(await page.$eval('#confirm-modal-title', (e) => e.textContent.trim()), 'Remove folder');
        await page.click('#confirm-modal-cancel');
        await waitModalClosed(page);
        assert.ok(await rowExists(page, '__pwned'), 'cancel kept the folder');

        await hostileRow.locator('[data-action="admin-delete-folder"]').click();
        await waitModalOpen(page);
        await page.click('#confirm-modal-ok');
        await toastText(page, 'Folder removed');
        await rowGone(page, '__pwned');
    });

    // ---------------------------------------------------------------- 5
    await step('admin-permissions', async () => {
        await openView(page, 'admin-permissions', '#perm-user');
        await page.selectOption('#perm-user', { label: TEMP_USER });
        await page.selectOption('#perm-folder', { label: 'Shared test folder' });
        await page.check('#perm-write');
        await page.click('[data-action="admin-add-permission"]');
        await toastText(page, 'Permission granted');
        await page.waitForFunction(
            (t) => [...document.querySelectorAll('.file-table tbody tr')]
                .some((r) => r.textContent.includes(t) && r.textContent.includes('Write')),
            TEMP_USER, { timeout: 10000 });

        await rowOf(page, 'Shared test folder').locator('[data-action="admin-delete-permission"]').click();
        await toastText(page, 'Permission removed');
        await rowGone(page, 'Shared test folder');
    });

    // ---------------------------------------------------------------- 6
    await step('admin-delete-user', async () => {
        await openView(page, 'admin-users', '#new-username');
        const row = rowOf(page, TEMP_USER);
        assert.ok(await rowExists(page, TEMP_USER));

        await row.locator('[data-delete-user]').click();
        await waitModalOpen(page);
        assert.equal(await page.$eval('#confirm-modal-title', (e) => e.textContent.trim()), 'Delete user');
        await page.click('#confirm-modal-cancel');
        await waitModalClosed(page);
        assert.ok(await rowExists(page, TEMP_USER), 'cancel kept the user');

        await row.locator('[data-delete-user]').click();
        await waitModalOpen(page);
        await page.click('#confirm-modal-ok');
        await waitPwModal(page);
        await page.fill(PW_INPUT, 'Wr0ngP4ssw0rd!x');
        await page.click(PW_OK);
        await toastText(page, 'Current password or Secret Key is incorrect');
        await waitPwGone(page);
        assert.ok(await rowExists(page, TEMP_USER), 'wrong password kept the user');

        await row.locator('[data-delete-user]').click();
        await waitModalOpen(page);
        await page.click('#confirm-modal-ok');
        await waitPwModal(page);
        await page.fill(PW_INPUT, PASSWORD);
        await page.click(PW_OK);
        await toastText(page, 'User deleted');
        await rowGone(page, TEMP_USER);
    });

    // ---------------------------------------------------------------- 7
    await step('admin-audit', async () => {
        await openView(page, 'admin-audit', '.file-table tbody tr');
        const rows = await page.$$eval('.file-table tbody tr', (els) => els.map((e) => e.textContent));
        assert.ok(rows.length >= 5, `audit rows: ${rows.length}`);
        for (const label of ['Deleted user', 'Revoked permission', 'Granted permission',
                             'Removed folder', 'Added folder', 'Created user']) {
            assert.ok(rows.some((r) => r.includes(label)), `audit row "${label}"`);
        }
        assert.ok(rows.some((r) => r.includes(ADMIN)), 'audit names the admin');
        assert.ok(rows[0].includes('Deleted user'), `newest first, got: ${rows[0]}`);
        assert.ok(rows.some((r) => r.includes('__pwned')), 'hostile folder name recorded');
        assert.equal(await page.evaluate(() => typeof window.__pwned), 'undefined');
        await shot(page, 'admin-audit');
    });

    // ---------------------------------------------------------------- 8
    await step('responsive', async () => {
        await openView(page, 'admin-users', '#new-username');

        for (const w of [1280, 768, 390, 320]) {
            await page.setViewportSize({ width: w, height: 844 });
            const m = await noHScroll(page);
            assert.ok(m.sw <= m.w && m.bodySw <= m.w, `horizontal scroll at ${w}px: ${JSON.stringify(m)}`);
        }

        await page.setViewportSize({ width: 1280, height: 900 });
        assert.ok(await page.locator('.sidebar').isVisible(), 'sidebar visible at 1280');
        assert.ok(!(await page.locator('.topbar-more-btn').isVisible()), 'more menu hidden on desktop');

        await page.setViewportSize({ width: 768, height: 1024 });
        assert.ok(!(await page.locator('.sidebar').isVisible()), 'sidebar hidden at 768');
        assert.ok(await page.locator('.topbar-more-btn').isVisible(), 'more menu visible at 768');
        await page.setViewportSize({ width: 1280, height: 900 });

        // Phone: admin entries live behind the top-bar ⋮ menu; a touch tap opens it.
        const { ctx: mob, page: mp } = await signIn(origin, ADMIN, {
            viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
        });
        try {
            const more = mp.locator('.topbar-more-btn');
            assert.ok(await more.isVisible(), 'more menu visible on phone');
            await more.tap();
            await mp.waitForSelector('.more-menu.open');
            assert.equal(await mp.locator('.more-menu-item').count(), 7);
            await mp.locator('.more-menu-item[data-view="admin-folders"]').tap();
            await mp.waitForSelector('#new-folder-path', { timeout: 15000 });
            const m = await noHScroll(mp);
            assert.ok(m.sw <= m.w && m.bodySw <= m.w, `h-scroll on phone admin view: ${JSON.stringify(m)}`);
            await shot(mp, 'admin-mobile-menu');
        } finally {
            await mob.close();
        }
    });

    // ---------------------------------------------------------------- 9
    await step('admin-transfer', async () => {
        await page.setViewportSize({ width: 1280, height: 900 });
        await openView(page, 'admin-users', '#new-username');
        const row = rowOf(page, NEW_ADMIN);

        // Cancel keeps the crown.
        await row.locator('[data-transfer-admin]').click();
        await waitModalOpen(page);
        assert.equal(await page.$eval('#confirm-modal-title', (e) => e.textContent.trim()), 'Transfer admin role');
        await page.click('#confirm-modal-cancel');
        await waitModalClosed(page);
        assert.equal(await navLinks(page).count(), 7, 'cancel kept admin rights');

        // Wrong password is rejected.
        await row.locator('[data-transfer-admin]').click();
        await waitModalOpen(page);
        await page.click('#confirm-modal-ok');
        await waitPwModal(page);
        await page.fill(PW_INPUT, 'Wr0ngP4ssw0rd!x');
        await page.click(PW_OK);
        await toastText(page, 'Current password or Secret Key is incorrect');
        await waitPwGone(page);
        assert.equal(await navLinks(page).count(), 7, 'wrong password kept admin rights');

        // Correct password -> reload; the session survives, the role does not.
        await row.locator('[data-transfer-admin]').click();
        await waitModalOpen(page);
        await page.click('#confirm-modal-ok');
        await waitPwModal(page);
        await page.fill(PW_INPUT, PASSWORD);
        await page.click(PW_OK);
        await page.waitForSelector('#unlock-form', { timeout: 60000 });
        await page.fill('#unlock-password', PASSWORD);
        await page.click('#unlock-form button[type="submit"]');
        await waitForAppShell(page);

        // Old admin: no admin navigation, the old view 403s.
        assert.equal(await navLinks(page).count(), 0, 'admin nav gone after transfer');
        await page.waitForSelector('.empty-state .title', { timeout: 15000 });
        assert.equal(await page.$eval('.empty-state .title', (e) => e.textContent.trim()), 'Failed to load');

        const r = await page.evaluate(async (tok) => {
            const res = await fetch('/api/admin/users', {
                headers: { Authorization: `Bearer ${tok}` },
            });
            return { status: res.status, error: (await res.json().catch(() => ({}))).error };
        }, await tokenFromPage(page));
        assert.equal(r.status, 403, `old admin API: ${r.status}`);
        assert.equal(r.error, 'Admin access required');

        // Direct URL after demotion still blocked.
        await page.evaluate(() => { window.location.hash = 'files'; });
        await page.waitForSelector('#files-root', { timeout: 15000 });
        await page.evaluate(() => { window.location.hash = 'admin-users'; });
        await page.waitForFunction(
            () => [...document.querySelectorAll('.empty-state .title')]
                .some((e) => e.textContent.includes('Failed to load')),
            null, { timeout: 15000 });

        // New admin signs in and sees the admin area with flipped roles.
        const { ctx: npCtx, page: pp } = await signIn(origin, NEW_ADMIN);
        try {
            assert.equal(await navLinks(pp).count(), 7, 'new admin has the admin nav');
            await pp.click('.nav-link[data-view="admin-users"]');
            await pp.waitForSelector('#new-username', { timeout: 15000 });
            const oldAdminRow = rowOf(pp, ADMIN);
            assert.ok((await oldAdminRow.textContent()).includes('User'), 'old admin demoted');
            assert.equal(await oldAdminRow.locator('[data-transfer-admin]').count(), 1);
            assert.equal(await oldAdminRow.locator('[data-delete-user]').count(), 1);
            const newRow = rowOf(pp, NEW_ADMIN);
            assert.ok((await newRow.textContent()).includes('You (admin)'), 'new admin self row');
        } finally {
            await npCtx.close();
        }
    });

    // ---------------------------------------------------------------- 10
    await step('denials', async () => {
        const { ctx, page: p } = await newPage(origin);
        try {
            await p.goto(`${origin}/#admin-users`, { waitUntil: 'domcontentloaded' });
            await p.waitForSelector('#auth-username', { timeout: 15000 });
            assert.equal(await p.locator('.nav-link').count(), 0, 'no nav for signed-out visitor');

            const anon = await p.evaluate(async () => {
                const res = await fetch('/api/admin/users');
                return { status: res.status, error: (await res.json().catch(() => ({}))).error };
            });
            assert.equal(anon.status, 401, `unauthenticated admin API: ${anon.status}`);
            assert.equal(anon.error, 'Unauthorized');

            const audit = await p.evaluate(async () =>
                (await fetch('/api/admin/audit')).status);
            assert.equal(audit, 401);
        } finally {
            await ctx.close();
        }
    });

    // ---------------------------------------------------------------- 11
    await step('csp', async () => {
        await assertNoCsp(page, 'admin');
        assert.equal(cspProblems.length, 0,
            `console CSP problems: ${cspProblems.slice(0, 5).join(' | ')}`);
    });
}

try {
    await main();
} catch (e) {
    failures.push(`fatal: ${e.stack || e.message}`);
} finally {
    for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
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