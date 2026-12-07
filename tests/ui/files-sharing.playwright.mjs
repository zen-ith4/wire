// tests/ui/files-sharing.playwright.mjs
//
// Folder sharing, file share links, and the signed-in share-link page:
//   share-dialog — add a user, change the level, remove via inline confirm,
//                  re-add; toasts stay visible inside the modal
//   share-errors — a failed access load shows the error state; Try again works
//   link-dialog  — create a link, the URL fragment, copy status, active list
//   link-consumer— the recipient opens the link, downloads, previews an image
//   link-revoke  — two-step revoke inside the dialog, toast, list emptied
//   link-unavailable — a revoked and an unknown token show one message
//   permissions  — a non-owner sees no share/delete/link controls and gets 403
//   phone        — bottom-sheet dialogs at 390 px, no sideways scroll
//   responsive   — no horizontal scroll at 320 / 390 / 768 / 1280
//   csp          — zero CSP violations and no CSP console errors
//
//   CHROMIUM_DIR=/usr/lib/node_modules/playwright PW_USE_BUNDLED=1 \
//     node --env-file=tests/test.env tests/ui/files-sharing.playwright.mjs

import assert from 'node:assert/strict';
import {
    startRealApp,
    launch,
    signIn,
    registerUser,
    resetRegisterRateLimit,
    openFilesTab,
    uploadToCurrentFolder,
    tokenFromPage,
    listUsersViaApi,
    reloadAndUnlock,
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

const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
);

let server = null;
let io = null;
let browser = null;
let origin = '';

