// tests/ui/files-viewer.playwright.mjs
//
// The My Files media viewer: images, audio, video, stepping, errors, focus.
// Fixtures are generated inside this file (PNG from base64, a WAV header, a
// short VP8/WebM clip via ffmpeg), never committed.
//
//   images        — an image opens, loads, shows name/meta/zoom; zoom toggles
//   navigation    — ArrowRight, PageDown across image -> audio -> video
//   audio         — the real audio element streams and the player becomes ready
//   video         — the real video element streams and reports its metadata
//   non-preview   — a .txt row downloads instead of opening the viewer
//   preview-error — media-token 500 shows the error state; Try again recovers
//   focus         — close button takes focus, Escape restores focus to the row
//   hostile       — a hostile media name stays literal text
//   phone         — tap-to-open and close at 390 px, no sideways scroll
//   responsive    — no horizontal scroll at 320 / 390 / 768 / 1280
//   csp           — zero CSP violations and no CSP console errors
//
//   CHROMIUM_DIR=/usr/lib/node_modules/playwright PW_USE_BUNDLED=1 \
//     node --env-file=tests/test.env tests/ui/files-viewer.playwright.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
    startRealApp,
    launch,
    signIn,
    registerUser,
    resetRegisterRateLimit,
    openFilesTab,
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
} from './_helpers.mjs';

const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
);

/** 0.2 s of silence as a valid PCM WAV (no external tools needed). */
function wavBuffer(seconds = 0.2, rate = 8000) {
    const data = Buffer.alloc(Math.floor(rate * seconds) * 2);
    const head = Buffer.alloc(44);
    head.write('RIFF', 0);
    head.writeUInt32LE(36 + data.length, 4);
    head.write('WAVE', 8);
    head.write('fmt ', 12);
    head.writeUInt32LE(16, 16);
    head.writeUInt16LE(1, 20);
    head.writeUInt16LE(1, 22);
    head.writeUInt32LE(rate, 24);
    head.writeUInt32LE(rate * 2, 28);
    head.writeUInt16LE(2, 32);
    head.writeUInt16LE(16, 34);
    head.write('data', 36);
    head.writeUInt32LE(data.length, 40);
    return Buffer.concat([head, data]);
}

/** A short VP8/WebM clip; returns null when ffmpeg is unavailable. */
function webmBuffer() {
    const file = path.join(os.tmpdir(), `wire-viewer-${process.pid}.webm`);
    try {
        execFileSync('ffmpeg', [
            '-hide_banner', '-loglevel', 'error',
            '-f', 'lavfi', '-i', 'testsrc=size=32x32:rate=10',
            '-t', '1', '-c:v', 'libvpx', '-b:v', '80k', '-an', '-y', file,
        ]);
        return fs.readFileSync(file);
    } catch {
        return null;
    } finally {
        fs.rmSync(file, { force: true });
    }
}

let server = null;
let io = null;
let browser = null;
let origin = '';

