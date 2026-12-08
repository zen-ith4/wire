// tests/ui/image-viewer.playwright.mjs
//
// The chat image viewer's zoom gestures (js/media/image-viewer.js):
//   open-close   — thumbnail click opens the lightbox, Escape closes it
//   double-click — double-click zooms in, double-click again zooms
//                   back OUT (the zoomed-in state starts a pan on
//                   pointerdown, so a tap that never moved has to
//                   still count as a tap — the bug this test guards)
//   wheel        — scroll up zooms in, scroll down out, clamped at 1x..4x
//   zoom-button  — the toolbar button cycles 1x -> 1.75x -> 2.5x -> 1x
//   pan-clamp    — dragging a zoomed image never strands blank space
//   touch        — the same double-tap path via real touch events
//
//   CHROMIUM_DIR=/usr/lib/node_modules/playwright PW_USE_BUNDLED=1 \
//     node --env-file=tests/test.env tests/ui/image-viewer.playwright.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
    startRealApp, launch, signIn, registerUser, resetRegisterRateLimit,
    openMessagesTab, startDmFromPicker, shot, step, failures, log,
    assertNoCsp, cspProblems, SHOTS,
} from './_helpers.mjs';

// A real 1024x1024 PNG (resources/icon.png): big enough that a 1.75x
// zoom overflows the stage and panning has something to clamp against.
const PNG = fs.readFileSync(path.resolve(import.meta.dirname, '../../resources/icon.png'));

let browser = null, server = null, io = null, origin = '';

