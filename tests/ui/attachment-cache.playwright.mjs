// tests/ui/attachment-cache.playwright.mjs
//
// Regression tests for the persistent on-device attachment cache
// (public/js/media/attachment-cache.js + its integration points):
//
//   1. sender-no-refetch    — after sending, the echo render is served
//                             from the cache; the server is never asked
//                             for the file the sender just uploaded.
//   2. survives-reload      — after a page reload the sender's thread
//                             re-renders the image with NO server fetch
//                             (the IndexedDB tier), and opening the
//                             image viewer reuses the cached blob.
//   3. receiver-side        — bob's FIRST look at the image downloads it
//                             (his context starts empty), and his reload
//                             is served from the persistent cache.
//
// Each context has its own IndexedDB (like two real browsers), so the
// reload assertions reload THE SAME page — the cache must survive the
// reload, not a new login.
//
//   CHROMIUM_DIR=/usr/lib/node_modules/playwright PW_USE_BUNDLED=1 \
//     node --env-file=tests/test.env tests/ui/attachment-cache.playwright.mjs

import assert from 'node:assert/strict';
import {
    startRealApp, launch, signIn, registerUser, resetRegisterRateLimit,
    openMessagesTab, startDmFromPicker, waitForAppShell, sleep, step,
    failures, log, PASSWORD,
} from './_helpers.mjs';

let browser = null, server = null, io = null, origin = '';

/**
 * The identity is locked in memory after a page reload, so the real app
 * shows its password-unlock screen (attemptAutoUnlock fails for a login
 * without "remember me"). The test walks that same unlock step — this
 * mirrors what a user does after relaunching the app.
 */
async function unlockIfPrompted(page) {
    const form = page.locator('#unlock-form');
    if (!(await form.isVisible().catch(() => false))) return;

    await page.fill('#unlock-password', PASSWORD);
    await form.locator('button[type="submit"]').click();
    // The unlock overlay stays in the DOM after success (hidden), so
    // wait for it to become invisible, not to disappear.
    await page.waitForFunction(() => {
        const f = document.querySelector('#unlock-form');
        return !f || getComputedStyle(f).display === 'none' || !f.getBoundingClientRect().width;
    }, null, { timeout: 30000 });
    await waitForAppShell(page);
    await sleep(800);
}

/** An 8x8 red PNG, generated in the page (canvas) and handed back. */
async function makePng(page) {
    return page.evaluate(() => new Promise((resolve) => {
        const c = document.createElement('canvas');
        c.width = 8;
        c.height = 8;
        const g = c.getContext('2d');
        g.fillStyle = '#ee1122';
        g.fillRect(0, 0, 8, 8);
        c.toBlob((b) => b.arrayBuffer().then((ab) =>
            resolve(Array.from(new Uint8Array(ab)))), 'image/png');
    }));
}

const isAttachmentGet = (url) => /\/api\/dm\/attachments\/\d+/.test(url);

