// tests/ui/text-card-expand.playwright.mjs
//
// Regression tests for the "Show all" card-expand scroll (issue 2):
// expanding a long-message card must scroll the chat scroller so the
// card's expanded bottom edge is visible without manual scrolling.
// Measuring/scrolling against the mid-animation geometry scrolled
// short of the target and left the expanded part below the fold, and
// waiting for the transition to settle first left a visible pause
// before the scroll started — the reveal scroll now TRACKS the
// expansion frame by frame: it starts with the first growth frame,
// animates through intermediate positions, and lands exactly on
// target. It also must NOT yank a reader who has scrolled away back
// down to the card.
//
//   expand-with-animations — Animations ON (--motion-base > 0): scroll
//     to the bottom, click "Show all" on the last message; the reveal
//     scroll ANIMATES through intermediate positions (not a jump cut),
//     the expanded card's bottom edge ends up visible, and the body
//     scrolls inside the 40vh cap.
//   expand-no-animation — the shipped default (Animations off,
//     --motion-base: 0ms): no transition and no smooth scroll — the
//     bottom edge is visible immediately after the click.
//   expand-when-scrolled-away — a reader positioned mid-thread (card
//     partially visible, bottom cut off only after expansion) is NOT
//     scrolled when the card expands.
//
// A GROUP is used: a >600-char message renders as this exact card in
// the group thread, with the full text present immediately (the DM
// attachment pipeline would route long text through attachment staging,
// which needs the peer's identity key — unrelated to this issue).
//
// The thread is seeded until it genuinely overflows its viewport: a
// handful of one-line seeds plus one collapsed card fits inside a
// 900px window, and without overflow there is nothing to scroll.
//
//   node --env-file=tests/test.env tests/ui/text-card-expand.playwright.mjs

import assert from 'node:assert/strict';
import {
    startRealApp, launch, registerUser, signIn,
    openGroupByName, createGroupViaApi, addGroupMembersViaApi,
    listUsersViaApi, tokenFromPage, refreshGroupList,
    step, failures, log, sleep,
} from './_helpers.mjs';

let server = null, io = null, browser = null;

/** ~990 chars / 28 lines: above LONG_MESSAGE_THRESHOLD (renders as a
 *  card with no .chat-bubble) and under the group content cap. */
const LONG_TEXT = Array.from(
    { length: 28 },
    (_, i) => `Line ${i + 1} of the long message filler text for cards.`
).join('\n');

/**
 * Seed short messages until the thread scrolls. A fixed seed count is
 * not enough: row heights vary (joined-message rows are shorter) and
 * the container height depends on the viewport, so overflow is
 * measured, not assumed.
 */
async function seedUntilOverflow(page, minOverflow = 260) {
    for (let i = 0; i < 40; i++) {
        await page.fill('#group-input', `seed message number ${i + 1} for scroll room`);
        await page.press('#group-input', 'Enter');
        await page.waitForFunction(
            (t) => [...document.querySelectorAll('#group-messages .chat-bubble')]
                .some((e) => e.textContent.trim() === t),
            `seed message number ${i + 1} for scroll room`, { timeout: 25000 },
        );
        const overflow = await page.evaluate(
            () => {
                const c = document.querySelector('#group-messages');
                return c.scrollHeight - c.clientHeight;
            });
        if (overflow >= minOverflow) return overflow;
    }
    throw new Error('could not seed the thread until it overflowed');
}

/**
 * Send a message long enough to render as a .chat-text-card and wait
 * for the NEW card (one more than before) plus the pending-send row to
 * clear. The settle sleep matters: the send's echo pins the scroll to
 * the bottom on a double-rAF AFTER the pending row is removed, so
 * reading the scroll position immediately races that pin.
 */
async function sendAndAwaitCard(page, text) {
    const before = await page.$$eval('#group-messages .chat-text-card',
        (els) => els.length);
    await page.fill('#group-input', text);
    await page.press('#group-input', 'Enter');
    await page.waitForFunction(
        ([t, n]) =>
            [...document.querySelectorAll('#group-messages .chat-text-card')].length > n &&
            [...document.querySelectorAll('#group-messages .chat-text-card-body')]
                .some((e) => e.textContent === t),
        [text, before], { timeout: 25000 },
    );
    await page.waitForFunction(
        () => !document.querySelector('#group-messages .chat-msg.pending-send'),
        null, { timeout: 25000 },
    );
    // Let the echo's pin-to-bottom (double requestAnimationFrame) land
    // before any scroll-position assertion is made.
    await sleep(250);
}

