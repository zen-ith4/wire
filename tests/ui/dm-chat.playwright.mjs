// tests/ui/dm-chat.playwright.mjs
//
// The DM thread over real E2EE between two signed-in users:
//   empty-and-send  — empty state; Enter sends, Shift+Enter newlines,
//                     empty Enter is a no-op; own tick says "Sent"
//   receive-read    — peer sees messages live; sender's tick Sent→Read
//   typing          — peer typing indicator appears, clears on silence
//   reply           — reply preview, quote block, scroll-to-replied
//   edit            — edit-mode prefill/cancel, "Edited" flag both sides
//   delete          — confirm dialog, cancel keeps, confirm removes both sides
//   react           — emoji picker, reaction pill, peer sees it, toggle off
//   unread          — leaving/re-entering shows the "New messages" divider
//   paginate-jump   — >50 messages: first page, load older, jump to latest
//   hostile         — markup/javascript inert, URLs linkify safely
//   text-card       — >600-char messages render as collapsible message.txt
//                     cards (full text in the DOM, expand/collapse, edit
//                     swaps card <-> bubble both ways)
//   text-file-preview — .txt DM attachments render an expandable inline
//                     preview; over-cap files and non-text types stay
//                     plain download cards
//   long-message-attachment — a message over the 2000-char envelope cap is
//                     rerouted through the attachment pipeline as message.txt
//                     and arrives as a text-preview card, text intact
//   phone           — 390px touch: open, send, back, no sideways scroll
//   csp             — zero CSP violations, no CSP console errors
//
// paginate-jump seeds ~52 messages through the real composer; the 30/min
// chat write limiter would 429 mid-step, so bulk seeding disables rate
// limiting for this process only (fixture seeding, not behaviour under test).
//
//   CHROMIUM_DIR=/usr/lib/node_modules/playwright PW_USE_BUNDLED=1 \
//     node --env-file=tests/test.env tests/ui/dm-chat.playwright.mjs

import assert from 'node:assert/strict';
import {
    startRealApp, launch, signIn, registerUser, resetRegisterRateLimit,
    openMessagesTab, startDmFromPicker, sendDm, noHScroll, shot, step,
    failures, log, assertNoCsp, cspProblems, sleep, SHOTS,
} from './_helpers.mjs';

process.env.LOADTEST_DISABLE_RATE_LIMITS = 'true';

let browser = null, server = null, io = null, origin = '';
const PAGES = {}; // role -> page, for the final CSP sweep

const rowOf = (page, text) =>
    page.locator('#dm-messages .chat-msg', { hasText: text }).first();

const hasClass = async (page, sel, cls) =>
    page.evaluate(([s, c]) => {
        const el = document.querySelector(s);
        return el ? el.classList.contains(c) : false;
    }, [sel, cls]);

const bubbleWith = (page, text, timeout = 20000) =>
    page.waitForFunction(
        (tx) => [...document.querySelectorAll('#dm-messages .chat-bubble')]
            .some((el) => el.textContent.trim() === tx),
        text, { timeout });

const noBubble = (page, text, timeout = 15000) =>
    page.waitForFunction(
        (tx) => ![...document.querySelectorAll('#dm-messages .chat-bubble')]
            .some((el) => el.textContent.trim() === tx),
        text, { timeout });

/** Right-click a message row to open its desktop action bar. */
async function openRowActions(page, text) {
    const row = rowOf(page, text);
    await row.locator('.chat-msg-content').click({ button: 'right' });
    await page.waitForSelector('.chat-msg.is-actions-open .chat-msg-actions-bar', { timeout: 10000 });
    return row;
}

/** Send `count` messages through the composer, numbered from `from`. */
async function bulkSend(page, from, count) {
    await page.evaluate(async ([start, n]) => {
        const input = document.getElementById('dm-input');
        for (let i = start; i < start + n; i++) {
            input.value = `bulk-${String(i).padStart(2, '0')}`;
            await window.sendDm();
        }
    }, [from, count]);
}

