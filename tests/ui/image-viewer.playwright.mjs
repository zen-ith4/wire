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
//   sequence     — only CONSECUTIVE image messages share the strip and
//                   a prev/next cycle (Telegram-style): a text message
//                   ends the run, and the image after the break is its
//                   own context
//
//   CHROMIUM_DIR=/usr/lib/node_modules/playwright PW_USE_BUNDLED=1 \
//     node --env-file=tests/test.env tests/ui/image-viewer.playwright.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
    startRealApp, launch, signIn, registerUser, resetRegisterRateLimit,
    openMessagesTab, startDmFromPicker, shot, step, failures, log, sleep,
    assertNoCsp, cspProblems, SHOTS,
} from './_helpers.mjs';

// A real 1024x1024 PNG (resources/icon.png): big enough that a 1.75x
// zoom overflows the stage and panning has something to clamp against.
const PNG = fs.readFileSync(path.resolve(import.meta.dirname, '../../resources/icon.png'));

// A second, visually distinct PNG for the navigation tests: same
// dimensions, different colour, so the viewer's alt/name check can
// tell the two images apart.
const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        t[i] = c;
    }
    return t;
})();

function pngChunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    let c = ~0;
    for (const b of body) c = (c >>> 8) ^ CRC_TABLE[(c ^ b) & 0xff];
    // CRC-32 finishes with a final XOR of 0xFFFFFFFF — omitting it
    // yields the complement of the real checksum (Chromium/PIL reject
    // the file as corrupt).
    crc.writeUInt32BE((c ^ 0xffffffff) >>> 0, 0);
    return Buffer.concat([len, body, crc]);
}

