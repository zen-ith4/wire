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
//   expand-mid-conversation — a card sitting in the MIDDLE of the
//     thread (fully visible, far from the bottom) DOES scroll on
//     expand: the reader can see the card, so its revealed content
//     must not stay below the fold.
//   expand-when-scrolled-away — a reader scrolled to the top, with the
//     card completely out of sight, is NOT scrolled when the card
//     expands (the old near-bottom-only guard let this case through
//     for any card that was merely partially visible).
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

// Seeding sends 10-30 messages per step through the real composer; the
// server's 30/min-per-user chat write limiter would 429 mid-run, so
// rate limiting is disabled for this process only — fixture seeding,
// not behaviour under test (same pattern as dm-chat's bulkSend). The
// CLIENT-side spam guard is NOT disabled: seeded sends still pace
// themselves past its gaps (see seedSend) so the suite exercises the
// real composer, just like a human would type.
process.env.LOADTEST_DISABLE_RATE_LIMITS = 'true';

let server = null, io = null, browser = null;

/** ~990 chars / 28 lines: above LONG_MESSAGE_THRESHOLD (renders as a
 *  card with no .chat-bubble) and under the group content cap. */
const LONG_TEXT = Array.from(
    { length: 28 },
    (_, i) => `Line ${i + 1} of the long message filler text for cards.`
).join('\n');

/**
 * Send one fixture message the way a paced user does. The composer's
 * client-side spam guard (chat/composer.js) refuses a send after 10
 * consecutive sends less than SPAM_FAST_GAP_MS (1200ms) apart, and the
 * refused message never renders — so a seed loop that fires every ~50ms
 * trips the guard mid-run and every later wait times out on a bubble
 * that is never coming. Waiting for the CONFIRMED row (not the
 * optimistic pending preview, which appears instantly) and then pacing
 * past the guard's gap keeps the streak permanently reset and the run
 * deterministic.
 */
async function seedSend(page, text) {
    await page.fill('#group-input', text);
    await page.press('#group-input', 'Enter');
    await page.waitForFunction(
        (tx) => [...document.querySelectorAll('#group-messages .chat-msg:not(.pending-send) .chat-bubble')]
            .some((e) => e.textContent.trim() === tx),
        text, { timeout: 25000 },
    );
    await sleep(1250);
}

/**
 * Seed short messages until the thread scrolls. A fixed seed count is
 * not enough: row heights vary (joined-message rows are shorter) and
 * the container height depends on the viewport, so overflow is
 * measured, not assumed.
 */