async function main() {
    browser = await launch();
    ({ origin, server, io } = await startRealApp());
    resetRegisterRateLimit();
    await registerUser(origin, 'mediaowner');
    resetRegisterRateLimit();

    const { page } = await signIn(origin, 'mediaowner');
    await openFilesTab(page);
    await page.click('[data-act="new-folder"]');
    await page.fill('#new-folder-name', 'Media');
    await page.click('#files-newfolder button[type="submit"]');
    await page.waitForFunction(() => [...document.querySelectorAll('.files-folder-name')]
        .some((e) => e.textContent.trim() === 'Media'));

    const webm = webmBuffer();
    const fixtures = [
        { name: 'a.png', mimeType: 'image/png', buffer: PNG },
        { name: 'b.png', mimeType: 'image/png', buffer: PNG },
        { name: 'c.wav', mimeType: 'audio/wav', buffer: wavBuffer() },
        { name: 'note.txt', mimeType: 'text/plain', text: 'not previewable' },
    ];
    if (webm) fixtures.push({ name: 'd.webm', mimeType: 'video/webm', buffer: webm });
    await uploadToCurrentFolder(page, fixtures);
    await page.waitForFunction((want) => {
        const got = [...document.querySelectorAll('#files-body .files-row-name')]
            .map((e) => e.textContent.trim());
        return want.every((n) => got.includes(n));
    }, fixtures.map((f) => f.name), { timeout: 30000 });

    const rowButton = (name) => page.locator('#files-body .files-row')
        .filter({ has: page.locator('.files-row-name', { hasText: name }) })
        .locator('.files-row-main');
    const open = async (name) => {
        await ensureClosed();
        await rowButton(name).click();
        await page.waitForSelector('.files-viewer[open]');
        await page.waitForFunction((n) => document.getElementById('fv-name')?.textContent === n,
            name, { timeout: 15000 });
    };
    const close = async () => {
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('.files-viewer[open]'));
    };
    const ensureClosed = async () => {
        if (await page.locator('.files-viewer[open]').count()) await close();
    };
    const kind = () => page.evaluate(() => document.querySelector('.fv-stage')?.dataset.kind || '');

    await step('images', async () => {
        await open('a.png');
        await page.waitForFunction(() => document.querySelector('.fv-img')?.naturalWidth > 0);
        await page.waitForFunction(() => !document.querySelector('.fv-zoom')?.classList.contains('hidden'));
        assert.equal(await page.textContent('#fv-name'), 'a.png');
        assert.match(await page.textContent('.fv-meta'), /PNG image/);
        assert.match(await page.textContent('.fv-meta'), /1 × 1/);
        assert.equal(await page.locator('.fv-zoom').isVisible(), true, 'zoom is offered for images');
        assert.equal(await page.locator('.fv-prev').isDisabled(), true, 'previous is disabled on the first item');

        await page.click('.fv-zoom');
        assert.equal(await page.getAttribute('.fv-zoom', 'aria-pressed'), 'true');
        assert.equal(await page.evaluate(() => document.querySelector('.fv-stage').classList.contains('is-zoomed')), true);
        assert.equal((await page.textContent('.fv-zoom-label')).trim(), 'Fit');
        await page.click('.fv-zoom');
        assert.equal(await page.getAttribute('.fv-zoom', 'aria-pressed'), 'false');
        await shot(page, 'files-viewer-image');
        await close();
    });

    await step('navigation', async () => {
        await open('a.png');
        await page.keyboard.press('ArrowRight');
        await page.waitForFunction(() => document.getElementById('fv-name')?.textContent === 'b.png');
        assert.equal(await kind(), 'image');
        await page.keyboard.press('PageDown');
        await page.waitForFunction(() => document.getElementById('fv-name')?.textContent === 'c.wav');
        assert.equal(await kind(), 'audio');
        await page.waitForSelector('.fa');
        if (webm) {
            await page.keyboard.press('PageDown');
            await page.waitForFunction(() => document.getElementById('fv-name')?.textContent === 'd.webm');
            assert.equal(await kind(), 'video');
            assert.equal(await page.locator('.fv-next').isDisabled(), true, 'next is disabled on the last item');
        }
        await close();
    });

    await step('audio', async () => {
        await open('c.wav');
        await page.waitForSelector('.fa audio', { state: 'attached' });
        const src = await page.getAttribute('.fa audio', 'src');
        assert.match(src, /\/api\/files\/stream\//, 'the audio element streams through the media route');
        assert.match(src, /token=/, 'the stream URL carries the short-lived token');
        await page.waitForFunction(() => {
            const a = document.querySelector('.fa audio');
            return a && a.readyState >= 1;
        }, null, { timeout: 20000 });
        assert.match(await page.textContent('.fv-meta'), /WAV audio/);
        await page.waitForFunction(() => !document.querySelector('.fa-play')?.disabled);
        await close();
    });

    await step('video', async () => {
        if (!webm) {
            log('VIDEO FIXTURE UNAVAILABLE (ffmpeg missing) — recording as could-not-test');
            return;
        }
        await open('d.webm');
        await page.waitForSelector('.fv-video');
        assert.equal(await page.getAttribute('.fv-video', 'controls'), '');
        await page.waitForFunction(() => {
            const v = document.querySelector('.fv-video');
            return v && v.readyState >= 1;
        }, null, { timeout: 20000 });
        assert.match(await page.textContent('.fv-meta'), /WEBM video/);
        assert.equal(await page.locator('.fv-zoom').isVisible(), false, 'zoom is not offered for video');
        await close();
    });

    await step('non-preview', async () => {
        const [response] = await Promise.all([
            page.waitForResponse((r) => r.url().includes('/api/files/download/')),
            rowButton('note.txt').click(),
        ]);
        assert.equal(response.status(), 200, 'a non-previewable row downloads');
        await page.waitForFunction(() => (document.querySelector('.toast')?.textContent || '')
            .includes('Downloaded: note.txt'));
        assert.equal(await page.locator('.files-viewer[open]').count(), 0, 'the viewer did not open');
    });

    await step('preview-error', async () => {
        await page.route('**/api/files/media-token/**', (route) => route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Token service down' }),
        }));
        await open('a.png');
        await page.waitForSelector('.fv-state--error');
        assert.match(await page.textContent('.fv-state--error'), /Can.t preview this file/);
        assert.match(await page.textContent('.fv-state--error'), /Token service down/);
        assert.equal(await page.locator('.fv-state--error [data-act="download"]').isVisible(), true);
        await shot(page, 'files-viewer-error');

        await page.unroute('**/api/files/media-token/**');
        await page.click('.fv-state--error [data-act="retry"]');
        await page.waitForFunction(() => document.querySelector('.fv-img')?.naturalWidth > 0);
        assert.equal(await page.locator('.fv-state--error').count(), 0, 'retry recovers');
        await close();
    });

    await step('focus', async () => {
        await ensureClosed();
        await rowButton('a.png').focus();
        await page.keyboard.press('Enter');
        await page.waitForSelector('.files-viewer[open]');
        await page.waitForFunction(() => document.querySelector('.files-viewer')?.contains(document.activeElement));
        await page.keyboard.press('Tab');
        assert.equal(await page.evaluate(() => document.querySelector('.files-viewer').contains(document.activeElement)), true,
            'Tab keeps keyboard focus inside the modal');
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('.files-viewer[open]'));
        await page.waitForFunction(() => document.activeElement?.classList.contains('files-row-main'));
        assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('files-row-main')), true,
            'focus returns to the row that opened the viewer');
    });

    await step('hostile', async () => {
        await ensureClosed();
        const name = '<img src=x onerror="window.__pwned=1">.png';
        await uploadToCurrentFolder(page, [{ name, mimeType: 'image/png', buffer: PNG }]);
        await page.waitForFunction(() => [...document.querySelectorAll('#files-body .files-row-name')]
            .some((e) => e.textContent.includes('onerror')), null, { timeout: 25000 });
        await rowButton('onerror').click();
        await page.waitForSelector('.files-viewer[open]');
        const state = await page.evaluate(() => ({
            pwned: window.__pwned,
            injected: document.querySelectorAll('dialog img[src="x"]').length,
            name: document.getElementById('fv-name')?.textContent || '',
        }));
        assert.equal(state.pwned, undefined, 'no handler ran');
        assert.equal(state.injected, 0, 'no injected image');
        assert.match(state.name, /^<img src=x onerror=.*>\.png$/, 'the name is literal text');
        await close();
    });

    await step('phone', async () => {
        const { page: phone } = await signIn(origin, 'mediaowner', {
            viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
        });
        await openFilesTab(phone);
        await phone.locator('#files-body .files-row', { hasText: 'a.png' })
            .locator('.files-row-main').tap();
        await phone.waitForSelector('.files-viewer[open]');
        await phone.waitForFunction(() => document.querySelector('.fv-img')?.naturalWidth > 0);
        assert.equal(await phone.locator('.files-viewer').evaluate((d) => d.getBoundingClientRect().width), 390);
        const scroll = await noHScroll(phone);
        assert.ok(scroll.sw <= scroll.w + 1, `phone viewer has no sideways scroll: ${JSON.stringify(scroll)}`);
        await shot(phone, 'files-viewer-phone');
        await phone.click('.fv-close');
        await phone.waitForFunction(() => !document.querySelector('.files-viewer[open]'));
        await assertNoCsp(phone, 'phone');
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
        await assertNoCsp(page, 'files viewer page');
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