/**
 * Enable animations the same way the settings UI does: the toggle calls
 * applyAnimationsEnabled(true), which sets html[data-animations="on"]
 * live (--motion-base becomes 220ms * scale). A page reload is
 * deliberately NOT used: it would land on the E2EE unlock screen.
 */
async function enableAnimations(page) {
    const result = await page.evaluate(async () => {
        const m = await import('/js/settings/theme.js');
        m.applyAnimationsEnabled(true, { persist: false });
        const value = getComputedStyle(document.documentElement)
            .getPropertyValue('--motion-base').trim();
        return {
            attr: document.documentElement.getAttribute('data-animations'),
            value,
            parsed: parseFloat(value.match(/([\d.]+)\s*ms/)?.[1] ?? 'NaN'),
        };
    });
    assert.equal(result.attr, 'on', `data-animations is set (${result.attr})`);
    assert.ok(result.parsed > 0,
        `Animations on: --motion-base is "${result.value}" (must resolve to > 0ms)`);
}

/** Assert the collapsed card: clamped body, "Show all" toggle. */
async function assertCollapsed(page, card) {
    assert.ok(!(await card.evaluate((el) => el.classList.contains('is-expanded'))),
        'the card starts collapsed');
    assert.equal(await card.locator('.chat-text-card-toggle').textContent(), 'Show all');
    assert.equal(await card.locator('.chat-text-card-toggle').getAttribute('aria-expanded'), 'false');
    const metrics = await card.locator('.chat-text-card-body').evaluate((el) => ({
        sh: el.scrollHeight, ch: el.clientHeight,
    }));
    assert.ok(metrics.sh > metrics.ch,
        `collapsed body is clamped (${metrics.sh} > ${metrics.ch})`);
}

/** Assert the expanded card: 40vh cap, body scrolls inside, bottom edge visible. */
async function assertExpandedVisible(page, card) {
    const metrics = await page.evaluate(() => {
        const el = document.querySelector('#group-messages .chat-text-card.is-expanded .chat-text-card-body');
        if (!el) return null;
        const cont = el.closest('.chat-messages');
        const cardEl = el.closest('.chat-text-card');
        return {
            maxH: parseFloat(getComputedStyle(el).maxHeight) || 0,
            viewportH: window.innerHeight,
            sh: el.scrollHeight,
            ch: el.clientHeight,
            cardBottom: cardEl.getBoundingClientRect().bottom,
            contBottom: cont.getBoundingClientRect().bottom,
            scrollTop: cont.scrollTop,
        };
    });
    assert.ok(metrics, 'the expanded card exists');
    assert.ok(Math.abs(metrics.maxH - metrics.viewportH * 0.4) < 2,
        `expanded body max-height is 40vh (got ${metrics.maxH}px, expected ~${Math.round(metrics.viewportH * 0.4)}px)`);
    assert.ok(metrics.sh > metrics.ch,
        'the expanded body scrolls inside the card (content exceeds the 40vh cap)');
    assert.ok(metrics.cardBottom <= metrics.contBottom + 4,
        `the expanded card's bottom edge is visible (card bottom ${metrics.cardBottom.toFixed(1)} > container bottom ${metrics.contBottom.toFixed(1)})`);
}