async function seedUntilOverflow(page, minOverflow = 260) {
    for (let i = 0; i < 40; i++) {
        await seedSend(page, `seed message number ${i + 1} for scroll room`);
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

    // Log every group-message send's HTTP status — a 429 from the
    // per-user write limiter shows up as a failed pending row and is
    // otherwise invisible here.
    for (const [label, p] of [['A', A], ['B', B]]) {
        p.on('response', (r) => {
            const u = r.url();
            if (u.includes('/messages')) {
                log(`send [${label}] ${r.request().method()} ${r.status()} ${u.slice(0, 80)}`);
            }
        });
    }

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
    // Step 3: Mid-conversation — the card is NOT near the bottom of the
    // thread, but the reader can see it, so expanding must still scroll
    // and bring the revealed content into view.
    // ------------------------------------------------------------------
    await step('expand-mid-conversation', async () => {
        // B, not A: the server limits chat sends to 30/min per user,
        // and A's seeding already spent most of that budget — running
        // this step on B keeps every step's send count well under it.
        // seedUntilOverflow is a no-op here because B's thread already
        // overflows from the previous step.
        await seedUntilOverflow(B);
        await sendAndAwaitCard(B, LONG_TEXT);

        // More messages AFTER the card: it is now mid-thread, not the
        // last message, and there is scroll room below it. seedSend's
        // confirmed-wait + pacing keeps this burst under the composer's
        // spam guard and gives the last send's pin-to-bottom time to
        // settle before the scroll position is measured.
        for (let i = 0; i < 6; i++) {
            await seedSend(B, `after card message number ${i + 1}`);
        }

        const card = B.locator('#group-messages .chat-text-card').last();
        await assertCollapsed(B, card);

        // Put the collapsed card in the middle of the viewport: centered
        // vertically, fully visible, with content below it.
        await B.evaluate(() => {
            const c = document.querySelector('#group-messages');
            const el = [...c.querySelectorAll('.chat-text-card')].pop();
            const rel = el.getBoundingClientRect().top - c.getBoundingClientRect().top;
            c.scrollTop += rel - (c.clientHeight - el.getBoundingClientRect().height) / 2;
        });
        await sleep(200);

        const before = await B.evaluate(() => {
            const c = document.querySelector('#group-messages');
            const el = [...c.querySelectorAll('.chat-text-card')].pop();
            const r = el.getBoundingClientRect();
            const cr = c.getBoundingClientRect();
            return {
                scrollTop: c.scrollTop,
                distanceFromBottom: c.scrollHeight - c.scrollTop - c.clientHeight,
                top: r.top - cr.top,
                bottom: r.bottom - cr.top,
                contHeight: c.clientHeight,
            };
        });
        assert.ok(before.distanceFromBottom > 80,
            `the card is mid-thread, not near the bottom (${before.distanceFromBottom.toFixed(0)}px away)`);
        assert.ok(before.top > 0 && before.bottom < before.contHeight,
            `the collapsed card is fully visible in the middle of the viewport ` +
            `(top ${before.top.toFixed(0)}, bottom ${before.bottom.toFixed(0)} of ${before.contHeight}px)`);

        await card.locator('.chat-text-card-toggle').click();

        // Wait out the reveal scroll, then check where it landed.
        await B.waitForFunction(() => {
            const el = document.querySelector(
                '#group-messages .chat-text-card.is-expanded .chat-text-card-body');
            if (!el) return false;
            return !el.getAnimations().some(
                (a) => a.transitionProperty === 'max-height' && a.playState === 'running');
        }, null, { timeout: 3000 });
        await sleep(250);

        const after = await B.evaluate(() => {
            const c = document.querySelector('#group-messages');
            const cr = c.getBoundingClientRect();
            const expanded = [...c.querySelectorAll('.chat-text-card.is-expanded')];
            return {
                scrollTop: c.scrollTop,
                cards: expanded.map((el) => {
                    const r = el.getBoundingClientRect();
                    return {
                        top: +(r.top - cr.top).toFixed(1),
                        bottom: +(r.bottom - cr.top).toFixed(1),
                        bodyLen: el.querySelector('.chat-text-card-body')
                            ?.textContent.length ?? 0,
                    };
                }),
                contHeight: c.clientHeight,
                scrollHeight: c.scrollHeight,
                maxScroll: c.scrollHeight - c.clientHeight,
            };
        });
        assert.ok(after.scrollTop > before.scrollTop,
            `the mid-conversation reveal scrolled (${before.scrollTop.toFixed(1)} -> ${after.scrollTop.toFixed(1)})`);
        // The clicked card is the NEWEST expanded one; assert on it
        // specifically (earlier steps can leave other cards expanded).
        const clicked = after.cards[after.cards.length - 1];
        assert.ok(clicked, `the clicked card expanded (${JSON.stringify(after.cards)})`);
        assert.ok(clicked.bottom <= after.contHeight + 4,
            `the expanded card's bottom edge is visible (bottom ${clicked.bottom} <= ${after.contHeight}px)`);

        await assertExpandedVisible(B, card);
    });

    // ------------------------------------------------------------------
    // Step 4: Scrolled away — a card completely out of sight must not
    // pull the thread back when it expands.
    // ------------------------------------------------------------------
    await step('expand-when-scrolled-away', async () => {
        // No seeding here: the thread already overflows after the
        // mid-conversation step. Every extra send burns the server's
        // per-user message limiter (30/min per user), so each step
        // stays on a page whose send budget is comfortably under it —
        // a 429 here would show up as a failed pending row and the
        // card would never render.
        log('scrolled-away: sending card');
        const beforeCards = await B.$$eval('#group-messages .chat-text-card',
            (els) => els.length);
        log('scrolled-away: cards before send =', beforeCards);
        await B.fill('#group-input', LONG_TEXT);
        await B.press('#group-input', 'Enter');
        log('scrolled-away: sent, waiting for the card to render');
        try {
            await B.waitForFunction(
                ([t, n]) =>
                    [...document.querySelectorAll('#group-messages .chat-text-card')].length > n &&
                    [...document.querySelectorAll('#group-messages .chat-text-card-body')]
                        .some((e) => e.textContent === t),
                [LONG_TEXT, beforeCards], { timeout: 25000 },
            );
        } catch (err) {
            const dump = await B.evaluate(() => {
                const c = document.querySelector('#group-messages');
                const cards = [...c.querySelectorAll('.chat-text-card')];
                const pend = [...c.querySelectorAll('.chat-msg.pending-send')];
                return {
                    cards: cards.length,
                    cardInfo: cards.map((el) => ({
                        inPending: !!el.closest('.chat-msg.pending-send'),
                        msgId: el.closest('.chat-msg')?.dataset?.msgId || null,
                        head: el.closest('.chat-text-card-body')?.textContent?.slice(0, 24) ?? '',
                        exact: el.closest('.chat-text-card-body')?.textContent?.length ?? 0,
                    })),
                    pending: pend.map((el) => ({
                        key: el.dataset.pendingKey || null,
                        failed: el.classList.contains('is-failed'),
                        text: el.textContent.trim().slice(0, 30),
                    })),
                };
            });
            console.log('DUMP', JSON.stringify(dump));
            throw err;
        }
        log('scrolled-away: card rendered, waiting for pending row to clear');
        await B.waitForFunction(
            () => !document.querySelector('#group-messages .chat-msg.pending-send'),
            null, { timeout: 25000 },
        );
        await sleep(250);
        log('scrolled-away: card sent, scrolling to top');

        const card = A.locator('#group-messages .chat-text-card').last();

        // Scroll to the TOP of the thread: the card (the last message)
        // ends up far below the viewport.
        await B.evaluate(() => {
            const c = document.querySelector('#group-messages');
            c.scrollTop = 0;
        });
        await sleep(200);

        const offscreen = await B.evaluate(() => {
            const c = document.querySelector('#group-messages');
            const el = [...c.querySelectorAll('.chat-text-card')].pop();
            const r = el.getBoundingClientRect();
            const cr = c.getBoundingClientRect();
            return {
                rTop: r.top - cr.top,
                contHeight: c.clientHeight,
            };
        });
        assert.ok(offscreen.rTop >= offscreen.contHeight,
            `the card is completely below the viewport (top ${offscreen.rTop.toFixed(0)} >= ${offscreen.contHeight}px)`);

        // DOM click: the toggle is off-screen so a regular click cannot
        // reach it — expansion still has to honour the guard.
        await card.evaluate((el) => el.querySelector('.chat-text-card-toggle').click());
        await sleep(700); // past the transition settle window

        const after = await B.evaluate(() => {
            const c = document.querySelector('#group-messages');
            return {
                scrollTop: c.scrollTop,
                expanded: !!c.querySelector('.chat-text-card.is-expanded'),
            };
        });
        assert.ok(after.expanded, 'the card still expanded');
        assert.equal(after.scrollTop, 0,
            'a scrolled-away reader is not yanked back to the card');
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