async function main() {
    browser = await launch();
    ({ origin, server, io } = await startRealApp());
    resetRegisterRateLimit();
    await registerUser(origin, 'owner');
    await registerUser(origin, 'friend');
    resetRegisterRateLimit();

    const friendSession = await signIn(origin, 'friend');
    const ownerSession = await signIn(origin, 'owner');
    const page = ownerSession.page;
    const friendPage = friendSession.page;
    const tracked = [page, friendPage];

    await openFilesTab(page);
    await page.click('[data-act="new-folder"]');
    await page.fill('#new-folder-name', 'Shared');
    await page.click('#files-newfolder button[type="submit"]');
    await page.waitForFunction(() => [...document.querySelectorAll('.files-folder-name')]
        .some((e) => e.textContent.trim() === 'Shared'));
    await uploadToCurrentFolder(page, [
        { name: 'shared.txt', mimeType: 'text/plain', text: 'shared bytes' },
        { name: 'image.png', mimeType: 'image/png', buffer: PNG },
    ]);
    await page.waitForFunction(() => [...document.querySelectorAll('#files-body .files-row-name')]
        .some((e) => e.textContent.trim() === 'image.png'), null, { timeout: 25000 });

    const token = await tokenFromPage(page);
    const folder = (await (await fetch(`${origin}/api/files/folders`, {
        headers: { Authorization: `Bearer ${token}` },
    })).json()).find((f) => f.display_name === 'Shared');
    assert.ok(folder?.id, 'the owner has the real folder');
    const friendUser = (await listUsersViaApi(origin, token)).find((u) => u.username === 'friend');
    assert.ok(friendUser?.id, 'the friend is a share target');

    const openShare = async () => {
        await page.locator('#files-folder-list .files-folder', { hasText: 'Shared' })
            .locator('[data-act="folder-share"]').click();
        await page.waitForSelector('.files-sharedlg[open]');
        await page.waitForSelector('.files-sharedlg .fs-list, .files-sharedlg .fd-error');
    };
    const sharedRow = () => page.locator(`.files-sharedlg .fs-row[data-user="${friendUser.id}"]`);
    const toastIn = (root, text) => page.waitForFunction(([sel, tx]) => {
        const el = document.querySelector(sel);
        return (el?.textContent || '').includes(tx);
    }, [root, text], { timeout: 15000 });
    const closeDialog = async () => {
        await page.locator('dialog[open] [data-act="close"]').last().click();
        await page.waitForFunction(() => !document.querySelector('dialog[open]'));
    };

    await step('share-dialog', async () => {
        await openShare();
        assert.match(await page.textContent('.files-sharedlg .fs-summary'), /Only you can see this folder/);

        await page.selectOption('#fs-user', String(friendUser.id));
        await page.click('.files-sharedlg [data-act="add"]');
        await sharedRow().waitFor();
        assert.match(await sharedRow().textContent(), /Can view only/);
        await toastIn('.files-sharedlg .toast', 'Access granted');
        assert.equal(await page.locator('.files-sharedlg .toast').isVisible(), true,
            'the toast is visible inside the open dialog');
        assert.match(await page.textContent('.files-sharedlg .fs-summary'), /Shared with 1 person/);

        await page.selectOption(`.files-sharedlg .fs-perm[data-user="${friendUser.id}"]`, '1');
        await page.waitForFunction((id) => [...document.querySelectorAll('.files-sharedlg .fs-row')]
            .find((r) => r.dataset.user === String(id))?.textContent.includes('Can view and upload'), friendUser.id);
        await toastIn('.files-sharedlg .toast', 'Permission updated');

        await page.locator(`.files-sharedlg .fs-remove[data-user="${friendUser.id}"]`).click();
        await page.waitForSelector('.files-sharedlg .fs-row.is-confirming');
        assert.equal(await page.evaluate(() => document.activeElement?.dataset.act), 'remove-cancel',
            'the inline confirm focuses Cancel');
        await page.click('.files-sharedlg [data-act="remove-cancel"]');
        await page.waitForSelector(`.files-sharedlg .fs-remove[data-user="${friendUser.id}"]`);
        assert.equal(await page.evaluate(() => document.activeElement?.dataset.act), 'remove',
            'Cancel returns focus to Remove');

        await page.locator(`.files-sharedlg .fs-remove[data-user="${friendUser.id}"]`).click();
        await page.click('.files-sharedlg [data-act="remove-confirm"]');
        await page.waitForFunction(() => /Only you can see this folder/
            .test(document.querySelector('.files-sharedlg .fs-summary')?.textContent || ''));
        await toastIn('.files-sharedlg .toast', 'Access removed');

        await page.selectOption('#fs-user', String(friendUser.id));
        await page.click('.files-sharedlg [data-act="add"]');
        await sharedRow().waitFor();
        assert.match(await sharedRow().textContent(), /Can view only/);
        await closeDialog();
        await page.waitForFunction(() => /Shared with 1/.test(
            document.querySelector('#files-folder-list')?.textContent || ''));
        await shot(page, 'files-share-dialog');
    });

    await step('share-errors', async () => {
        await page.route('**/api/share/access/**', (route) => route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Sharing offline' }),
        }));
        await openShare().catch(() => {});
        await page.waitForSelector('.files-sharedlg .fd-error');
        assert.match(await page.textContent('.files-sharedlg .fd-error'), /Sharing offline/);
        await page.unroute('**/api/share/access/**');
        await page.click('.files-sharedlg [data-act="retry"]');
        await page.waitForSelector('.files-sharedlg .fs-list');
        await closeDialog();
    });

    let textHash = '';
    let imageHash = '';

    await step('link-dialog', async () => {
        await page.locator('#files-body .files-row', { hasText: 'shared.txt' })
            .locator('[data-act="link"]').click();
        await page.waitForSelector('.files-linkdlg[open]');
        await page.click('.files-linkdlg [data-act="create"]');
        await page.waitForSelector('.files-linkdlg .fl-result:not([hidden])');
        const url = await page.inputValue('#fl-url');
        assert.match(url, /#share\/[A-Za-z0-9_-]+$/, 'the URL carries the token in the fragment');
        textHash = url.slice(url.indexOf('#share/'));
        await page.waitForFunction(() => /Link created/.test(
            document.querySelector('.files-linkdlg .fl-status')?.textContent || ''));
        assert.equal(await page.locator('.files-linkdlg .fl-existing').isVisible(), true);
        assert.equal(await page.locator('.files-linkdlg .fl-item').count(), 1);
        assert.match(await page.textContent('.files-linkdlg .fl-item'), /New/);

        await page.click('.files-linkdlg [data-act="copy"]');
        await page.waitForFunction(() => /Copied to clipboard|Couldn’t copy automatically/
            .test(document.querySelector('.files-linkdlg .fl-status')?.textContent || ''));
        await shot(page, 'files-link-dialog');
        await closeDialog();

        const r = await fetch(`${origin}/api/share/links`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ folder_id: folder.id, subpath: '', file: 'image.png', expires_in: 3600 }),
        });
        const body = await r.json();
        assert.equal(r.status, 201, 'a second link (image) can be created');
        imageHash = `#share/${body.token}`;
    });

    await step('link-consumer', async () => {
        await friendPage.evaluate((h) => { window.location.hash = h; }, textHash);
        await friendPage.waitForSelector('.sv-card--file');
        assert.equal(await friendPage.textContent('.sv-title'), 'shared.txt');
        assert.match(await friendPage.textContent('.sv-from'), /Shared by owner/);

        const [response] = await Promise.all([
            friendPage.waitForResponse((r) => r.url().includes('/api/share/links/file')),
            friendPage.click('.sv-card--file [data-act="download"]'),
        ]);
        assert.equal(response.status(), 200, 'the shared download succeeded');
        assert.equal(await response.text(), 'shared bytes', 'the shared bytes are correct');
        await friendPage.waitForFunction(() => (document.querySelector('.toast')?.textContent || '')
            .includes('Downloaded: shared.txt'));

        await friendPage.evaluate((h) => { window.location.hash = h; }, imageHash);
        await friendPage.waitForFunction(() => document.querySelector('.sv-title')?.textContent === 'image.png');
        await friendPage.click('.sv-card--file [data-act="preview"]');
        await friendPage.waitForSelector('.files-viewer[open] .fv-img');
        await friendPage.waitForFunction(() => document.querySelector('.fv-img')?.naturalWidth > 0);
        await friendPage.keyboard.press('Escape');
        await friendPage.waitForFunction(() => !document.querySelector('.files-viewer[open]'));
    });

    await step('link-revoke', async () => {
        await page.locator('#files-body .files-row', { hasText: 'shared.txt' })
            .locator('[data-act="link"]').click();
        await page.waitForSelector('.files-linkdlg[open] .fl-item');
        await page.locator('.files-linkdlg .fl-item [data-act="revoke"]').click();
        await page.waitForSelector('.files-linkdlg .fl-item.is-confirming');
        assert.equal(await page.evaluate(() => document.activeElement?.dataset.act), 'revoke-cancel');
        await page.click('.files-linkdlg [data-act="revoke-cancel"]');
        await page.waitForSelector('.files-linkdlg .fl-item [data-act="revoke"]');

        await page.locator('.files-linkdlg .fl-item [data-act="revoke"]').click();
        await page.click('.files-linkdlg [data-act="revoke-confirm"]');
        await page.waitForFunction(() => ![...document.querySelectorAll('.files-linkdlg .fl-item')].length
            && !document.querySelector('.files-linkdlg .fl-existing:not([hidden])'));
        await toastIn('.files-linkdlg .toast', 'Link revoked');
        assert.equal(await page.locator('.files-linkdlg .toast').isVisible(), true,
            'the revoke toast is visible inside the dialog');
        await closeDialog();
    });

    await step('link-unavailable', async () => {
        await friendPage.evaluate((h) => { window.location.hash = h; }, textHash);
        await friendPage.waitForSelector('.sv-card--error');
        assert.match(await friendPage.textContent('.sv-card--error'), /This link isn.t available/);
        await friendPage.evaluate(() => { window.location.hash = 'share/not-a-real-token'; });
        await friendPage.waitForSelector('.sv-card--error');
        await friendPage.click('.sv-card--error [data-act="files"]');
        await friendPage.waitForSelector('#files-root');
    });

    await step('permissions', async () => {
        await reloadAndUnlock(friendPage);
        await openFilesTab(friendPage);
        await friendPage.waitForFunction(() => [...document.querySelectorAll('.files-folder-name')]
            .some((e) => e.textContent.trim() === 'Shared'), null, { timeout: 20000 });
        assert.match(await friendPage.textContent('#files-folder-list'), /Shared with you/);
        assert.equal(await friendPage.locator('#files-folder-list [data-act="folder-share"]').count(), 0,
            'a non-owner sees no folder sharing control');
        assert.equal(await friendPage.locator('#files-folder-list [data-act="folder-delete"]').count(), 0,
            'a non-owner sees no folder delete control');

        await friendPage.locator('#files-folder-list .files-folder', { hasText: 'Shared' })
            .locator('.files-folder-main').first().click();
        await friendPage.waitForFunction(() => document.querySelector('#files-body')?.getAttribute('aria-busy') === 'false');
        await friendPage.waitForFunction(() => [...document.querySelectorAll('#files-body .files-row-name')]
            .some((e) => e.textContent.trim() === 'shared.txt'));
        assert.equal(await friendPage.locator('#files-body [data-act="link"]').count(), 0,
            'a non-owner sees no share-link buttons');
        assert.equal(await friendPage.locator('#files-body [data-act="delete"]').count(), 0,
            'a non-owner sees no delete buttons');
        assert.equal(await friendPage.locator('#files-body [data-act="download"]').count(), 2,
            'a non-owner can still download');

        const friendToken = await tokenFromPage(friendPage);
        const create = await fetch(`${origin}/api/share/links`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${friendToken}` },
            body: JSON.stringify({ folder_id: folder.id, subpath: '', file: 'shared.txt', expires_in: 3600 }),
        });
        assert.equal(create.status, 403, 'the server refuses links from a non-owner');
        const grant = await fetch(`${origin}/api/share/access`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${friendToken}` },
            body: JSON.stringify({ folder_id: folder.id, target_user_id: friendUser.id, can_write: true }),
        });
        assert.equal(grant.status, 403, 'the server refuses access changes from a non-owner');
    });

    await step('phone', async () => {
        const { page: phone } = await signIn(origin, 'owner', {
            viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
        });
        tracked.push(phone);
        await openFilesTab(phone);
        if (!(await phone.locator('.files-sidebar').isVisible())) {
            await phone.locator('.files-back').tap();
            await phone.waitForFunction(() => document.querySelector('#files-root')?.classList.contains('is-list'));
        }
        await phone.locator('#files-folder-list .files-folder', { hasText: 'Shared' })
            .locator('[data-act="folder-share"]').tap();
        await phone.waitForSelector('.files-sharedlg[open] .fs-list');
        const scroll = await noHScroll(phone);
        assert.ok(scroll.sw <= scroll.w + 1, `phone share sheet has no sideways scroll: ${JSON.stringify(scroll)}`);
        await shot(phone, 'files-share-phone');
        await phone.locator('.files-sharedlg [data-act="close"]').first().tap();
        await phone.waitForFunction(() => !document.querySelector('dialog[open]'));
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

    await step('csp', async () => {
        for (const p of tracked) {
            if (p.isClosed()) continue;
            await assertNoCsp(p, 'sharing page');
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