async function main() {
    browser = await launch();
    ({ origin, server, io } = await startRealApp());
    resetRegisterRateLimit();
    await registerUser(origin, 'alice');
    await registerUser(origin, 'bob');
    resetRegisterRateLimit();

    PAGES.alice = (await signIn(origin, 'alice')).page;
    PAGES.bob = (await signIn(origin, 'bob')).page;
    const alice = PAGES.alice;
    const bob = PAGES.bob;

    // ---------------------------------------------------------------- 1
    await step('empty-and-send', async () => {
        await openMessagesTab(alice);
        await startDmFromPicker(alice, 'bob');
        await alice.waitForSelector('.dm-layout.showing-thread #dm-input', { timeout: 20000 });

        assert.match(await alice.textContent('#dm-thread .empty-state .title'), /No messages yet/);
        assert.match(await alice.textContent('#dm-thread .empty-state .sub'), /Say hello to bob/);
        assert.equal(await alice.locator('#dm-messages .chat-msg').count(), 0);
        assert.equal(await alice.locator('#dm-input').isDisabled(), false);
        assert.match(await alice.getAttribute('#dm-input', 'placeholder'), /Message bob/);
        assert.ok(!(await hasClass(alice, '#dm-typing-indicator', 'active')), 'indicator idle');
        await shot(alice, 'dm-chat-empty');

        // Shift+Enter inserts a newline instead of sending.
        await alice.fill('#dm-input', 'line one');
        await alice.keyboard.press('Shift+Enter');
        await alice.waitForFunction(() => document.getElementById('dm-input').value.endsWith('\n'));
        assert.equal(await alice.locator('#dm-messages .chat-msg').count(), 0, 'Shift+Enter does not send');

        await alice.type('#dm-input', 'line two');
        await alice.keyboard.press('Enter');
        await bubbleWith(alice, 'line one\nline two');

        // An empty Enter is a silent no-op: no message, no error toast.
        await alice.fill('#dm-input', '');
        await alice.keyboard.press('Enter');
        await sleep(500);
        assert.equal(await alice.locator('#dm-messages .chat-msg').count(), 1, 'empty Enter sends nothing');
        assert.equal(await alice.locator('.toast').count(), 0, 'empty Enter shows no toast');

        // Bob has not opened the thread: the tick is a single "Sent" check.
        const tick = alice.locator('.chat-msg.own .dm-ticks').first();
        await tick.waitFor({ timeout: 10000 });
        assert.equal(await tick.getAttribute('aria-label'), 'Sent');
        assert.ok(!(await hasClass(alice, '.chat-msg.own .dm-ticks', 'seen')), 'no seen tick yet');
    });

    // ---------------------------------------------------------------- 2
    await step('receive-read', async () => {
        await openMessagesTab(bob);
        await bob.locator('#dm-conv-list .dm-conv').first().click();
        await bob.waitForSelector('.dm-layout.showing-thread #dm-input', { timeout: 20000 });

        // Bob's thread was never open, so this message arrived via the
        // initial fetch, not a socket push — but it must render right.
        await bubbleWith(bob, 'line one\nline two');
        const row = bob.locator('#dm-messages .chat-msg:not(.own)').first();
        assert.match(await row.locator('.chat-sender').textContent(), /alice/i, 'sender name shown');
        // .chat-time also matches the aria-hidden side copy; scope to the header.
        assert.ok((await row.locator('.chat-meta .chat-time').textContent()).trim(), 'timestamp shown');
        assert.equal(await row.locator('.dm-ticks').count(), 0, 'peer messages carry no ticks');

        // Opening the thread marks the message read; the sender's tick flips.
        await alice.waitForFunction(() => {
            const t = document.querySelector('.chat-msg.own .dm-ticks');
            return t && t.classList.contains('seen') && t.getAttribute('aria-label') === 'Read';
        }, null, { timeout: 15000 });

        // Live delivery over the socket while Bob's thread is open.
        await sendDm(alice, 'hello bob');
        await bubbleWith(bob, 'hello bob');
        await shot(bob, 'dm-chat-received');
    });

    // ---------------------------------------------------------------- 3
    await step('typing', async () => {
        assert.ok(!(await hasClass(bob, '#dm-typing-indicator', 'active')), 'idle before typing');

        await alice.fill('#dm-input', 'typing test');
        await bob.waitForFunction(() => {
            const el = document.getElementById('dm-typing-indicator');
            return el && el.classList.contains('active') && /alice is typing/.test(el.textContent);
        }, null, { timeout: 10000 });

        await alice.fill('#dm-input', '');
        await bob.waitForFunction(() => {
            const el = document.getElementById('dm-typing-indicator');
            return el && !el.classList.contains('active');
        }, null, { timeout: 9000 });
        assert.equal(await alice.locator('#dm-messages .chat-msg').count(), 2, 'typing did not send');
    });

    // ---------------------------------------------------------------- 4
    await step('reply', async () => {
        // Bob replies to Alice's message: the preview names the ORIGINAL
        // sender (alice), and the quote on Bob's sent message does too.
        let row = await openRowActions(bob, 'hello bob');
        await row.locator('.chat-msg-actions-bar .chat-msg-reply').click();
        await bob.waitForSelector('#dm-reply-preview.active', { timeout: 5000 });
        assert.match(await bob.textContent('#dm-reply-preview .reply-preview-name'), /Replying to alice/i);
        assert.match(await bob.textContent('#dm-reply-preview .reply-preview-text'), /hello bob/);

        // Cancel closes the preview bar.
        await bob.locator('#dm-reply-preview .reply-preview-close').click();
        await bob.waitForFunction(() =>
            !document.getElementById('dm-reply-preview').classList.contains('active'));

        // Reply again, this time actually sending.
        row = await openRowActions(bob, 'hello bob');
        await row.locator('.chat-msg-actions-bar .chat-msg-reply').click();
        await bob.fill('#dm-input', 'thanks alice');
        await bob.keyboard.press('Enter');
        await bubbleWith(bob, 'thanks alice');

        const reply = alice.locator('#dm-messages .chat-msg', { hasText: 'thanks alice' })
            .locator('.reply-quote').first();
        await reply.waitFor({ timeout: 10000 });
        assert.match(await reply.locator('.reply-quote-name').textContent(), /alice/i, 'quote names the original sender');
        assert.match(await reply.locator('.reply-quote-text').textContent(), /hello bob/);

        // Clicking the quote scrolls to the original and highlights it.
        await reply.click();
        await alice.waitForFunction(
            () => !!document.querySelector('.chat-msg.reply-highlight'), null, { timeout: 2000 });
    });

    // ---------------------------------------------------------------- 5
    await step('edit', async () => {
        // Bob edits HIS OWN message.
        let row = await openRowActions(bob, 'thanks alice');
        await row.locator('.chat-msg-actions-bar .chat-msg-edit').click();
        await bob.waitForSelector('#dm-edit-preview.active', { timeout: 5000 });
        assert.match(await bob.textContent('#dm-edit-preview'), /Editing message/);
        assert.equal(await bob.inputValue('#dm-input'), 'thanks alice', 'edit prefills old text');
        assert.equal(await bob.locator('#dm-file-input').isDisabled(), true, 'attach disabled while editing');
        assert.equal(await bob.locator('#dm-mic-btn').isDisabled(), true, 'mic disabled while editing');
        assert.ok(await hasClass(bob, '.composer-wrapper', 'is-editing'));

        await bob.locator('#dm-edit-preview .reply-preview-close').click();
        await bob.waitForFunction(() =>
            !document.getElementById('dm-edit-preview').classList.contains('active'));
        assert.equal(await bob.inputValue('#dm-input'), '', 'cancel clears the input');
        assert.equal(await bob.locator('#dm-mic-btn').isDisabled(), false, 'cancel re-enables the mic');

        row = await openRowActions(bob, 'thanks alice');
        await row.locator('.chat-msg-actions-bar .chat-msg-edit').click();
        await bob.waitForSelector('#dm-edit-preview.active', { timeout: 5000 });
        await bob.fill('#dm-input', 'edited thanks alice');
        await bob.keyboard.press('Enter');

        await bob.waitForFunction(() => [...document.querySelectorAll('#dm-messages .chat-bubble')]
            .some((el) => el.textContent.includes('edited thanks alice')), null, { timeout: 15000 });
        assert.ok(await bob.locator('.chat-msg.own .chat-edited-flag').first().isVisible(), 'sender sees Edited');

        // The peer sees the edit too, with its own "Edited" flag.
        await alice.waitForFunction(() => [...document.querySelectorAll('#dm-messages .chat-bubble')]
            .some((el) => el.textContent.includes('edited thanks alice')), null, { timeout: 15000 });
        assert.ok(await alice.locator('.chat-msg:not(.own) .chat-edited-flag').count() > 0, 'peer sees Edited');
        await shot(bob, 'dm-chat-edited');
    });

    // ---------------------------------------------------------------- 6
    await step('delete', async () => {
        let row = await openRowActions(alice, 'line one');
        await row.locator('.chat-msg-actions-bar .chat-msg-delete').click();
        await alice.waitForSelector('#confirm-modal.active', { timeout: 5000 });
        assert.equal(await alice.textContent('#confirm-modal-title'), 'Delete message');
        assert.match(await alice.textContent('#confirm-modal-message'), /cannot be undone/);

        await alice.locator('#confirm-modal-cancel').click();
        await alice.waitForFunction(() =>
            !document.getElementById('confirm-modal').classList.contains('active'));
        assert.equal(await alice.locator('#dm-messages .chat-msg', { hasText: 'line one' }).count(), 1,
            'cancel keeps the message');

        row = await openRowActions(alice, 'line one');
        await row.locator('.chat-msg-actions-bar .chat-msg-delete').click();
        await alice.waitForSelector('#confirm-modal.active', { timeout: 5000 });
        await alice.locator('#confirm-modal-ok').click();
        await noBubble(alice, 'line one\nline two');
        await noBubble(bob, 'line one\nline two'); // socket fan-out removes it from the peer too

        assert.equal(await bob.locator('#dm-messages .chat-msg:not(.own) .chat-msg-delete').count(), 0,
            "no delete button on the peer's messages");
    });

    // ---------------------------------------------------------------- 7
    await step('react', async () => {
        const row = await openRowActions(alice, 'edited thanks alice');
        await row.locator('.chat-msg-actions-bar .chat-msg-react').click();
        await alice.waitForSelector('.emoji-picker[role="dialog"]', { timeout: 15000 });
        await alice.locator('.emoji-picker-emoji[data-id="grinning"]').first().click();
        // closeEmojiPicker() only drops the 'active' class — the picker
        // element itself stays in the DOM.
        await alice.waitForFunction(() => {
            const p = document.querySelector('.emoji-picker');
            return !p || !p.classList.contains('active');
        }, null, { timeout: 5000 });

        const pill = alice.locator('#dm-messages .chat-msg', { hasText: 'edited thanks alice' })
            .locator('.reactions-row .reaction-pill').first();
        await pill.waitFor({ timeout: 10000 });
        assert.ok(await hasClass(alice, '#dm-messages .reaction-pill', 'own'), 'own reaction highlighted');
        assert.equal((await pill.locator('.reaction-count').textContent()).trim(), '1');

        await bob.waitForFunction(
            () => document.querySelectorAll('#dm-messages .reactions-row .reaction-pill').length > 0,
            null, { timeout: 10000 });
        assert.ok(!(await hasClass(bob, '#dm-messages .reaction-pill', 'own')), 'peer sees it unhighlighted');
        assert.equal(await bob.locator('#dm-messages .reaction-count').first().textContent(), '1');

        await pill.click(); // toggle off
        await alice.waitForFunction(
            () => document.querySelectorAll('#dm-messages .reaction-pill').length === 0, null, { timeout: 10000 });
        await bob.waitForFunction(
            () => document.querySelectorAll('#dm-messages .reaction-pill').length === 0, null, { timeout: 10000 });
    });

    // ---------------------------------------------------------------- 8
    await step('unread', async () => {
        await bob.click('.nav-link[data-view="files"]');
        await bob.waitForSelector('#files-root');
        await bob.click('.nav-link[data-view="messages"]');
        await bob.waitForSelector('#dm-conv-list');
        assert.match(await bob.textContent('#dm-thread .empty-state .title'), /Select a conversation/,
            'leaving the view leaves the thread closed');

        await sendDm(alice, 'unread one');
        await sendDm(alice, 'unread two');
        await bob.waitForSelector('.dm-conv .dm-unread-badge', { timeout: 15000 });
        assert.match(await bob.textContent('.dm-conv .dm-unread-badge'), /^[0-9]+$/, 'badge shows a count');

        await bob.locator('#dm-conv-list .dm-conv').first().click();
        await bob.waitForSelector('.dm-layout.showing-thread #dm-input', { timeout: 15000 });
        await bob.waitForSelector('.dm-divider--unread', { timeout: 15000 });
        assert.match(await bob.textContent('.dm-divider--unread .dm-divider-label'), /New messages/);
        await bob.waitForFunction(
            () => document.querySelectorAll('#dm-conv-list .dm-unread-badge').length === 0, null, { timeout: 15000 });
        await shot(bob, 'dm-chat-unread');
    });

    // ---------------------------------------------------------------- 9
    await step('paginate-jump', async () => {
        // Seed >50 messages while Bob's original page holds its thread
        // state. That page caches every message it receives (even while the
        // thread is closed), so re-entering it would render from memory —
        // no server pagination. A FRESH login gets a fresh in-memory cache,
        // so opening the thread really fetches the newest 50 from the server.
        alice.setDefaultTimeout(60000);
        for (const [from, n] of [[0, 18], [18, 18], [36, 16]]) {
            await bulkSend(alice, from, n);
        }
        await bubbleWith(alice, 'bulk-51');

        const fresh = (await signIn(origin, 'bob')).page;
        PAGES.bobFresh = fresh;
        await openMessagesTab(fresh);
        await fresh.locator('#dm-conv-list .dm-conv').first().click();
        await fresh.waitForSelector('.dm-layout.showing-thread #dm-input', { timeout: 20000 });
        await fresh.waitForSelector('#chat-load-more-row .load-more-btn', { timeout: 20000 });
        assert.match(await fresh.textContent('#chat-load-more-row .load-more-btn'), /Load older messages/);
        const firstPage = await fresh.$$eval('#dm-messages .chat-msg', (els) => els.length);
        assert.equal(firstPage, 50, `first page holds exactly 50 messages (got ${firstPage})`);
        assert.equal(await fresh.locator('#dm-messages .chat-msg', { hasText: 'bulk-00' }).count(), 0,
            'oldest messages are on the next page');

        // Scrolling to the top auto-loads the older page.
        await fresh.evaluate(() => { document.getElementById('dm-messages').scrollTop = 0; });
        await bubbleWith(fresh, 'bulk-00');
        await fresh.waitForFunction(() => !document.getElementById('chat-load-more-row'), null, { timeout: 20000 });
        const total = await fresh.$$eval('#dm-messages .chat-msg', (els) => els.length);
        assert.ok(total > firstPage, `older messages loaded (${firstPage} -> ${total})`);

        // Scroll away from the bottom: jump-to-latest appears, then returns.
        await fresh.evaluate(() => { document.getElementById('dm-messages').scrollTop = 0; });
        await fresh.waitForSelector('#dm-jump-latest.visible', { timeout: 10000 });
        await fresh.click('#dm-jump-latest');
        await fresh.waitForFunction(() => {
            const btn = document.getElementById('dm-jump-latest');
            const c = document.getElementById('dm-messages');
            return btn && !btn.classList.contains('visible') &&
                c.scrollHeight - c.scrollTop - c.clientHeight < 120;
        }, null, { timeout: 10000 });
        await shot(fresh, 'dm-chat-paginated');
    });

    // ---------------------------------------------------------------- 10
    await step('hostile', async () => {
        const hostile = '<img src=x onerror="window.__dmXss=1"> see https://example.com/link';
        await sendDm(alice, hostile);
        await alice.waitForFunction(() => [...document.querySelectorAll('#dm-messages .chat-bubble')]
            .some((el) => el.textContent.includes('<img src=x onerror=')), null, { timeout: 20000 });

        const bubble = alice.locator('#dm-messages .chat-bubble', { hasText: '<img' }).first();
        assert.equal(await bubble.locator('img').count(), 0, 'no injected <img>');
        assert.equal(await bubble.locator('script').count(), 0, 'no injected <script>');
        assert.equal(await alice.evaluate(() => window.__dmXss), undefined, 'hostile script did not run');

        const link = bubble.locator('a.chat-link').first();
        await link.waitFor({ timeout: 10000 });
        assert.equal(await link.getAttribute('href'), 'https://example.com/link');
        assert.equal(await link.getAttribute('target'), '_blank');
        assert.match(await link.getAttribute('rel') || '', /noopener/);

        // The receiving side renders the same message inert.
        await bob.waitForFunction(() => [...document.querySelectorAll('#dm-messages .chat-bubble')]
            .some((el) => el.textContent.includes('<img src=x onerror=')), null, { timeout: 20000 });
        assert.equal(await bob.evaluate(() => window.__dmXss), undefined, 'peer side also inert');
        await shot(alice, 'dm-chat-hostile');
    });

    // ---------------------------------------------------------------- 11
    // A message body over the 600-char threshold renders as a
    // collapsible "message.txt" card instead of an open-ended bubble:
    // the full text stays in the DOM (clamped, not truncated), the
    // toggle expands/collapses it, and editing the message back and
    // forth across the threshold swaps card <-> bubble both ways.
    await step('text-card', async () => {
        const LONG = Array.from(
            { length: 20 },
            (_, i) => `line ${String(i).padStart(2, '0')} - lorem ipsum dolor sit amet`
        ).join('\n');
        assert.ok(LONG.length > 600, `fixture exceeds the 600-char card threshold (${LONG.length} chars)`);
        // Keep clear of the server's 2000-char DM content cap: the
        // serialised E2EE envelope is ~4/3 the plaintext plus ~200
        // chars of envelope overhead, so ~1300 chars of plaintext is
        // the safe ceiling. Over it the send is rejected (413) and
        // nothing renders.
        assert.ok(LONG.length < 1300, 'fixture leaves envelope headroom under the 2000-char cap');

        await alice.fill('#dm-input', LONG);
        await alice.click('[data-action="dm-send"]');

        // Bob sees the long message as a card, not a bubble — and the
        // FULL text is in the DOM, not a truncated preview.
        await bob.waitForFunction(
            (head) => [...document.querySelectorAll('#dm-messages .chat-text-card')]
                .some((el) => {
                    const body = el.querySelector('.chat-text-card-body');
                    return body && body.textContent.includes(head);
                }),
            LONG.slice(0, 30),
            { timeout: 15000 }
        );

        const card = bob.locator('#dm-messages .chat-text-card').first();
        assert.equal(await card.locator('.chat-text-card-name').textContent(), 'message.txt');
        assert.match(
            await card.locator('.chat-text-card-meta').textContent(),
            /\d+(\.\d+)? ?[A-Za-z]+ · \d+ lines/
        );

        const bodyText = await card.locator('.chat-text-card-body').textContent();
        assert.equal(bodyText.trim(), LONG.trim(), 'the full text is in the DOM, not truncated');

        // Collapsed: clamped height, no scroll, toggle collapsed.
        assert.ok(
            !(await card.evaluate((el) => el.classList.contains('is-expanded'))),
            'the card starts collapsed'
        );
        const clamp = await card.locator('.chat-text-card-body').evaluate((el) => ({
            sh: el.scrollHeight,
            ch: el.clientHeight,
            oy: getComputedStyle(el).overflowY,
        }));
        assert.ok(clamp.sh > clamp.ch, `collapsed body is clamped (${clamp.sh} > ${clamp.ch})`);
        assert.equal(clamp.oy, 'hidden', 'collapsed body does not scroll');
        assert.equal(
            await card.locator('.chat-text-card-toggle').getAttribute('aria-expanded'),
            'false'
        );

        // Toggle: expand, aria flips, body scrolls; collapse again.
        await card.locator('.chat-text-card-toggle').click();
        assert.ok(
            await card.evaluate((el) => el.classList.contains('is-expanded')),
            'the toggle expands the card'
        );
        assert.equal(
            await card.locator('.chat-text-card-toggle').getAttribute('aria-expanded'),
            'true'
        );
        assert.equal(await card.locator('.chat-text-card-toggle').textContent(), 'Show less');
        const expanded = await card.locator('.chat-text-card-body').evaluate((el) => ({
            sh: el.scrollHeight,
            oy: getComputedStyle(el).overflowY,
        }));
        assert.equal(expanded.oy, 'auto', 'expanded body scrolls instead of clamping');

        await card.locator('.chat-text-card-toggle').click();
        assert.ok(
            !(await card.evaluate((el) => el.classList.contains('is-expanded'))),
            'the toggle collapses again'
        );
        await shot(bob, 'dm-text-card');

        // A short message is still a plain bubble: the card is only for
        // over-threshold bodies.
        const short = `short line ${Date.now()}`;
        await sendDm(alice, short);
        await bubbleWith(bob, short);
        const shortRow = alice.locator('#dm-messages .chat-msg', { hasText: short }).first();
        assert.equal(await shortRow.locator('.chat-bubble').count(), 1, 'short message stays a bubble');
        assert.equal(await shortRow.locator('.chat-text-card').count(), 0, 'short message is not a card');

        // Capture the long message's row id now, while its text is
        // still unique: after it is edited down to `short`, its text
        // collides with the other short message and text matching alone
        // would be ambiguous. updateDmMessage swaps the body inside the
        // row, so data-msg-id survives every edit.
        const longMsgId = await alice.evaluate((head) => {
            const row = [...document.querySelectorAll('#dm-messages .chat-msg')]
                .find((r) => r.textContent.includes(head));
            return row ? row.dataset.msgId : null;
        }, LONG.slice(0, 20));
        assert.ok(longMsgId, 'the long message rendered as a row');
        const longRow = alice.locator(`#dm-messages .chat-msg[data-msg-id="${longMsgId}"]`);

        // Editing the long message DOWN to a short one swaps the card
        // for a plain bubble — on both sides.
        await longRow.locator('.chat-msg-content').click({ button: 'right' });
        await alice.waitForSelector('.chat-msg.is-actions-open .chat-msg-actions-bar', { timeout: 10000 });
        await longRow.locator('.chat-msg-actions-bar .chat-msg-edit').click();
        await alice.waitForSelector('#dm-edit-preview.active', { timeout: 5000 });
        assert.equal(await alice.inputValue('#dm-input'), LONG, 'edit prefills the full text');
        await alice.fill('#dm-input', short);
        await alice.keyboard.press('Enter');

        // The long-message card must be GONE from the sender's view too
        // (not merely "a bubble with this text exists" — that text was
        // already sent earlier as its own message, so waiting for a
        // bubble would pass vacuously).
        await alice.waitForFunction(
            (head) => ![...document.querySelectorAll('#dm-messages .chat-text-card .chat-text-card-body')]
                .some((el) => el.textContent.includes(head)),
            LONG.slice(0, 30),
            { timeout: 15000 }
        );
        await bob.waitForFunction(
            () => [...document.querySelectorAll('#dm-messages .chat-text-card')].length === 0,
            null, { timeout: 15000 }
        );

        // …and editing back UP re-renders it as a card on both sides.
        await longRow.locator('.chat-msg-content').click({ button: 'right' });
        await alice.waitForSelector('.chat-msg.is-actions-open .chat-msg-actions-bar', { timeout: 10000 });
        await longRow.locator('.chat-msg-actions-bar .chat-msg-edit').click();
        await alice.waitForSelector('#dm-edit-preview.active', { timeout: 5000 });
        await alice.fill('#dm-input', LONG);
        await alice.keyboard.press('Enter');
        await bob.waitForFunction(
            (head) => [...document.querySelectorAll('#dm-messages .chat-text-card .chat-text-card-body')]
                .some((el) => el.textContent.includes(head)),
            LONG.slice(0, 30),
            { timeout: 15000 }
        );
    });

    // ---------------------------------------------------------------- 12
    // Text-file attachments get an inline preview card instead of the
    // plain download card: name + size header, escaped (never HTML)
    // body, expand toggle, download button kept. Over the 1 MB preview
    // cap, or a non-text type, the plain download card remains.
    await step('text-file-preview', async () => {
        await openMessagesTab(bob);
        if (!(await bob.locator('.dm-layout.showing-thread').count())) {
            await bob.locator('#dm-conv-list .dm-conv').first().click();
        }
        await bob.waitForSelector('.dm-layout.showing-thread #dm-input', { timeout: 20000 });

        const notes = 'hello from notes.txt\nline two of the notes\nhttps://example.com/link\nlast line\n';

        // Clear any leftover draft first: a stale caption would ride
        // along with the attachment and pollute the row assertions.
        await alice.fill('#dm-input', '');
        await alice.setInputFiles('#dm-file-input', {
            name: 'notes.txt',
            mimeType: 'text/plain',
            buffer: Buffer.from(notes, 'utf8'),
        });
        await alice.waitForSelector('#dm-attach-staging .attach-chip', { timeout: 10000 });
        await alice.click('[data-action="dm-send"]');

        // Both sides get the preview card once the E2EE blob is decoded.
        await bob.waitForFunction(
            () => [...document.querySelectorAll('#dm-messages .chat-text-card .chat-text-card-name')]
                .some((el) => el.textContent === 'notes.txt'),
            null, { timeout: 15000 }
        );
        await alice.waitForFunction(
            () => [...document.querySelectorAll('#dm-messages .chat-text-card .chat-text-card-name')]
                .some((el) => el.textContent === 'notes.txt'),
            null, { timeout: 15000 }
        );

        // Scope to the notes.txt card specifically: the previous step's
        // long-message card ("message.txt") is still on screen and comes
        // first in DOM order.
        const card = bob.locator('#dm-messages .chat-text-card').filter({ hasText: 'notes.txt' }).first();
        await bob.waitForFunction(
            () => [...document.querySelectorAll('#dm-messages .chat-text-card .chat-text-card-body')]
                .some((el) => el.textContent.includes('hello from notes.txt')),
            null, { timeout: 15000 }
        );

        await card.waitFor({ state: 'visible', timeout: 15000 });
        await bob.waitForFunction(
            () => {
                const body = [...document.querySelectorAll('#dm-messages .chat-text-card .chat-text-card-body')]
                    .find((el) => el.textContent.includes('hello from notes.txt'));
                return !!body && !body.querySelector('.chat-text-card-loading');
            },
            null, { timeout: 15000 }
        );

        const bodyText = await card.locator('.chat-text-card-body').textContent();
        assert.ok(bodyText.includes('hello from notes.txt'), 'the preview shows the file text');
        assert.ok(bodyText.includes('https://example.com/link'), 'the text is kept verbatim');
        // File content is data, not HTML: no linkification, no injection.
        assert.equal(await card.locator('.chat-text-card-body a').count(), 0, 'no links injected into file text');

        // Meta line updated once the bytes are in: size + line count.
        assert.match(
            await card.locator('.chat-text-card-meta').textContent(),
            /\d+(\.\d+)? ?[A-Za-z]+ · \d+ lines/
        );

        // The download affordance the plain card carried is kept.
        const dl = card.locator('.chat-text-card-download');
        assert.equal(await dl.count(), 1, 'the preview keeps a download button');
        assert.equal(await dl.getAttribute('data-filename'), 'notes.txt');
        assert.equal(await dl.getAttribute('data-scope'), 'dm');

        // Expand / collapse works on the preview card too.
        assert.equal(await card.locator('.chat-text-card-toggle').getAttribute('aria-expanded'), 'false');
        await card.locator('.chat-text-card-toggle').click();
        assert.ok(await card.evaluate((el) => el.classList.contains('is-expanded')), 'preview expands');
        await card.locator('.chat-text-card-toggle').click();
        assert.ok(!(await card.evaluate((el) => el.classList.contains('is-expanded'))), 'preview collapses');
        await shot(bob, 'dm-text-preview');

        // Over the 1 MB preview cap: plain download card, no preview.
        await alice.fill('#dm-input', 'big-file-marker');
        await alice.setInputFiles('#dm-file-input', {
            name: 'big.txt',
            mimeType: 'text/plain',
            buffer: Buffer.alloc(1.5 * 1024 * 1024, 0x61),
        });
        await alice.waitForSelector('#dm-attach-staging .attach-chip', { timeout: 10000 });
        await alice.click('[data-action="dm-send"]');
        await bob.waitForFunction(
            () => [...document.querySelectorAll('#dm-messages .chat-attachment .chat-attachment-name')]
                .some((el) => el.textContent.trim() === 'big.txt'),
            null, { timeout: 30000 }
        );
        const bigRow = bob.locator('#dm-messages .chat-msg', { hasText: 'big-file-marker' }).first();
        assert.equal(await bigRow.locator('.chat-text-card').count(), 0, 'over-cap .txt stays a plain card');
        assert.equal(
            (await bigRow.locator('.chat-attachment .chat-attachment-name').textContent()).trim(),
            'big.txt'
        );

        // Non-text extension: plain card even though the size fits.
        await alice.fill('#dm-input', 'zip-file-marker');
        await alice.setInputFiles('#dm-file-input', {
            name: 'archive.zip',
            mimeType: 'application/zip',
            buffer: Buffer.from('PK\x03\x04 not a real zip'),
        });
        await alice.waitForSelector('#dm-attach-staging .attach-chip', { timeout: 10000 });
        await alice.click('[data-action="dm-send"]');
        await bob.waitForFunction(
            () => [...document.querySelectorAll('#dm-messages .chat-attachment .chat-attachment-name')]
                .some((el) => el.textContent.trim() === 'archive.zip'),
            null, { timeout: 15000 }
        );
        const zipRow = bob.locator('#dm-messages .chat-msg', { hasText: 'zip-file-marker' }).first();
        assert.equal(await zipRow.locator('.chat-text-card').count(), 0, '.zip stays a plain card');
        assert.equal(
            (await zipRow.locator('.chat-attachment .chat-attachment-name').textContent()).trim(),
            'archive.zip'
        );
    });

    // ---------------------------------------------------------------- 13
    // A message longer than the encrypted-envelope cap cannot travel as a
    // text message: the composer stages it as a message.txt attachment
    // instead of failing at the envelope guard. It arrives as an inline
    // text-preview card with the text intact, on both sides.
    await step('long-message-attachment', async () => {
        // Standalone-run safety: open (or create) the alice<->bob thread
        // on both pages, since STEPS= filtering may skip the earlier steps
        // that open it.
        for (const [who, peer] of [[alice, 'bob'], [bob, 'alice']]) {
            await openMessagesTab(who);
            if (!(await who.locator('.dm-layout.showing-thread #dm-input').count())) {
                await startDmFromPicker(who, peer);
            }
            await who.waitForSelector('.dm-layout.showing-thread #dm-input', { timeout: 20000 });
        }

        // Well past both the 2000-char DM content cap and the ~1.3 KB
        // plaintext budget the v2 envelope leaves room for. The multibyte
        // characters make the UTF-8 byte length exceed the character count
        // too, so the byte-exact budget is exercised as well.
        const MARK = `LGMARK-${Date.now()}`;
        const LONG = [
            `${MARK} first line`,
            ...Array.from(
                { length: 60 },
                (_, i) => `line ${i} — éèê öä 😀 unicode & <markup> test`
            ),
            `${MARK} last line`,
        ].join('\n');

        assert.ok(
            LONG.length > 2000,
            `fixture must exceed the 2000-char cap (${LONG.length} chars)`
        );
        assert.ok(
            new TextEncoder().encode(LONG).length > LONG.length,
            'the fixture also exceeds the cap in UTF-8 bytes'
        );

        // Toasts self-remove after 3 s and the upload takes longer than
        // that, so an error toast could vanish before we look. The observer
        // catches it the moment it lands.
        await alice.evaluate(() => {
            window.__sendToasts = [];
            new MutationObserver((muts) => {
                for (const m of muts) {
                    for (const n of m.addedNodes) {
                        if (n.nodeType === 1 && n.classList?.contains('toast')) {
                            window.__sendToasts.push(n.textContent);
                        }
                    }
                }
            }).observe(document.body, { childList: true, subtree: true });
        });

        await alice.fill('#dm-input', LONG);
        await alice.click('[data-action="dm-send"]');

        // The composer cleared the input: the text went out as an
        // attachment, not as a rejected text message.
        await alice.waitForFunction(
            () => document.getElementById('dm-input')?.value === '',
            null, { timeout: 10000 }
        );

        const toasts = await alice.evaluate(() => window.__sendToasts);
        assert.equal(
            toasts.some((t) => /too long|too large|failed|error/i.test(t)),
            false,
            `no error toast during the send, saw: ${toasts.join(' | ')}`
        );

        // Bob receives it as an ATTACHMENT rendered as a text-preview card:
        // the card carries the download button only attachment cards have,
        // and the row carries no text bubble. A card with a message.txt
        // download button whose body carries the marker can only be our
        // rerouted message - the long-message text card from the earlier
        // step shares the name but has no download button.
        const markerCard = (marker) => [...document.querySelectorAll('#dm-messages .chat-text-card')]
            .some((card) => {
                const body = card.querySelector('.chat-text-card-body');
                return !!card.querySelector('.chat-text-card-download[data-filename="message.txt"]')
                    && body
                    && body.textContent.includes(marker)
                    && !body.querySelector('.chat-text-card-loading');
            });
        const cardSelector = '#dm-messages .chat-msg:has(.chat-text-card-download[data-filename="message.txt"])';

        await bob.waitForFunction(markerCard, MARK, { timeout: 20000 });

        const bobRow = bob.locator(cardSelector).first();
        await bobRow.waitFor({ state: 'visible', timeout: 20000 });

        const card = bobRow.locator('.chat-text-card').first();
        assert.equal(
            await card.locator('.chat-text-card-name').textContent(),
            'message.txt',
            'the rerouted message arrives as message.txt'
        );

        // The FULL text survived the round trip: newlines, multibyte
        // characters, and markup escaped as text, never interpreted.
        const bodyText = await card.locator('.chat-text-card-body').textContent();
        assert.equal(bodyText.trim(), LONG.trim(), 'the attachment body is the exact text');
        assert.equal(
            await card.locator('.chat-text-card-body a').count(),
            0,
            'no links were linkified into file text'
        );
        assert.equal(
            await bobRow.locator('.chat-bubble').count(),
            0,
            'the row is an attachment, not a text bubble'
        );

        // The sender side renders the same card.
        await alice.waitForFunction(markerCard, MARK, { timeout: 20000 });
        await shot(bob, 'dm-long-message-attachment');
        await shot(alice, 'dm-long-message-attachment-sender');
    });

    // ---------------------------------------------------------------- 14
    await step('phone', async () => {
        PAGES.bobPhone = (await signIn(origin, 'bob', {
            viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
        })).page;
        const phone = PAGES.bobPhone;

        await openMessagesTab(phone);
        await phone.waitForSelector('#dm-conv-list .dm-conv', { timeout: 20000 });
        let scroll = await noHScroll(phone);
        assert.ok(scroll.sw <= scroll.w + 1, `list has no sideways scroll: ${JSON.stringify(scroll)}`);

        await phone.locator('#dm-conv-list .dm-conv').first().tap();
        await phone.waitForSelector('.dm-layout.showing-thread #dm-input', { timeout: 20000 });
        scroll = await noHScroll(phone);
        assert.ok(scroll.sw <= scroll.w + 1, `thread has no sideways scroll: ${JSON.stringify(scroll)}`);

        await phone.fill('#dm-input', 'hello from phone');
        await phone.tap('[data-action="dm-send"]');
        await phone.waitForFunction(() => [...document.querySelectorAll('#dm-messages .chat-bubble')]
            .some((el) => el.textContent.includes('hello from phone')), { timeout: 20000 });
        await shot(phone, 'dm-chat-phone');

        await phone.tap('.dm-back-btn');
        await phone.waitForFunction(() =>
            !document.querySelector('.dm-layout.showing-thread'), null, { timeout: 10000 });
        scroll = await noHScroll(phone);
        assert.ok(scroll.sw <= scroll.w + 1, `list after back has no sideways scroll: ${JSON.stringify(scroll)}`);
    });

    // ---------------------------------------------------------------- 15
    await step('csp', async () => {
        for (const [label, page] of Object.entries(PAGES)) {
            if (!page || page.isClosed()) continue;
            await assertNoCsp(page, `dm-chat page (${label})`);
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