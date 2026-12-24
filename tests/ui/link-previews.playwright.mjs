// tests/ui/link-previews.playwright.mjs
//
// Roadmap R6.6 acceptance (docs/LINK_PREVIEWS_DESIGN.md §7): link previews
// over the REAL app — real users, real server, real CSP, real encryption:
//
//   card  — with previews on, sending a URL renders a preview card on
//           both clients (the recipient never fetches: the card comes
//           from the marker the sender embedded)
//   off   — with the setting off, the same message is plain text only
//   phone — 390px viewport: the card renders without sideways scroll
//
// The /api/previews proxy is intercepted with canned metadata so the
// test never touches the network.
//
//   CHROMIUM_DIR=/usr/lib/node_modules/playwright PW_USE_BUNDLED=1 \
//     node --env-file=tests/test.env tests/ui/link-previews.playwright.mjs

import assert from 'node:assert/strict';
import {
    startRealApp, launch, signIn, registerUser, resetRegisterRateLimit,
    openMessagesTab, startDmFromPicker, step, failures, sleep,
    PASSWORD,
} from './_helpers.mjs';

/** Intercept POST /api/previews with canned metadata for any URL. */
async function stubPreviews(page) {
    await page.route('**/api/previews', async (route) => {
        const body = JSON.parse(route.request().postData() || '{}');
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
                url: body.url,
                title: 'Example Domain',
                description: 'This domain is for illustrative examples.',
            }),
        });
    });
}

async function waitForCard(page, title) {
    await page.waitForFunction(
        (t) => [...document.querySelectorAll('.chat-preview-card .chat-preview-title')]
            .some((e) => e.textContent.includes(t)),
        title,
        { timeout: 25000 }
    );
}

async function cardCount(page) {
    return page.evaluate(() => document.querySelectorAll('.chat-preview-card').length);
}

async function setPreviewsEnabled(page, on) {
    await page.evaluate((enabled) => {
        localStorage.setItem('wire-link-previews', enabled ? 'on' : 'off');
    }, on);
}

/** Send a DM without waiting on the bubble text: URL bubbles carry the
 *  R6.5 hostname chip as extra text, so substring checks are used. */
async function sendDmText(page, text) {
    await page.waitForSelector('#dm-input:not([disabled])');
    await page.fill('#dm-input', text);
    await page.click('[data-action="dm-send"]');
}

async function waitForBubbleContaining(page, text) {
    await page.waitForFunction(
        (tx) => [...document.querySelectorAll('#dm-messages .chat-msg:not(.pending-send) .chat-bubble')]
            .some((e) => e.textContent.includes(tx)),
        text,
        { timeout: 30000 }
    );
}

async function main() {
    const browser = await launch();
    const { origin, server } = await startRealApp();
    resetRegisterRateLimit();
    await registerUser(origin, 'alice');
    await registerUser(origin, 'bob');
    resetRegisterRateLimit();

    const alice = (await signIn(origin, 'alice')).page;
    const bob = (await signIn(origin, 'bob')).page;

    await step('card', async () => {
        await openMessagesTab(alice);
        await startDmFromPicker(alice, 'bob');
        await openMessagesTab(bob);
        await startDmFromPicker(bob, 'alice');
        await stubPreviews(alice);
        await setPreviewsEnabled(alice, true);

        await sendDmText(alice, 'check https://example.com/a');
        await waitForCard(alice, 'Example Domain');
        // The recipient renders from the embedded marker — no fetch.
        await waitForCard(bob, 'Example Domain');
        const desc = await bob.locator('.chat-preview-desc').first().textContent();
        assert.equal(desc.trim(), 'This domain is for illustrative examples.');
        assert.equal(await cardCount(bob), 1);
    });

    await step('off', async () => {
        await setPreviewsEnabled(alice, false);
        await sendDmText(alice, 'plain https://example.com/b');
        await waitForBubbleContaining(bob, 'plain https://example.com/b');
        await sleep(1500);
        assert.equal(await cardCount(alice), 1, 'only the earlier card should exist');
        assert.equal(await cardCount(bob), 1, 'no card for a previews-off message');
    });

    await step('phone', async () => {
        const phone = (await signIn(origin, 'alice', {
            viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
        })).page;
        await openMessagesTab(phone);
        await startDmFromPicker(phone, 'bob');
        await stubPreviews(phone);
        await setPreviewsEnabled(phone, true);
        await sendDmText(phone, 'mobile https://example.com/c');
        await waitForCard(phone, 'Example Domain');
        const overflow = await phone.evaluate(() =>
            document.documentElement.scrollWidth - window.innerWidth);
        assert.ok(overflow <= 1, `sideways scroll on phone viewport: ${overflow}px`);
    });

    await browser.close();
    server.close();
}

try {
    await main();
    if (failures.length) {
        console.log(`link-previews: ${failures.length} step(s) failed`);
        process.exit(1);
    }
    console.log('link-previews: all steps passed');
} catch (e) {
    console.error('link-previews: fatal', e);
    process.exit(1);
}
