// tests/ui/files-browse.playwright.mjs
//
// My Files, browsing only (uploads here are just fixtures; view/download/sharing
// have their own files):
//   empty-user     — a new account has no folders: empty sidebar/main, no upload
//   new-folder     — required / invalid / duplicate names, Cancel, focus handling
//   create-folder  — create, toast, select, empty folder, Upload CTA
//   upload-sort    — rows render; Name/Size sorting (dirs always first), count
//   subfolder      — folder row opens, breadcrumbs, Back, keyboard Enter
//   server-error   — a failed listing shows the error state, Retry recovers
//   delete-folder  — Cancel keeps it; Delete removes it; toast survives the close
//   hostile        — a hostile file name renders inert
//   phone          — folder list <-> folder pane, sort bar, no sideways scroll
//   responsive     — no horizontal scroll at 320 / 390 / 768 / 1280
//   csp            — zero CSP violations and no CSP console errors
//
//   CHROMIUM_DIR=/usr/lib/node_modules/playwright PW_USE_BUNDLED=1 \
//     node --env-file=tests/test.env tests/ui/files-browse.playwright.mjs  [STEPS=...]

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
    startRealApp,
    launch,
    signIn,
    registerUser,
    resetRegisterRateLimit,
    openFilesTab,
    filesRowNames,
    uploadToCurrentFolder,
    noHScroll,
    shot,
    step,
    failures,
    log,
    assertNoCsp,
    cspProblems,
    sleep,
    SHOTS,
    tokenFromPage,
} from './_helpers.mjs';
import { TEST_ROOT } from '../groups/_env.mjs';

let server = null;
let io = null;
let browser = null;
let origin = '';

const tracked = [];