/** The image's current scale, read from its inline transform. */
function imgScale(page) {
    return page.evaluate(() => {
        const img = document.getElementById('image-viewer-img');
        const m = (img?.style.transform || '').match(/scale\(([0-9.]+)/);
        return m ? Number(m[1]) : 1;
    });
}

/** Wait until the image transform settles at (or within 0.01 of) `scale`. */
function waitForScale(page, scale, timeout = 3000) {
    return page.waitForFunction(
        (s) => {
            const img = document.getElementById('image-viewer-img');
            const t = img?.style.transform || '';
            const m = t.match(/scale\(([0-9.]+)/);
            return m ? Math.abs(Number(m[1]) - s) < 0.01 : Math.abs(1 - s) < 0.01;
        },
        scale,
        { timeout }
    );
}

/** Wait until the image is back at exactly 1x (empty transform). */
function waitForUnzoomed(page, timeout = 3000) {
    return page.waitForFunction(
        () => {
            const img = document.getElementById('image-viewer-img');
            const t = img?.style.transform || '';
            return !/scale\(/.test(t);
        },
        null,
        { timeout }
    );
}

/** Open the lightbox from the DM thumbnail (Escape first, in case a
 *  previous step left it open — Escape on a closed viewer is a no-op). */
async function openViewer(page) {
    await page.keyboard.press('Escape');
    await page.waitForFunction(
        () => {
            const el = document.getElementById('image-viewer');
            return !el || !el.classList.contains('active');
        },
        null,
        { timeout: 5000 }
    );
    await page.click('.chat-attachment-image');
    await page.waitForSelector('#image-viewer.active', { timeout: 10000 });
}

async function closeViewer(page) {
    await page.keyboard.press('Escape');
    await page.waitForFunction(
        () => {
            const el = document.getElementById('image-viewer');
            return !el || !el.classList.contains('active');
        },
        null,
        { timeout: 5000 }
    );
}

async function main() {
    browser = await launch();
    ({ origin, server, io } = await startRealApp());
    resetRegisterRateLimit();
    await registerUser(origin, 'alice');
    await registerUser(origin, 'bob');

    const alice = (await signIn(origin, 'alice')).page;
    const bob = (await signIn(origin, 'bob')).page;

    // Upload a real PNG into the DM so both sides have a viewable
    // image attachment to open the viewer with.
    await openMessagesTab(alice);
    await startDmFromPicker(alice, 'bob');
    await alice.setInputFiles('#dm-file-input', {
        name: 'icon.png',
        mimeType: 'image/png',
        buffer: PNG,
    });
    await alice.waitForSelector('#dm-attach-staging .attach-chip', { timeout: 10000 });
    await alice.click('[data-action="dm-send"]');

    await openMessagesTab(bob);
    await bob.locator('#dm-conv-list .dm-conv').first().click();
    await bob.waitForSelector('.dm-layout.showing-thread #dm-input', { timeout: 20000 });
    await alice.waitForSelector('.chat-attachment-image img.loaded', { timeout: 20000 });
    await bob.waitForSelector('.chat-attachment-image img.loaded', { timeout: 20000 });
    await shot(alice, 'image-viewer-thumb');

    await step('open-close', async () => {
        await openViewer(bob);
        assert.equal(await imgScale(bob), 1, 'the viewer opens unzoomed');
        assert.ok(await bob.locator('#image-viewer-img').isVisible(), 'the image is visible');
        await closeViewer(bob);
    });

    await step('double-click', async () => {
        await openViewer(bob);

        // Double-click zooms in to 1.75x.
        await bob.dblclick('#image-viewer-img');
        await waitForScale(bob, 1.75);
        assert.ok(
            await bob.locator('#image-viewer-img.zoomed').count(),
            'the image carries the zoomed class'
        );
        await shot(bob, 'image-viewer-zoomed-in');

        // Double-click again zooms back OUT. This is the regression:
        // while zoomed, pointerdown starts a pan, so the tap that
        // zooms out used to be swallowed by the pan gesture.
        await bob.dblclick('#image-viewer-img');
        await waitForUnzoomed(bob);
        assert.equal(await imgScale(bob), 1, 'double-click toggles back to 1x');
        await closeViewer(bob);
    });

    await step('wheel', async () => {
        await openViewer(bob);

        const box = await bob.locator('#image-viewer-img').boundingBox();
        assert.ok(box, 'the image has a bounding box');
        await bob.mouse.move(box.x + box.width / 2, box.y + box.height / 2);

        // Scroll up = zoom in one wheel step past 1x.
        await bob.mouse.wheel(0, -120);
        await waitForScale(bob, 1.15);

        // Scrolling down past the start clamps at 1x, never below.
        for (let i = 0; i < 10; i++) await bob.mouse.wheel(0, 120);
        await waitForUnzoomed(bob);
        assert.equal(await imgScale(bob), 1, 'wheel-down clamps at 1x');

        // Scrolling up hard clamps at MAX_SCALE (4x).
        for (let i = 0; i < 40; i++) await bob.mouse.wheel(0, -120);
        await waitForScale(bob, 4, 5000);
        assert.ok(await imgScale(bob) >= 3.9, `wheel-up clamps at 4x (got ${await imgScale(bob)})`);

        await closeViewer(bob);
    });

    await step('zoom-button', async () => {
        await openViewer(bob);

        await bob.click('#image-viewer-zoom');
        await waitForScale(bob, 1.75);
        await bob.click('#image-viewer-zoom');
        await waitForScale(bob, 2.5);
        await bob.click('#image-viewer-zoom');
        await waitForUnzoomed(bob);
        assert.equal(await imgScale(bob), 1, 'the button cycles 1x -> 1.75x -> 2.5x -> 1x');
        await closeViewer(bob);
    });

    await step('pan-clamp', async () => {
        await openViewer(bob);

        // Zoom in, then drag 200px left. The image may pan, but never
        // far enough to strand blank stage space around it.
        await bob.dblclick('#image-viewer-img');
        await waitForScale(bob, 1.75);

        const box = await bob.locator('#image-viewer-img').boundingBox();
        await bob.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await bob.mouse.down();
        await bob.mouse.move(box.x + box.width / 2 - 200, box.y + box.height / 2, { steps: 10 });
        await bob.mouse.up();

        const state = await bob.evaluate(() => {
            const img = document.getElementById('image-viewer-img');
            const stage = document.querySelector('.image-viewer-stage');
            const m = (img.style.transform || '').match(
                /translate\(([-0-9.]+)px,\s*([-0-9.]+)px\)\s*scale\(([0-9.]+)\)/
            );
            return {
                scale: m ? Number(m[3]) : 1,
                tx: m ? Number(m[1]) : 0,
                imgW: img.clientWidth,
                stageW: stage.clientWidth,
            };
        });
        const maxPanX = Math.max(0, (state.imgW * state.scale - state.stageW) / 2);
        assert.ok(
            Math.abs(state.tx) <= maxPanX + 2,
            `pan never exceeds the clamp (tx=${state.tx}, max=${maxPanX.toFixed(1)})`
        );

        await closeViewer(bob);
    });

    await step('touch-double-tap', async () => {
        // The same double-tap gesture a phone user makes: two quick
        // taps. Touch input produces the same pointer-event stream
        // the mouse path uses, so the pan/tap fix is shared — this
        // proves it on a hasTouch context, where double-tap is the
        // native expectation.
        const touch = (await signIn(origin, 'bob', {
            viewport: { width: 390, height: 844 },
            isMobile: true,
            hasTouch: true,
        })).page;

        await openMessagesTab(touch);
        await touch.locator('#dm-conv-list .dm-conv').first().click();
        await touch.waitForSelector('.dm-layout.showing-thread #dm-input', { timeout: 20000 });
        await touch.waitForSelector('.chat-attachment-image img.loaded', { timeout: 20000 });

        await touch.tap('.chat-attachment-image');
        await touch.waitForSelector('#image-viewer.active', { timeout: 10000 });
        assert.equal(await imgScale(touch), 1, 'the viewer opens unzoomed on touch');

        await touch.tap('#image-viewer-img');
        await touch.tap('#image-viewer-img');
        await waitForScale(touch, 1.75);

        // Two more taps: back to 1x (the pan-swallow regression).
        await touch.tap('#image-viewer-img');
        await touch.tap('#image-viewer-img');
        await waitForUnzoomed(touch);
        assert.equal(await imgScale(touch), 1, 'double-tap toggles back to 1x');

        await closeViewer(touch);
    });

    await step('csp', async () => {
        await assertNoCsp(alice, 'alice');
        await assertNoCsp(bob, 'bob');
        assert.equal(
            cspProblems.length,
            0,
            `console CSP problems: ${cspProblems.slice(0, 5).join(' | ')}`
        );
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