async function main() {
    browser = await launch();
    ({ origin, server, io } = await startRealApp());
    resetRegisterRateLimit();
    await registerUser(origin, 'alice');
    await registerUser(origin, 'bob');

    const alice = (await signIn(origin, 'alice')).page;
    // Bob's page only needs to CONNECT: his boot uploads his identity
    // key, without which every DM encrypt from alice 404s.
    const bob = (await signIn(origin, 'bob')).page;

    const aliceAtt = [];
    alice.on('request', (r) => {
        if (isAttachmentGet(r.url())) aliceAtt.push(r.url());
    });

    await openMessagesTab(alice);
    await startDmFromPicker(alice, 'bob');
    await alice.waitForSelector('.dm-layout.showing-thread #dm-input', { timeout: 20000 });
    await alice.click('#dm-input');
    await sleep(1500); // let the key exchange land

    const png = await makePng(alice);

    // ---------------------------------------------------------------- 1
    await step('sender-no-refetch', async () => {
        await alice.setInputFiles('#dm-file-input', {
            name: 'pixel.png',
            mimeType: 'image/png',
            buffer: Buffer.from(png),
        });
        await alice.waitForSelector('#dm-attach-staging .attach-chip', { timeout: 10000 });
        await alice.click('[data-action="dm-send"]');

        // The image row rendered with its blob URL: the echo render
        // already served the file from the cache.
        await alice.waitForSelector(
            '#dm-messages .chat-attachment-image img.loaded[data-blob-url]',
            { timeout: 20000 },
        );
        await sleep(800); // give any stray server fetch a chance to land

        assert.equal(aliceAtt.length, 0,
            `the sender's echo render never re-downloaded the file (${aliceAtt.length} fetches)`);
    });

    // ---------------------------------------------------------------- 2
    await step('survives-reload', async () => {
        const before = aliceAtt.length;

        await alice.reload();
        await unlockIfPrompted(alice);

        await openMessagesTab(alice);
        await alice.locator('#dm-conv-list .dm-conv[data-peer="2"]').waitFor({ timeout: 20000 });
        await alice.evaluate(() => document.querySelector('#dm-conv-list .dm-conv[data-peer="2"]').click());
        await alice.waitForFunction(() => document.querySelector('.dm-layout')?.classList.contains('showing-thread'), null, { timeout: 20000 });
        await alice.waitForSelector(
            '#dm-messages .chat-attachment-image img.loaded[data-blob-url]',
            { timeout: 20000 },
        );
        await sleep(500);

        assert.equal(aliceAtt.length, before,
            `the reload was served from IndexedDB, not the server (+${aliceAtt.length - before} fetches)`);

        // Opening the viewer reuses the cached blob — no fetch either.
        await alice.click('#dm-messages .chat-attachment-image');
        await alice.waitForSelector('#image-viewer.active', { timeout: 10000 });
        await alice.waitForFunction(() => {
            const i = document.querySelector('#image-viewer.active img');
            return !!i && (i.getAttribute('src') || '').startsWith('blob:');
        }, null, { timeout: 10000 });
        await sleep(300);

        assert.equal(aliceAtt.length, before,
            `opening the viewer reused the cached blob (+${aliceAtt.length - before} fetches)`);

        await alice.keyboard.press('Escape');
        await alice.waitForFunction(
            () => !document.getElementById('image-viewer')?.classList.contains('active'),
            null, { timeout: 10000 },
        );
    });

    // ---------------------------------------------------------------- 3
    await step('receiver-side', async () => {
        const bobAtt = [];
        bob.on('request', (r) => {
            if (isAttachmentGet(r.url())) bobAtt.push(r.url());
        });

        await openMessagesTab(bob);
        await bob.waitForSelector('#dm-conv-list .dm-conv', { timeout: 20000 });
        await bob.locator('#dm-conv-list .dm-conv[data-peer="1"]').click();
        await bob.waitForSelector(
            '#dm-messages .chat-attachment-image img.loaded[data-blob-url]',
            { timeout: 20000 },
        );
        await sleep(500);

        assert.ok(bobAtt.length >= 1,
            `bob's context starts empty: his first look downloads the image (${bobAtt.length})`);

        // Reload bob: the persistent cache must serve the reopen.
        const before = bobAtt.length;
        await bob.reload();
        await unlockIfPrompted(bob);

        await openMessagesTab(bob);
        await bob.locator('#dm-conv-list .dm-conv[data-peer="1"]').click();
        await bob.waitForSelector(
            '#dm-messages .chat-attachment-image img.loaded[data-blob-url]',
            { timeout: 20000 },
        );
        await sleep(500);

        assert.equal(bobAtt.length, before,
            `bob's reload was served from the persistent cache (+${bobAtt.length - before} fetches)`);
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
log('ALL PASSED. Screenshots in', 'attachment-cache');
process.exit(0);