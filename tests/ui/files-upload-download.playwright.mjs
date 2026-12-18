// tests/ui/files-upload-download.playwright.mjs
//
// My Files uploads and downloads through the real UI:
//   setup           — two users, a real folder, shared view-only with the second
//   upload-one      — single upload: toast, row, bytes on the server
//   upload-progress — the progress bar is shown while the request is in flight
//   upload-multiple — two files at once, including a duplicate that gets " (1)"
//   upload-failure  — a forced 500 shows "<name>: <server message>", no row
//   download        — keyboard Enter downloads the right bytes, success toast
//   download-failure— a forced 500 produces the error toast, row stays
//   no-write        — a view-only shared folder hides Upload; UI and API refuse
//   hostile         — a hostile file name renders inert
//   phone           — upload from the phone layout, no sideways scroll
//   responsive      — no horizontal scroll at 320 / 390 / 768 / 1280
//   csp             — zero CSP violations and no CSP console errors
//
//   CHROMIUM_DIR=/usr/lib/node_modules/playwright PW_USE_BUNDLED=1 \
//     node --env-file=tests/test.env tests/ui/files-upload-download.playwright.mjs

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

let server = null;
let io = null;
let browser = null;
let origin = '';

const tracked = [];

async function main() {
    browser = await launch();
    ({ origin, server, io } = await startRealApp());
    resetRegisterRateLimit();
    await registerUser(origin, 'uploader');
    await registerUser(origin, 'viewer');
    resetRegisterRateLimit();

    // The viewer signs in before being shared with, so its identity exists first.
    const viewer = await signIn(origin, 'viewer');
    tracked.push(viewer.page);
    const uploader = await signIn(origin, 'uploader');
    tracked.push(uploader.page);

    const page = uploader.page;
    const token = await tokenFromPage(page);
    await openFilesTab(page);

    await page.click('[data-act="new-folder"]');
    await page.fill('#new-folder-name', 'Inbox');
    await page.click('#files-newfolder button[type="submit"]');
    await page.waitForFunction(() => [...document.querySelectorAll('.files-folder-name')]
        .some((e) => e.textContent.trim() === 'Inbox'));

    const folders = await (await fetch(`${origin}/api/files/folders`, {
        headers: { Authorization: `Bearer ${token}` },
    })).json();
    const folder = folders.find((f) => f.display_name === 'Inbox');
    assert.ok(folder?.id, 'the real folder has an id');
    const users = await listUsersViaApi(origin, token);
    const viewerUser = users.find((u) => u.username === 'viewer');
    assert.ok(viewerUser?.id, 'the viewer is listed as a share target');
    const share = await fetch(`${origin}/api/share/access`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ folder_id: folder.id, target_user_id: viewerUser.id, can_write: false }),
    });
    assert.equal(share.status, 200, 'share the folder view-only');

    const row = (name) => page.locator('#files-body .files-row')
        .filter({ has: page.locator('.files-row-name', { hasText: name }) });
    const waitRow = (p, name) => p.waitForFunction((n) => [...document.querySelectorAll('#files-body .files-row-name')]
        .some((e) => e.textContent.trim() === n), name, { timeout: 25000 });
    const toast = async (text) => {
        await page.waitForFunction((tx) => (document.querySelector('.toast')?.textContent || '').includes(tx),
            text, { timeout: 15000 });
        return page.textContent('.toast');
    };
    const fileNames = () => page.evaluate(() => [...document.querySelectorAll('#files-body .files-row-name')]
        .map((e) => e.textContent.trim()));

    await step('upload-one', async () => {
        await uploadToCurrentFolder(page, [{ name: 'note.txt', text: 'hello download' }]);
        await waitRow(page, 'note.txt');
        assert.match(await toast('Uploaded 1 file'), /Uploaded 1 file/);
        assert.deepEqual(await fileNames(), ['note.txt']);
        assert.match(await page.textContent('#files-body .files-row'), /14 B/, 'the row shows its size');
        const stored = await (await fetch(`${origin}/api/files/download/${folder.id}?subpath=&file=note.txt`, {
            headers: { Authorization: `Bearer ${token}` },
        })).text();
        assert.equal(stored, 'hello download', 'the bytes on the server are the uploaded bytes');
    });

    await step('upload-progress', async () => {
        await page.route('**/api/files/upload/**', async (route) => {
            await sleep(900);
            await route.continue();
        });
        await uploadToCurrentFolder(page, [{ name: 'slow.txt', text: 'slow' }]);
        await page.waitForSelector('#file-upload-progress', { state: 'visible', timeout: 10000 });
        await page.waitForFunction(() => document.querySelector('#file-upload-progress .upload-progress-name')?.textContent === 'slow.txt');
        await waitRow(page, 'slow.txt');
        await page.waitForFunction(() => getComputedStyle(document.getElementById('file-upload-progress')).display === 'none');
        await page.unroute('**/api/files/upload/**');
    });

    await step('upload-multiple', async () => {
        await uploadToCurrentFolder(page, [
            { name: 'note.txt', text: 'second note' },
            { name: 'second.txt', text: 'second' },
        ]);
        await waitRow(page, 'note (1).txt');
        await waitRow(page, 'second.txt');
        assert.match(await toast('Uploaded 2 files'), /Uploaded 2 files/);
        assert.deepEqual((await fileNames()).sort(), ['note (1).txt', 'note.txt', 'second.txt', 'slow.txt'].sort());
    });

    await step('upload-failure', async () => {
        const before = await fileNames();
        await page.route('**/api/files/upload/**', (route) => route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Disk full' }),
        }));
        await uploadToCurrentFolder(page, [{ name: 'fail.txt', text: 'no' }]);
        await page.waitForFunction(() => (document.querySelector('.toast')?.textContent || '').includes('fail.txt: Disk full'),
            null, { timeout: 15000 });
        assert.deepEqual(await fileNames(), before, 'a failed upload adds no row');
        assert.equal(await page.locator('#file-upload-progress').isVisible(), false, 'the progress bar is hidden again');
        await page.unroute('**/api/files/upload/**');
    });

    await step('download', async () => {
        const responsePromise = page.waitForResponse((r) => r.url().includes('/api/files/download/')
            && r.request().method() === 'GET');
        await row('note.txt').locator('[data-act="download"]').focus();
        await page.keyboard.press('Enter');
        const response = await responsePromise;
        assert.equal(response.status(), 200, 'the download request succeeded');
        assert.equal(await response.text(), 'hello download', 'the downloaded bytes are correct');
        await page.waitForFunction(() => (document.querySelector('.toast')?.textContent || '').includes('Downloaded: note.txt'));
        await shot(page, 'files-download');
    });

    await step('download-failure', async () => {
        await page.route('**/api/files/download/**', (route) => route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Nope' }),
        }));
        await row('note.txt').locator('[data-act="download"]').click();
        await page.waitForFunction(() => /Download failed: Download failed \(500\): Nope/
            .test(document.querySelector('.toast')?.textContent || ''), null, { timeout: 15000 });
        assert.equal(await page.locator('#files-body .files-row', { hasText: 'note.txt' }).count(), 1,
            'a failed download keeps the row');
        await page.unroute('**/api/files/download/**');
    });

    await step('no-write', async () => {
        const vp = viewer.page;
        await reloadAndUnlock(vp);
        await openFilesTab(vp);
        await vp.waitForFunction(() => [...document.querySelectorAll('.files-folder-name')]
            .some((e) => e.textContent.trim() === 'Inbox'), null, { timeout: 20000 });
        assert.match(await vp.textContent('#files-folder-list'), /Shared with you/);
        await vp.locator('#files-folder-list .files-folder', { hasText: 'Inbox' })
            .locator('.files-folder-main').first().click();
        await vp.waitForFunction(() => document.querySelector('#files-body')?.getAttribute('aria-busy') === 'false');
        await vp.waitForFunction(() => [...document.querySelectorAll('#files-body .files-row-name')]
            .some((e) => e.textContent.trim() === 'note.txt'));

        assert.equal(await vp.locator('.files-upload').isVisible(), false, 'Upload is hidden without write access');

        await uploadToCurrentFolder(vp, [{ name: 'sneaky.txt', text: 'x' }]);
        await vp.waitForFunction(() => (document.querySelector('.toast')?.textContent || '')
            .includes("You don't have write access to this folder"), null, { timeout: 15000 });

        const viewerToken = await tokenFromPage(vp);
        const form = new FormData();
        form.append('file', new Blob(['x'], { type: 'text/plain' }), 'sneaky.txt');
        form.append('subpath', '');
        const r = await fetch(`${origin}/api/files/upload/${folder.id}`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${viewerToken}` },
            body: form,
        });
        assert.equal(r.status, 403, 'the server refuses a write from a view-only user');

        const dl = await fetch(`${origin}/api/files/download/${folder.id}?subpath=&file=note.txt`, {
            headers: { Authorization: `Bearer ${viewerToken}` },
        });
        assert.equal(dl.status, 200, 'a view-only user may still download');
        assert.equal(await dl.text(), 'hello download');
    });

    await step('hostile', async () => {
        const name = '<img src=x onerror="window.__pwned=1">.txt';
        await uploadToCurrentFolder(page, [{ name, text: 'x' }]);
        await page.waitForFunction(() => [...document.querySelectorAll('#files-body .files-row-name')]
            .some((e) => e.textContent.includes('onerror')), null, { timeout: 25000 });
        const state = await page.evaluate(() => ({
            pwned: window.__pwned,
            imgs: document.querySelectorAll('#files-root img[src="x"]').length,
            scripts: document.querySelectorAll('#files-root script').length,
            literal: [...document.querySelectorAll('#files-body .files-row-name')]
                .some((e) => e.textContent.includes('<img')),
        }));
        assert.equal(state.pwned, undefined, 'no handler ran');
        assert.equal(state.imgs, 0, 'no injected image');
        assert.equal(state.scripts, 0, 'no injected script');
        assert.equal(state.literal, true, 'the file name is literal text');
    });

    await step('phone', async () => {
        const { page: phone } = await signIn(origin, 'uploader', {
            viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
        });
        tracked.push(phone);
        await openFilesTab(phone);
        await uploadToCurrentFolder(phone, [{ name: 'phone.txt', text: 'from phone' }]);
        await phone.waitForFunction(() => [...document.querySelectorAll('#files-body .files-row-name')]
            .some((e) => e.textContent.trim() === 'phone.txt'), null, { timeout: 25000 });
        const scroll = await noHScroll(phone);
        assert.ok(scroll.sw <= scroll.w + 1, `phone has no sideways scroll: ${JSON.stringify(scroll)}`);
        await shot(phone, 'files-upload-phone');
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
            await assertNoCsp(p, 'files upload/download page');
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