async function main() {
    browser = await launch();
    ({ origin, server, io } = await startRealApp());

    resetRegisterRateLimit();
    await registerUser(origin, 'filesempty');
    await registerUser(origin, 'filesmain');

    const mainSession = await signIn(origin, 'filesmain');
    const mainPage = mainSession.page;
    tracked.push(mainPage);

    const clickFolder = async (page, name) => {
        await page.locator('#files-folder-list .files-folder', { hasText: name })
            .locator('.files-folder-main').first().click();
        await page.waitForFunction(() => document.querySelector('#files-body')?.getAttribute('aria-busy') === 'false');
    };
    const waitRows = (page, names) => page.waitForFunction((want) => {
        const got = [...document.querySelectorAll('#files-body .files-row .files-row-name')]
            .map((e) => e.textContent.trim());
        return want.every((n) => got.includes(n));
    }, names, { timeout: 25000 });
    const countText = (page) => page.evaluate(() => document.querySelector('.files-count')?.textContent.trim() || '');
    const sidebarText = (page) => page.evaluate(() => document.querySelector('#files-folder-list')?.textContent || '');

    await step('empty-user', async () => {
        const { page } = await signIn(origin, 'filesempty');
        tracked.push(page);
        await openFilesTab(page);
        assert.match(await sidebarText(page), /No folders yet/, 'sidebar shows the no-folders state');
        assert.match(await page.textContent('#files-body'), /No folders yet/, 'main pane shows the no-folders state');
        assert.equal(await page.locator('.files-upload').isVisible(), false, 'upload is unavailable with no folders');
        assert.equal(await page.locator('#files-folder-list .files-folder').count(), 0, 'no folder rows');
    });

    await step('new-folder', async () => {
        const page = mainPage;
        await openFilesTab(page);

        await page.click('[data-act="new-folder"]');
        await page.waitForSelector('#files-newfolder:not([hidden])');
        assert.equal(await page.getAttribute('[data-act="new-folder"]', 'aria-expanded'), 'true');
        assert.equal(await page.evaluate(() => document.activeElement?.id), 'new-folder-name',
            'opening the form focuses the name field');

        await page.click('#files-newfolder button[type="submit"]');
        await page.waitForFunction(() => /Enter a folder name/.test(
            document.querySelector('.files-newfolder-error')?.textContent || ''));
        assert.equal(await page.evaluate(() => document.activeElement?.id), 'new-folder-name',
            'an empty name returns focus to the field');

        await page.fill('#new-folder-name', 'bad/name');
        await page.click('#files-newfolder button[type="submit"]');
        await page.waitForFunction(() => /letters, numbers, spaces, dots, dashes and underscores/.test(
            document.querySelector('.files-newfolder-error')?.textContent || ''));

        await page.click('[data-act="new-folder-cancel"]');
        await page.waitForSelector('#files-newfolder', { state: 'hidden' });
        assert.equal(await page.inputValue('#new-folder-name'), '', 'Cancel clears the field');
        assert.equal(await page.getAttribute('[data-act="new-folder"]', 'aria-expanded'), 'false');
        assert.equal(await page.evaluate(() => document.activeElement?.dataset.act), 'new-folder',
            'Cancel returns focus to New');
    });

    await step('create-folder', async () => {
        const page = mainPage;
        await page.click('[data-act="new-folder"]');
        await page.fill('#new-folder-name', 'Docs');
        await page.click('#files-newfolder button[type="submit"]');
        await page.waitForFunction(() => [...document.querySelectorAll('.files-folder-name')]
            .some((e) => e.textContent.trim() === 'Docs'));
        await page.waitForSelector('.toast');
        assert.match(await page.textContent('.toast'), /Folder created/, 'the toast survives the form closing');
        assert.match(await countText(page), /^0 items$/, 'the new folder is empty');
        assert.match(await page.textContent('#files-body'), /This folder is empty/);
        assert.equal(await page.locator('.files-upload').isVisible(), true, 'the owner can upload');

        // Duplicate name is rejected by the server and stays in the form.
        await page.click('[data-act="new-folder"]');
        await page.fill('#new-folder-name', 'Docs');
        await page.click('#files-newfolder button[type="submit"]');
        await page.waitForFunction(() => /Folder already exists/.test(
            document.querySelector('.files-newfolder-error')?.textContent || ''));
        assert.equal(await page.locator('#files-newfolder').isVisible(), true, 'the form stays open');
        await page.click('[data-act="new-folder-cancel"]');
        await shot(page, 'files-browse-created');
    });

    await step('upload-sort', async () => {
        const page = mainPage;
        // A real sub-directory, so the listing has a folder row as well as files.
        const me = await page.evaluate(async (tok) => (await (await fetch('/api/me', {
            headers: { Authorization: `Bearer ${tok}` },
        })).json()), await tokenFromPage(page));
        assert.ok(me.id, 'GET /api/me returns the user id');
        fs.mkdirSync(path.join(TEST_ROOT, 'user-data', String(me.id), 'Docs', 'Sub'), { recursive: true });

        await uploadToCurrentFolder(page, [
            { name: 'a.txt', text: 'aaa' },
            { name: 'b.bin', buffer: Buffer.alloc(100, 7) },
            { name: 'c.txt', text: 'ccccc' },
        ]);
        await waitRows(page, ['Sub', 'a.txt', 'b.bin', 'c.txt']);
        assert.match(await countText(page), /^4 items$/);

        assert.deepEqual(await filesRowNames(page), ['Sub', 'a.txt', 'b.bin', 'c.txt'],
            'name ascending, folders first');
        await page.click('.files-sort[data-key="name"]');
        assert.deepEqual(await filesRowNames(page), ['Sub', 'c.txt', 'b.bin', 'a.txt'],
            'clicking Name reverses it');
        assert.match(await page.getAttribute('.files-sort[data-key="name"]', 'aria-label'), /descending/);

        await page.click('.files-sort[data-key="size"]');
        assert.deepEqual(await filesRowNames(page), ['Sub', 'a.txt', 'c.txt', 'b.bin'],
            'size ascending, folders first');
        await page.click('.files-sort[data-key="size"]');
        assert.deepEqual(await filesRowNames(page), ['Sub', 'b.bin', 'c.txt', 'a.txt'],
            'size descending');
        await page.click('.files-sort[data-key="modified"]');
        assert.match(await page.getAttribute('.files-sort[data-key="modified"]', 'aria-label'), /sorted ascending/);
    });

    await step('subfolder', async () => {
        const page = mainPage;
        await page.locator('#files-body .files-row.is-dir .files-row-main').first().focus();
        assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('files-row-main')), true);
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => document.querySelectorAll('.files-crumb').length === 2
            && /This folder is empty/.test(document.getElementById('files-body')?.textContent || ''));
        assert.match(await page.textContent('.files-crumbs'), /Docs.*Sub/s, 'breadcrumb shows both levels');
        await shot(page, 'files-browse-subfolder');

        await page.locator('.files-crumb-btn').first().focus();
        await page.keyboard.press('Enter');
        await waitRows(page, ['a.txt']);
        assert.equal(await page.locator('.files-crumb').count(), 1, 'back at the folder root');
    });

    await step('server-error', async () => {
        const page = mainPage;
        await page.route('**/api/files/list/**', (route) => route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Boom' }),
        }));
        await clickFolder(page, 'Docs');
        await page.waitForSelector('#files-body [role="alert"]');
        assert.match(await page.textContent('#files-body'), /Couldn.t load this folder/);
        assert.match(await page.textContent('#files-body'), /Boom/);
        await shot(page, 'files-browse-error');

        await page.unroute('**/api/files/list/**');
        await page.click('[data-act="retry"]');
        await waitRows(page, ['a.txt', 'b.bin', 'c.txt']);
    });

    await step('delete-folder', async () => {
        const page = mainPage;
        await page.click('[data-act="new-folder"]');
        await page.fill('#new-folder-name', 'Trash Me');
        await page.click('#files-newfolder button[type="submit"]');
        await page.waitForFunction(() => [...document.querySelectorAll('.files-folder-name')]
            .some((e) => e.textContent.trim() === 'Trash Me'));

        const del = page.locator('#files-folder-list .files-folder', { hasText: 'Trash Me' })
            .locator('[data-act="folder-delete"]').first();
        await del.click();
        await page.waitForFunction(() => document.getElementById('confirm-modal')?.classList.contains('active'));
        assert.match(await page.textContent('#confirm-modal-message'), /Delete "Trash Me"/);
        await page.click('#confirm-modal-cancel');
        await page.waitForFunction(() => !document.getElementById('confirm-modal')?.classList.contains('active'));
        assert.equal(await page.locator('#files-folder-list .files-folder', { hasText: 'Trash Me' }).count(), 1,
            'Cancel keeps the folder');

        await del.click();
        await page.waitForFunction(() => document.getElementById('confirm-modal')?.classList.contains('active'));
        await page.click('#confirm-modal-ok');
        await page.waitForFunction(() => ![...document.querySelectorAll('.files-folder-name')]
            .some((e) => e.textContent.trim() === 'Trash Me'));
        await page.waitForSelector('.toast');
        assert.match(await page.textContent('.toast'), /Folder removed/,
            'the toast is shown after the confirm modal closes');
    });

    await step('hostile', async () => {
        const page = mainPage;
        await clickFolder(page, 'Docs');
        const name = '<img src=x onerror="window.__pwned=1">.txt';
        await uploadToCurrentFolder(page, [{ name, text: 'x' }]);
        await page.waitForFunction((n) => [...document.querySelectorAll('#files-body .files-row-name')]
            .some((e) => e.textContent.includes('onerror')), name);
        const state = await page.evaluate(() => ({
            pwned: window.__pwned,
            imgs: document.querySelectorAll('#files-root img[src="x"]').length,
            scripts: document.querySelectorAll('#files-root script').length,
            literal: [...document.querySelectorAll('#files-body .files-row-name')]
                .some((e) => e.textContent.includes('<img')),
        }));
        assert.equal(state.pwned, undefined, 'the hostile name ran no handler');
        assert.equal(state.imgs, 0, 'no injected image');
        assert.equal(state.scripts, 0, 'no injected script');
        assert.equal(state.literal, true, 'the name is shown as literal text');
    });

    await step('phone', async () => {
        const { page } = await signIn(origin, 'filesmain', {
            viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
        });
        tracked.push(page);
        await openFilesTab(page);
        assert.equal(await page.locator('.files-main').isVisible(), true, 'phone starts on the current folder');
        assert.equal(await page.locator('.files-sidebar').isVisible(), false, 'the folder list is behind Back');

        await page.locator('.files-back').tap();
        await page.waitForFunction(() => document.querySelector('#files-root')?.classList.contains('is-list'));
        assert.equal(await page.locator('.files-sidebar').isVisible(), true, 'Back shows the folder list');

        await page.locator('#files-folder-list .files-folder', { hasText: 'Docs' })
            .locator('.files-folder-main').first().tap();
        await page.waitForFunction(() => document.querySelector('#files-body')?.getAttribute('aria-busy') === 'false');
        assert.equal(await page.locator('.files-sidebar').isVisible(), false, 'picking a folder shows its files');
        assert.equal(await page.locator('#files-sort-key').isVisible(), true, 'the phone sort bar is present');

        const scroll = await noHScroll(page);
        assert.ok(scroll.sw <= scroll.w + 1, `phone has no sideways scroll: ${JSON.stringify(scroll)}`);
        await shot(page, 'files-browse-phone');
    });

    await step('responsive', async () => {
        const page = mainPage;
        for (const width of [320, 390, 768, 1280]) {
            await page.setViewportSize({ width, height: 900 });
            await sleep(150);
            const scroll = await noHScroll(page);
            assert.ok(scroll.sw <= scroll.w + 1, `${width}px has no sideways scroll: ${JSON.stringify(scroll)}`);
        }
        await page.setViewportSize({ width: 1280, height: 900 });
    });

    await step('csp', async () => {
        for (const page of tracked) {
            if (page.isClosed()) continue;
            await assertNoCsp(page, 'files page');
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