/** Minimal solid-colour RGB PNG (filter 0, 8-bit, colour type 2). */
function solidPNG(w, h, [r, g, b]) {
    const rowLen = 1 + w * 3;
    const row = Buffer.alloc(rowLen);
    for (let x = 0; x < w; x++) {
        row[1 + x * 3] = r;
        row[1 + x * 3 + 1] = g;
        row[1 + x * 3 + 2] = b;
    }
    const rows = [];
    for (let y = 0; y < h; y++) rows.push(row);
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // colour type: truecolour RGB
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', zlib.deflateSync(Buffer.concat(rows))),
        pngChunk('IEND', Buffer.alloc(0)),
    ]);
}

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
    // The first row is the pinned Saved messages entry (R6.7), not the
    // DM with alice — address the conversation by peer name.
    await bob.locator('#dm-conv-list .dm-conv', { hasText: 'alice' }).first().click();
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

    // ------------------------------------------------------------------
    // Navigation: thumbnail strip, prev/next buttons, arrow keys,
    // swipe, zoom persistence, and the unavailable state.
    // ------------------------------------------------------------------

    await step('nav-single-image', async () => {
        // One image in the conversation: no strip, no arrows.
        await openViewer(bob);
        await bob.waitForSelector('#image-viewer.active', { timeout: 5000 });
        assert.equal(
            await bob.locator('#image-viewer-thumbs:not([hidden])').count(),
            0,
            'a single-image conversation hides the thumbnail strip'
        );
        assert.equal(
            await bob.locator('#image-viewer-nav-prev:visible').count(),
            0,
            'a single-image conversation hides the prev button'
        );
        assert.equal(
            await bob.locator('#image-viewer-nav-next:visible').count(),
            0,
            'a single-image conversation hides the next button'
        );
        await closeViewer(bob);
    });

    // A second, different image so there is something to navigate to.
    await alice.setInputFiles('#dm-file-input', {
        name: 'second.png',
        mimeType: 'image/png',
        buffer: solidPNG(512, 512, [30, 120, 220]),
    });
    await alice.waitForSelector('#dm-attach-staging .attach-chip', { timeout: 10000 });
    await alice.click('[data-action="dm-send"]');
    await alice.waitForSelector('.chat-attachment-image img.loaded', { timeout: 20000 });
    await bob.waitForFunction(
        () => document.querySelectorAll('.chat-attachment-image img.loaded').length >= 2,
        null,
        { timeout: 20000 }
    );

    // The viewer keys off the attachment filename — read the two that
    // actually rendered instead of hardcoding the upload names.
    const alts = await bob.$$eval(
        '#dm-messages .chat-attachment-image',
        (els) => els.map((el) => el.dataset.filename || '')
    );
    const [alt1, alt2] = alts;
    assert.ok(alt1 && alt2 && alt1 !== alt2, `two differently-named images (${alts})`);

    await step('nav-strip', async () => {
        await openViewer(bob);

        const thumbs = bob.locator('#image-viewer-thumbs .image-viewer-thumb');
        assert.equal(await thumbs.count(), 2, 'both conversation images get a thumbnail');

        // The clicked image (the first one) is the active thumb.
        assert.equal(
            await bob.locator('#image-viewer-thumbs .image-viewer-thumb.active').count(),
            1,
            'exactly one thumbnail is active'
        );
        assert.equal(
            await bob.evaluate(() => {
                const active = document.querySelector('#image-viewer-thumbs .image-viewer-thumb.active');
                return active ? [...document.querySelectorAll('#image-viewer-thumbs .image-viewer-thumb')].indexOf(active) : -1;
            }),
            0,
            'the first thumbnail is the active one'
        );
        assert.equal(
            await bob.locator('#image-viewer-img').getAttribute('alt'),
            alt1,
            'the clicked image is the one shown'
        );
        await shot(bob, 'image-viewer-strip');

        // Every thumbnail shows its (cached) image — guards against the
        // thumbs never rendering at all (updateThumb never being invoked
        // with the item, or lazy imgs in a hidden strip never loading).
        for (let i = 0; i < 2; i++) {
            assert.equal(
                await thumbs.nth(i).locator('img').count(),
                1,
                `thumb ${i} renders its <img>`
            );
            await thumbs.nth(i).locator('img').waitForFunction(
                (img) => img.complete && img.naturalWidth > 0,
                { timeout: 10000 }
            );
        }

        // Clicking the second thumbnail navigates to it.
        await thumbs.nth(1).click();
        await bob.waitForFunction(
            (name) => document.getElementById('image-viewer-img')?.alt === name,
            alt2,
            { timeout: 5000 }
        );
        assert.equal(
            await bob.locator('#image-viewer-thumbs .image-viewer-thumb.active').count(),
            1,
            'exactly one thumbnail stays active after navigating'
        );
        assert.ok(
            await bob.locator('#image-viewer-thumbs .image-viewer-thumb:nth-child(2).active').count(),
            'the second thumbnail is the active one'
        );
        await shot(bob, 'image-viewer-strip-nav');
        await closeViewer(bob);
    });

    await step('nav-buttons', async () => {
        await openViewer(bob);
        assert.equal(
            await bob.locator('#image-viewer-img').getAttribute('alt'),
            alt1
        );

        // Next -> second image; prev -> wraps back to the first.
        await bob.click('#image-viewer-nav-next');
        await bob.waitForFunction(
            (name) => document.getElementById('image-viewer-img')?.alt === name,
            alt2,
            { timeout: 5000 }
        );

        await bob.click('#image-viewer-nav-prev');
        await bob.waitForFunction(
            (name) => document.getElementById('image-viewer-img')?.alt === name,
            alt1,
            { timeout: 5000 }
        );

        // Wrapping: from the first image, "prev" lands on the last one.
        await bob.click('#image-viewer-nav-prev');
        await bob.waitForFunction(
            (name) => document.getElementById('image-viewer-img')?.alt === name,
            alt2,
            { timeout: 5000 }
        );
        await closeViewer(bob);
    });

    await step('nav-keyboard', async () => {
        await openViewer(bob);
        assert.equal(await bob.locator('#image-viewer-img').getAttribute('alt'), alt1);

        await bob.keyboard.press('ArrowRight');
        await bob.waitForFunction(
            (name) => document.getElementById('image-viewer-img')?.alt === name,
            alt2,
            { timeout: 5000 }
        );

        await bob.keyboard.press('ArrowLeft');
        await bob.waitForFunction(
            (name) => document.getElementById('image-viewer-img')?.alt === name,
            alt1,
            { timeout: 5000 }
        );

        // Escape still closes the viewer while navigating.
        await bob.keyboard.press('Escape');
        await bob.waitForFunction(
            () => {
                const el = document.getElementById('image-viewer');
                return !el || !el.classList.contains('active');
            },
            null,
            { timeout: 5000 }
        );
    });

    await step('nav-zoom-kept', async () => {
        await openViewer(bob);

        // Zoom in on the first image…
        await bob.dblclick('#image-viewer-img');
        await waitForScale(bob, 1.75);

        // …navigate to the second image and the zoom level stays.
        await bob.click('#image-viewer-nav-next');
        await bob.waitForFunction(
            (name) => document.getElementById('image-viewer-img')?.alt === name,
            alt2,
            { timeout: 5000 }
        );
        await waitForScale(bob, 1.75);
        assert.equal(await imgScale(bob), 1.75, 'zoom survives navigation');

        await closeViewer(bob);
    });

    await step('nav-swipe', async () => {
        await openViewer(bob);
        assert.equal(await bob.locator('#image-viewer-img').getAttribute('alt'), alt1);

        // A horizontal drag on an unzoomed image is a swipe, not a pan:
        // dragging left moves to the next image.
        const box = await bob.locator('#image-viewer-img').boundingBox();
        assert.ok(box, 'the image has a bounding box');
        await bob.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await bob.mouse.down();
        await bob.mouse.move(box.x + box.width / 2 - 160, box.y + box.height / 2, { steps: 12 });
        await bob.mouse.up();

        await bob.waitForFunction(
            (name) => document.getElementById('image-viewer-img')?.alt === name,
            alt2,
            { timeout: 5000 }
        );

        // …and dragging right goes back.
        await bob.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await bob.mouse.down();
        await bob.mouse.move(box.x + box.width / 2 + 160, box.y + box.height / 2, { steps: 12 });
        await bob.mouse.up();

        await bob.waitForFunction(
            (name) => document.getElementById('image-viewer-img')?.alt === name,
            alt1,
            { timeout: 5000 }
        );
        await closeViewer(bob);
    });

    // ------------------------------------------------------------------
    // Thumbnail-strip window: at most 9 thumbnails visible at once on
    // desktop, 5 on phones (Telegram keeps its strip to a similar
    // window). Long conversations get a capped, scrollable strip with
    // the active thumb scrolled into it — and the FIRST thumb must stay
    // reachable on narrow viewports (plain `justify-content:center`
    // with overflow clips the start into an unreachable left overflow;
    // `safe center` is the guard). Conversations shorter than the cap
    // are covered by the nav-strip step (all thumbs, centered).
    // ------------------------------------------------------------------
    await step('thumb-window-cap', async () => {
        // Upload 8 more images so the conversation holds 10 — more than
        // either cap, so the window must kick in on both viewports.
        for (let i = 0; i < 8; i++) {
            await alice.setInputFiles('#dm-file-input', {
                name: `strip-${i}.png`,
                mimeType: 'image/png',
                buffer: solidPNG(64, 64, [i * 17 % 255, (i + 1) * 37 % 255, (i + 2) * 59 % 255]),
            });
            await alice.waitForSelector('#dm-attach-staging .attach-chip', { timeout: 10000 });
            await alice.click('[data-action="dm-send"]');
            await alice.waitForFunction(
                (n) => document.querySelectorAll('.chat-attachment-image img.loaded').length >= n,
                i + 3, { timeout: 20000 }
            );
        }
        await bob.waitForFunction(
            () => document.querySelectorAll('.chat-attachment-image img.loaded').length >= 10,
            null, { timeout: 20000 }
        );

        /** Strip metrics + the window width the cap expects for a
         *  given thumb size / gap / horizontal padding. */
        const windowMetrics = (page, limit, thumbW, gap, padding) =>
            page.evaluate(([limit, thumbW, gap, padding]) => {
                const strip = document.getElementById('image-viewer-thumbs');
                const thumbs = strip.querySelectorAll('.image-viewer-thumb');
                const stripRect = strip.getBoundingClientRect();
                const first = thumbs[0].getBoundingClientRect();
                return {
                    count: thumbs.length,
                    hidden: strip.hidden,
                    maxWidth: strip.style.maxWidth || '',
                    scrollWidth: strip.scrollWidth,
                    clientWidth: strip.clientWidth,
                    firstLeft: first.left,
                    stripLeft: stripRect.left,
                    stripWidth: stripRect.width,
                    innerWidth: window.innerWidth,
                    innerHeight: window.innerHeight,
                    stripBottom: stripRect.bottom,
                    firstTop: first.top,
                    firstBottom: first.bottom,
                    stripTop: stripRect.top,
                    scrollLeft: strip.scrollLeft,
                    expectMax: Math.ceil(limit * thumbW + (limit - 1) * gap + padding),
                };
            }, [limit, thumbW, gap, padding]);

        // --- Phone viewport (<=480px): cap of 5 thumbs — 44px each,
        // 6px gaps, 12px+12px horizontal padding. ---
        await bob.setViewportSize({ width: 390, height: 844 });
        await sleep(150);
        await openViewer(bob);

        const narrow = await windowMetrics(bob, 5, 44, 6, 24);
        assert.equal(narrow.hidden, false, 'the strip shows with 10 images');
        assert.equal(narrow.count, 10, 'all 10 images get a thumbnail');
        assert.ok(Math.abs(narrow.clientWidth - narrow.expectMax) <= 4,
            `the strip is capped to 5 thumbs wide (${narrow.clientWidth}px vs expected ${narrow.expectMax}px)`);
        assert.ok(narrow.scrollWidth > narrow.clientWidth,
            `10 thumbs overflow the 5-thumb window (${narrow.scrollWidth} > ${narrow.clientWidth})`);
        assert.ok(narrow.firstLeft >= narrow.stripLeft - 1,
            `the FIRST thumbnail is fully visible, not clipped into the unreachable left overflow ` +
            `(thumb left ${narrow.firstLeft.toFixed(1)} vs strip left ${narrow.stripLeft.toFixed(1)})`);
        assert.ok(narrow.firstTop >= narrow.stripTop - 1 && narrow.firstBottom <= narrow.stripBottom + 1,
            'the active thumbnail is inside the capped window');
        // The capped strip stays BOTTOM-CENTERED, not stuck to the left.
        assert.ok(Math.abs(narrow.stripLeft - (narrow.innerWidth - narrow.stripWidth) / 2) <= 4,
            `the capped strip is horizontally centered, not left-stuck ` +
            `(left ${narrow.stripLeft.toFixed(1)}px vs centered ` +
            `${((narrow.innerWidth - narrow.stripWidth) / 2).toFixed(1)}px)`);
        assert.ok(narrow.stripBottom >= narrow.innerHeight - 8,
            'the strip sits at the bottom of the screen');
        // The far end IS reachable: the capped strip still scrolls.
        await bob.evaluate(() => { document.getElementById('image-viewer-thumbs').scrollLeft = 999; });
        const scrolled = await bob.evaluate(() => document.getElementById('image-viewer-thumbs').scrollLeft);
        assert.ok(scrolled > 0, `the overflowing end is scrollable to (scrollLeft ${scrolled})`);

        // --- Desktop viewport: cap of 9 thumbs — 56px each, 8px gaps,
        // 20px+20px horizontal padding. ---
        await closeViewer(bob);
        await bob.setViewportSize({ width: 1280, height: 900 });
        await sleep(150);
        await openViewer(bob);

        const wide = await windowMetrics(bob, 9, 56, 8, 40);
        assert.ok(Math.abs(wide.clientWidth - wide.expectMax) <= 4,
            `the strip is capped to 9 thumbs wide (${wide.clientWidth}px vs expected ${wide.expectMax}px)`);
        assert.ok(wide.scrollWidth > wide.clientWidth,
            `10 thumbs overflow the 9-thumb window (${wide.scrollWidth} > ${wide.clientWidth})`);
        assert.ok(wide.firstLeft >= wide.stripLeft - 1,
            'the first thumbnail is fully visible on desktop too');
        // Same bottom-centering guarantee on desktop.
        assert.ok(Math.abs(wide.stripLeft - (wide.innerWidth - wide.stripWidth) / 2) <= 4,
            `the capped strip is horizontally centered on desktop ` +
            `(left ${wide.stripLeft.toFixed(1)}px vs centered ` +
            `${((wide.innerWidth - wide.stripWidth) / 2).toFixed(1)}px)`);
        assert.ok(wide.stripBottom >= wide.innerHeight - 8,
            'the strip sits at the bottom of the screen on desktop too');

        await closeViewer(bob);
    });

    // ------------------------------------------------------------------
    // Sequence grouping (Telegram-style): only CONSECUTIVE image
    // messages share a strip and a prev/next cycle. A non-image message
    // ends the run, so the images before and after a text break are
    // separate navigation contexts.
    // ------------------------------------------------------------------
    await step('nav-sequence-break', async () => {
        // A TEXT message splits the ten-image run from whatever comes
        // after it.
        await alice.fill('#dm-input', 'sequence break');
        await alice.click('[data-action="dm-send"]');
        await alice.waitForFunction(
            () => [...document.querySelectorAll('#dm-messages .chat-bubble')]
                .some((el) => el.textContent.trim() === 'sequence break'),
            null,
            { timeout: 20000 },
        );

        // One lone image AFTER the break.
        await alice.setInputFiles('#dm-file-input', {
            name: 'after-break.png',
            mimeType: 'image/png',
            buffer: solidPNG(64, 64, [200, 50, 50]),
        });
        await alice.waitForSelector('#dm-attach-staging .attach-chip', { timeout: 10000 });
        await alice.click('[data-action="dm-send"]');
        await bob.waitForFunction(
            () => [...document.querySelectorAll('#dm-messages .chat-attachment-image')]
                .some((el) => (el.dataset.filename || '').startsWith('after-break')),
            null,
            { timeout: 20000 },
        );

        const afterBreakName = await bob.evaluate(() => {
            const el = document.querySelector(
                '#dm-messages .chat-attachment-image[data-filename^="after-break"]'
            );
            return el ? el.dataset.filename : '';
        });
        assert.ok(afterBreakName, 'the after-break image rendered');

        // --- The lone after-break image is its own run: no strip, no
        //     arrows, nothing to navigate to. ---
        await bob.click('#dm-messages .chat-attachment-image[data-filename^="after-break"]');
        await bob.waitForSelector('#image-viewer.active', { timeout: 10000 });
        assert.equal(
            await bob.locator('#image-viewer-thumbs:not([hidden])').count(),
            0,
            'a run of one image hides the thumbnail strip'
        );
        assert.equal(
            await bob.locator('#image-viewer-nav-prev:visible').count(),
            0,
            'a run of one image hides prev'
        );
        assert.equal(
            await bob.locator('#image-viewer-nav-next:visible').count(),
            0,
            'a run of one image hides next'
        );
        await closeViewer(bob);

        // --- The run BEFORE the break keeps all ten images — and the
        //     after-break image is NOT among them. ---
        await bob.click('.chat-attachment-image'); // first image of the ten-image run
        await bob.waitForSelector('#image-viewer.active', { timeout: 10000 });

        const expectedNames = await bob.$$eval(
            '#dm-messages .chat-attachment-image',
            (els) => els.slice(0, 10).map((el) => el.dataset.filename),
        );
        const thumbNames = await bob.$$eval(
            '#image-viewer-thumbs .image-viewer-thumb',
            (els) => els.map((el) => el.getAttribute('aria-label')),
        );
        assert.equal(thumbNames.length, 10, 'the run holds exactly the ten pre-break images');
        assert.ok(!thumbNames.includes(afterBreakName),
            'the after-break image is NOT in the run');
        assert.deepEqual(thumbNames, expectedNames,
            'the run is the ten pre-break images, in conversation order');

        // --- Navigation stays inside the run: to the last thumb, then
        //     ArrowRight wraps WITHIN the run (back to its first image)
        //     instead of stepping over the text break. ---
        await bob.click('#image-viewer-thumbs .image-viewer-thumb:nth-child(10)');
        await bob.waitForFunction(
            (name) => document.getElementById('image-viewer-img')?.alt === name,
            expectedNames[9],
            { timeout: 5000 },
        );
        await bob.keyboard.press('ArrowRight');
        await bob.waitForFunction(
            (name) => document.getElementById('image-viewer-img')?.alt === name,
            expectedNames[0],
            { timeout: 5000 },
        );

        await closeViewer(bob);
    });

    await step('nav-animation', async () => {
        // The switch is a Telegram-style cross-slide: the outgoing
        // image slides out as a ghost clone while the incoming one
        // slides in. Both only arm while animations are ON — same
        // policy as every other motion surface (data-animations
        // attribute, forced to 0ms by prefers-reduced-motion).
        await bob.evaluate(async () => {
            const m = await import('/js/settings/theme.js');
            m.applyAnimationsEnabled(true, { persist: false });
        });

        await openViewer(bob);
        assert.equal(await bob.locator('#image-viewer-img').getAttribute('alt'), alt1);

        // Next: the outgoing image starts sliding out immediately...
        await bob.click('#image-viewer-nav-next');
        await bob.waitForFunction(
            () => {
                const g = document.querySelector('.image-viewer-switch-ghost');
                return g && g.classList.contains('img-exit-next') &&
                    getComputedStyle(g).animationName.includes('motion-img-exit') &&
                    parseFloat(getComputedStyle(g).animationDuration) > 0;
            },
            null, { timeout: 2000 },
        );

        // ...and the incoming image slides in from the right.
        await bob.waitForFunction(
            () => document.getElementById('image-viewer-img')
                ?.classList.contains('img-switch-next'),
            null, { timeout: 2000 },
        );
        const anim = await bob.evaluate(() => {
            const cs = getComputedStyle(document.getElementById('image-viewer-img'));
            return { name: cs.animationName, duration: cs.animationDuration };
        });
        assert.ok(anim.name.includes('motion-img-switch'),
            `the switch animation runs (${anim.name})`);
        assert.ok(parseFloat(anim.duration) > 0,
            `the switch animation has a duration (${anim.duration})`);

        // The animations end and clean up: the switch classes come off
        // and the ghost is gone; the image has switched.
        await bob.waitForFunction(
            () => !document.getElementById('image-viewer-img')
                ?.classList.contains('img-switch-next'),
            null, { timeout: 2000 },
        );
        await bob.waitForFunction(
            (name) => document.getElementById('image-viewer-img')?.alt === name,
            alt2, { timeout: 2000 },
        );
        await bob.waitForFunction(
            () => !document.querySelector('.image-viewer-switch-ghost'),
            null, { timeout: 2000 },
        );

        // Prev: the ghost exits to the right, the new image comes in
        // from the left.
        await bob.click('#image-viewer-nav-prev');
        await bob.waitForFunction(
            () => {
                const g = document.querySelector('.image-viewer-switch-ghost');
                return g && g.classList.contains('img-exit-prev');
            },
            null, { timeout: 2000 },
        );
        await bob.waitForFunction(
            () => document.getElementById('image-viewer-img')
                ?.classList.contains('img-switch-prev'),
            null, { timeout: 2000 },
        );
        await bob.waitForFunction(
            (name) => document.getElementById('image-viewer-img')?.alt === name,
            alt1, { timeout: 2000 },
        );
        await bob.waitForFunction(
            () => !document.querySelector('.image-viewer-switch-ghost'),
            null, { timeout: 2000 },
        );

        // Zoomed in: the inline transform owns translate/scale, so a
        // sliding keyframe would stomp on it — fade only, and no ghost.
        await bob.dblclick('#image-viewer-img');
        await waitForScale(bob, 1.75);
        await bob.click('#image-viewer-nav-next');
        await bob.waitForFunction(
            () => document.getElementById('image-viewer-img')
                ?.classList.contains('img-switch-fade'),
            null, { timeout: 2000 },
        );
        await sleep(400); // past the ghost's lifetime, if one were armed
        const ghostZoomed = await bob.evaluate(
            () => !!document.querySelector('.image-viewer-switch-ghost'),
        );
        assert.equal(ghostZoomed, false,
            'zoomed switches do not slide a ghost (fade only)');

        // Animations OFF: nothing is armed at all — the switch still
        // happens, just without any animation.
        await bob.evaluate(async () => {
            const m = await import('/js/settings/theme.js');
            m.applyAnimationsEnabled(false, { persist: false });
        });
        await bob.click('#image-viewer-nav-prev');
        await bob.waitForFunction(
            (name) => document.getElementById('image-viewer-img')?.alt === name,
            alt1, { timeout: 2000 },
        );
        await sleep(250); // past any armed animation's lifetime
        const armed = await bob.evaluate(
            () => document.getElementById('image-viewer-img')?.classList.contains('img-switch-fade') ||
                document.getElementById('image-viewer-img')?.classList.contains('img-switch-next') ||
                document.getElementById('image-viewer-img')?.classList.contains('img-switch-prev') ||
                !!document.querySelector('.image-viewer-switch-ghost'),
        );
        assert.equal(armed, false,
            'with animations off, no switch animation or ghost is armed');

        await closeViewer(bob);
    });

    await step('nav-unavailable', async () => {
        // Revoke the SECOND image's blob URL BEFORE opening the viewer:
        // the chat <img> keeps displaying its decoded bitmap, but the
        // viewer can no longer fetch it — the same state a deleted
        // attachment leaves behind.
        await bob.evaluate((name) => {
            const el = document.querySelector(
                `#dm-messages .chat-attachment-image[data-filename="${name}"]`
            );
            const url = el && el.dataset.blobUrl;
            if (url) URL.revokeObjectURL(url);
        }, alt2);

        // Open on the FIRST image (still valid), then navigate to the
        // revoked one: the viewer shows the unavailable state instead
        // of a broken-image glyph, and the strip marks that thumb too.
        await openViewer(bob);
        assert.equal(
            await bob.locator('#image-viewer-img').getAttribute('alt'),
            alt1,
            'the first image opens fine'
        );

        await bob.click('#image-viewer-nav-next');
        await bob.waitForSelector('.image-viewer-unavailable:not([hidden])', { timeout: 5000 });
        assert.equal(
            await bob.locator('#image-viewer-img').getAttribute('src'),
            null,
            'the viewer does not show a broken image src'
        );
        const unavail = bob.locator('#image-viewer-thumbs .image-viewer-thumb.unavailable');
        await unavail.waitFor({ timeout: 5000 });
        await unavail.locator('img').waitFor({ state: 'detached', timeout: 5000 });
        await shot(bob, 'image-viewer-unavailable');

        // Navigation still works from the unavailable state.
        await bob.click('#image-viewer-nav-prev');
        await bob.waitForFunction(
            (name) => document.getElementById('image-viewer-img')?.alt === name,
            alt1,
            { timeout: 5000 }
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
        // First row is the pinned Saved messages entry (R6.7) — open
        // alice's DM by peer name instead.
        await touch.locator('#dm-conv-list .dm-conv', { hasText: 'alice' }).first().click();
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