async function main() {
    browser = await launch();
    const app = await startRealApp();
    server = app.server;
    io = app.io;
    const origin = app.origin;

    for (const u of ['alice', 'bob']) await registerUser(origin, u);
    const B = (await signIn(origin, 'bob')).page;
    const A = (await signIn(origin, 'alice')).page;
    await A.setViewportSize({ width: 1280, height: 900 });
    await B.setViewportSize({ width: 1280, height: 900 });

    const token = await tokenFromPage(A);
    const users = await listUsersViaApi(origin, token);
    const group = await createGroupViaApi(origin, token, 'CardTest');
    await addGroupMembersViaApi(origin, token, group.id,
        users.find((u) => u.username === 'bob').id);
    await refreshGroupList(A);
    await refreshGroupList(B);
    await openGroupByName(A, 'CardTest');
    await openGroupByName(B, 'CardTest');
    await sleep(500); // let the KDM exchange settle

    // ------------------------------------------------------------------
    // Step 1: Animations ON — the reveal scroll animates (tracking the
    // expansion frame by frame, not waiting for it and then jumping).
    // ------------------------------------------------------------------
    await step('expand-with-animations', async () => {
        await enableAnimations(A);
        await A.emulateMedia({ reducedMotion: 'no-preference' });

        await seedUntilOverflow(A);
        await sendAndAwaitCard(A, LONG_TEXT);

        const card = A.locator('#group-messages .chat-text-card').last();
        await assertCollapsed(A, card);

        // Scroll to the bottom so the near-bottom guard (within 80px) holds.
        await A.evaluate(() => {
            const c = document.querySelector('#group-messages');
            c.scrollTop = c.scrollHeight;
        });
        await sleep(150);
        const scrollTopBefore = await A.evaluate(
            () => document.querySelector('#group-messages').scrollTop);
        assert.ok(scrollTopBefore > 0,
            'the seeded thread scrolls (the guard has something to guard)');

        await card.locator('.chat-text-card-toggle').click();

        // Sample the container's scroll position every frame for 1.2s:
        // with animations ON the reveal scroll is smooth, so the
        // samples must show intermediate positions, not a jump.
        await A.evaluate(() => {
            window.__scrollSamples = [];
            const c = document.querySelector('#group-messages');
            const t0 = performance.now();
            const sample = () => {
                window.__scrollSamples.push(Math.round(c.scrollTop));
                if (performance.now() - t0 < 1200) {
                    requestAnimationFrame(sample);
                }
            };
            requestAnimationFrame(sample);
        });

        await A.waitForFunction(
            () => !!document.querySelector('#group-messages .chat-text-card.is-expanded'),
            null, { timeout: 10000 },
        );

        // The reveal scroll rides the max-height transition and lands
        // when it ends; wait that out.
        await A.waitForFunction(() => {
            const el = document.querySelector(
                '#group-messages .chat-text-card.is-expanded .chat-text-card-body');
            if (!el) return false;
            return !el.getAnimations().some(
                (a) => a.transitionProperty === 'max-height' && a.playState === 'running');
        }, null, { timeout: 3000 });

        // …and the scroll has to land the card inside the view.
        await A.waitForFunction(() => {
            const c = document.querySelector('#group-messages');
            const el = c.querySelector('.chat-text-card.is-expanded .chat-text-card-body');
            if (!el) return false;
            const cardEl = el.closest('.chat-text-card');
            return cardEl.getBoundingClientRect().bottom <=
                c.getBoundingClientRect().bottom + 4;
        }, null, { timeout: 3000 });

        const samples = await A.evaluate(() => window.__scrollSamples);
        const distinct = new Set(samples).size;
        assert.ok(distinct >= 3,
            `the reveal scroll animates through intermediate positions (${distinct} distinct scrollTop values over 1.2s)`);

        await assertExpandedVisible(A, card);
        const scrollTopAfter = await A.evaluate(
            () => document.querySelector('#group-messages').scrollTop);
        assert.ok(scrollTopAfter > scrollTopBefore,
            `the container scrolled to reveal the expanded card (${scrollTopBefore} -> ${scrollTopAfter})`);
        assert.equal(await card.locator('.chat-text-card-toggle').textContent(), 'Show less');
        assert.equal(await card.locator('.chat-text-card-toggle').getAttribute('aria-expanded'), 'true');

        // The transition really ran: the body's computed transition is
        // not instant (animations are on, reduced-motion is off).
        const dur = await card.locator('.chat-text-card-body').evaluate(
            (el) => parseFloat(getComputedStyle(el).transitionDuration) || 0);
        assert.ok(dur > 0, `the expand transition is not instant (${dur}s)`);

        // Collapse restores the collapsed clamp.
        await card.locator('.chat-text-card-toggle').click();
        await sleep(400);
        await assertCollapsed(A, card);
    });

    // ------------------------------------------------------------------
    // Step 2: Animations OFF (the shipped default) — expansion is
    // instant and the bottom edge is visible with no transition involved.
    // ------------------------------------------------------------------
    await step('expand-no-animation', async () => {
        const motionBase = await B.evaluate(
            () => getComputedStyle(document.documentElement).getPropertyValue('--motion-base').trim());
        assert.equal(parseFloat(motionBase), 0,
            `Animations off by default: --motion-base is "${motionBase}" (0ms)`);

        await seedUntilOverflow(B);
        await sendAndAwaitCard(B, LONG_TEXT);

        const card = B.locator('#group-messages .chat-text-card').last();
        await assertCollapsed(B, card);
        await B.evaluate(() => {
            const c = document.querySelector('#group-messages');
            c.scrollTop = c.scrollHeight;
        });
        await sleep(150);
        const scrollBefore = await B.evaluate(
            () => document.querySelector('#group-messages').scrollTop);
        assert.ok(scrollBefore > 0, 'the seeded thread scrolls');

        // No transition runs and no smooth scroll: the reveal must be
        // instant. Sample scrollTop every frame for 1.2s — an animated
        // scroll would show intermediate positions; an instant one
        // shows at most the before/after pair.
        await B.evaluate(() => {
            window.__scrollSamples = [];
            const c = document.querySelector('#group-messages');
            const t0 = performance.now();
            const sample = () => {
                window.__scrollSamples.push(Math.round(c.scrollTop));
                if (performance.now() - t0 < 1200) {
                    requestAnimationFrame(sample);
                }
            };
            requestAnimationFrame(sample);
        });

        await card.locator('.chat-text-card-toggle').click();

        // No transition runs: the scroll is applied in the same frame.
        const running = await B.evaluate(() => {
            const el = document.querySelector('#group-messages .chat-text-card.is-expanded .chat-text-card-body');
            return el && el.getAnimations()
                .filter((a) => a.transitionProperty === 'max-height' && a.playState === 'running')
                .length;
        });
        assert.equal(running, 0, 'no max-height transition runs with animations off');

        // …and the card must be fully visible almost immediately.
        await B.waitForFunction(() => {
            const c = document.querySelector('#group-messages');
            const el = c.querySelector('.chat-text-card.is-expanded .chat-text-card-body');
            if (!el) return false;
            const cardEl = el.closest('.chat-text-card');
            return cardEl.getBoundingClientRect().bottom <=
                c.getBoundingClientRect().bottom + 4;
        }, null, { timeout: 300 });
        await sleep(1250); // let the sampler finish

        const samples = await B.evaluate(() => window.__scrollSamples);
        const distinct = new Set(samples).size;
        assert.ok(distinct <= 2,
            `the reveal scroll is instant, not animated (${distinct} distinct scrollTop values)`);

        await assertExpandedVisible(B, card);
        const scrollAfter = await B.evaluate(
            () => document.querySelector('#group-messages').scrollTop);
        assert.ok(scrollAfter > scrollBefore,
            `the container scrolled to reveal the expanded card (${scrollBefore} -> ${scrollAfter})`);
    });

    // ------------------------------------------------------------------
    // Step 3: Scrolled away — expanding must not scroll the thread.
    // ------------------------------------------------------------------
    await step('expand-when-scrolled-away', async () => {
        await seedUntilOverflow(A);
        await sendAndAwaitCard(A, LONG_TEXT);

        const card = A.locator('#group-messages .chat-text-card').last();
        await assertCollapsed(A, card);

        // The card is the LAST message, so "scrolled away" means being
        // 120px short of the bottom: the card stays partially visible
        // (its top is mid-viewport) but the reader is beyond the 80px
        // near-bottom guard — and the expansion will overflow the
        // viewport bottom, so a guard-less implementation would scroll.
        await A.evaluate(() => {
            const c = document.querySelector('#group-messages');
            c.scrollTop = c.scrollHeight - c.clientHeight - 120;
        });
        await sleep(200);

        const before = await A.evaluate(() => {
            const c = document.querySelector('#group-messages');
            const cards = c.querySelectorAll('.chat-text-card');
            const el = cards[cards.length - 1];
            return {
                scrollTop: c.scrollTop,
                distanceFromBottom: c.scrollHeight - c.scrollTop - c.clientHeight,
                cardVisibleTop: el.getBoundingClientRect().top - c.getBoundingClientRect().top,
                contHeight: c.clientHeight,
            };
        });
        assert.ok(before.distanceFromBottom > 80,
            `the reader is scrolled away from the bottom (distance ${before.distanceFromBottom.toFixed(0)}px)`);
        assert.ok(before.cardVisibleTop > 0 && before.cardVisibleTop < before.contHeight,
            `the card is still partially visible (top at ${before.cardVisibleTop.toFixed(0)}px)`);

        await card.locator('.chat-text-card-toggle').click({ force: true });
        await sleep(700); // past the transition settle window

        const after = await A.evaluate(() => {
            const c = document.querySelector('#group-messages');
            const expanded = c.querySelector('.chat-text-card.is-expanded');
            return {
                scrollTop: c.scrollTop,
                expanded: !!expanded,
                cardBottom: expanded ? expanded.getBoundingClientRect().bottom - c.getBoundingClientRect().top : null,
                contHeight: c.clientHeight,
            };
        });
        assert.ok(after.expanded, 'the card still expanded');
        assert.ok(Math.abs(after.scrollTop - before.scrollTop) <= 2,
            `a scrolled-away reader is not scrolled when the card expands (scrollTop ${before.scrollTop.toFixed(1)} -> ${after.scrollTop.toFixed(1)})`);
        // The expanded card's bottom really IS below the fold — proving
        // the guard skipped a scroll that would otherwise be needed.
        assert.ok(after.cardBottom > after.contHeight,
            `the expanded card stays below the fold for the scrolled-away reader (bottom ${after.cardBottom.toFixed(1)} vs ${after.contHeight}px viewport)`);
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
log('ALL PASSED. Screenshots in', 'text-card-expand');
process.exit(0);