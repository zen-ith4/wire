// tests/ui/composer-spam.playwright.mjs
//
// Regression tests for word-by-word spam in the composer:
//
//   1. Pending rows never accumulate. Before, a send that collided with
//      an in-flight one of the SAME text was dropped while the typed
//      text stayed in the input, so every later send snapshotted the
//      whole accumulated string (w, ww, www, ...) into its pending row.
//      Every send now snapshots exactly what was typed for it, and a
//      refused trigger drops its fragment instead of leaving it in the
//      box to merge into the next send.
//
//   2. A sub-second Enter cadence is limited client-side: six
//      consecutive sends less than 1.2s apart — or four text sends
//      still in flight at once — start a ~1s cooldown that shows
//      "You're sending messages too quickly!" — while a normal 2-3s
//      cadence and bursts of up to three concurrent sends are never
//      affected.
//
//   CHROMIUM_DIR=/usr/lib/node_modules/playwright PW_USE_BUNDLED=1 \
//     node --env-file=tests/test.env tests/ui/composer-spam.playwright.mjs

import assert from 'node:assert/strict';
import {
    startRealApp, launch, signIn, registerUser, resetRegisterRateLimit,
    openMessagesTab, startDmFromPicker, sleep, step, failures, log,
} from './_helpers.mjs';

let browser = null, server = null, io = null, origin = '';

async function main() {
    browser = await launch();
    ({ origin, server, io } = await startRealApp());
    resetRegisterRateLimit();
    await registerUser(origin, 'alice');
    await registerUser(origin, 'bob');

    const alice = (await signIn(origin, 'alice')).page;
    // Bob's page only needs to CONNECT: his boot uploads his identity
    // key, without which every DM encrypt from alice 404s.
    await signIn(origin, 'bob').then((r) => r.page);

    await openMessagesTab(alice);
    await startDmFromPicker(alice, 'bob');
    await alice.waitForSelector('.dm-layout.showing-thread #dm-input', { timeout: 20000 });

    // Bad internet: every DM send takes 2s to answer, so in-flight
    // sends overlap and the guard is exercised under real latency.
    await alice.route('**/api/dm/**', async (route) => {
        const req = route.request();
        if (req.method() === 'POST' && req.url().endsWith('/api/dm/messages')) {
            await sleep(2000);
        }
        await route.continue();
    });

    await step('burst-limited', async () => {
        await alice.click('#dm-input'); // keyboard input needs focus

        let sawToast = false;

        // Word-by-word spam: type 'w', Enter, repeat. The guard trips
        // at 10 fast/in-flight sends (SPAM_MAX_FAST / SPAM_MAX_INFLIGHT),
        // so the burst needs 11 attempts to see the toast.
        for (let i = 0; i < 11; i++) {
            await alice.keyboard.press('w');
            await sleep(300);
            await alice.keyboard.press('Enter');
            await sleep(80);

            const toast = await alice.evaluate(() => {
                const el = document.querySelector('.toast');
                return el ? el.textContent : null;
            });
            if (toast && toast.includes('sending messages too quickly')) {
                sawToast = true;
            }
        }

        const state = await alice.evaluate(() => {
            const rows = [...document.querySelectorAll('#dm-messages .chat-msg.pending-send')];
            return {
                pending: rows.map((r) => r.querySelector('.chat-bubble')?.textContent ?? ''),
                // The real regression check: a word-by-word spam that
                // accumulates shows up as bubbles of more than one
                // character, pending or confirmed.
                bubbles: [...document.querySelectorAll('#dm-messages .chat-bubble')]
                    .map((e) => e.textContent),
                input: document.querySelector('#dm-input')?.value ?? null,
            };
        });

        assert.ok(sawToast,
            'a spam burst shows the "sending messages too quickly" toast');
        assert.ok(state.pending.length >= 1,
            `the first sends still go out (${state.pending.length} pending rows)`);
        for (const text of state.pending) {
            assert.equal(text, 'w',
                `every pending row holds exactly the one typed word, not accumulated text (got "${text}")`);
        }
        const accumulated = state.bubbles.filter((t) => t.length > 1);
        assert.deepEqual(accumulated, [],
            `no bubble carries accumulated spam text (${JSON.stringify(accumulated)})`);
        assert.equal(state.input, '',
            'the input is cleared even when a send was refused');
    });

    await step('normal-cadence-untouched', async () => {
        await alice.click('#dm-input');

        // Let the cooldown expire and the burst's sends settle.
        await sleep(2500);

        // A normal 2s cadence: every send goes out, no toast. (With the
        // 2s server delay the swap lands before the next Enter, so the
        // assertion is on confirmed bubbles, not on visible pending
        // rows — at most one is ever on screen.)
        let sawToast = false;
        for (let i = 0; i < 3; i++) {
            await alice.keyboard.press('w');
            await sleep(2000);
            await alice.keyboard.press('Enter');
            await sleep(150);

            const toast = await alice.evaluate(() => {
                const el = document.querySelector('.toast');
                return el ? el.textContent : null;
            });
            if (toast) sawToast = true;
        }

        const final = await alice.evaluate(() => ({
            bubbles: [...document.querySelectorAll('#dm-messages .chat-bubble')]
                .map((e) => e.textContent),
            failed: document.querySelectorAll(
                '#dm-messages .chat-msg.pending-send.is-failed').length,
        }));

        assert.ok(!sawToast, 'a 2s Enter cadence is never rate-limited');
        assert.deepEqual(final.bubbles.slice(-3), ['w', 'w', 'w'],
            `all three normal-cadence sends went out (${JSON.stringify(final.bubbles)})`);
        assert.equal(final.failed, 0, 'no normal-cadence send failed');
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
log('ALL PASSED. Screenshots in', 'composer-spam');
process.exit(0);