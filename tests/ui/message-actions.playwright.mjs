// tests/ui/message-actions.playwright.mjs
//
// Per-message action bar (desktop right-click / touch tap):
//   reveal        — right-click opens one bar (Reply/React/Copy/Delete) with the
//                   buttons tappable; Escape, an outside click close it; focusing
//                   an action button reveals the bar for keyboard users
//   reply         — Reply fills the composer preview with the sender/text, Cancel
//                   clears it, sending renders a verified quote on both sides,
//                   and clicking the quote pulses the original message
//   react         — React opens the emoji picker; 👍 adds a pill (own, count 1,
//                   title alice), reaches Bob live as not-own, and toggling it
//                   removes the row on both sides
//   copy          — Copy writes only the plain message text to the clipboard and
//                   shows the success toast
//   delete-member — a plain member sees no Delete on the owner's message, but can
//                   delete their own (confirm cancel keeps it, confirm removes it
//                   live on the owner's page)
//   delete-owner  — the owner can delete another member's message; it disappears
//                   on both pages
//   phone         — 390x844 and 320x568 touch: tap reveals the bar beside the
//                   bubble inside the viewport/list, a second tap hides it, no
//                   horizontal overflow
//   csp           — zero CSP violations, no empty style="" in the group UI
//
//   node --env-file=tests/test.env tests/ui/message-actions.playwright.mjs   [STEPS=...]
//
// Bob is a touch context (390x844, hasTouch) so the real tap path is exercised;
// Alice is desktop (right-click). Steps share the "Actions" group and are ordered.

import assert from 'node:assert/strict';
import {
    startRealApp, launch, registerUser, signIn, openGroupByName, createGroupViaApi,
    addGroupMembersViaApi, listUsersViaApi, tokenFromPage, refreshGroupList, send,
    shot, sleep, step, failures, log, assertNoCsp,
    assertNoEmptyStyleAttrsInGroupUI, cspProblems, SHOTS, waitBubble,
} from './_helpers.mjs';

let server = null, io = null, browser = null;

const rowSel = (id) => `#group-messages .chat-msg[data-msg-id="${id}"]`;

async function idByText(page, text) {
    // Pending-send rows carry the draft text the instant a send starts,
    // but they are DOM-only placeholders without a data-msg-id. This
    // helper resolves the ID of a message, so it must wait for the
    // CONFIRMED row (the pending preview is swapped for it in place).
    await page.waitForFunction(
        (t) => [...document.querySelectorAll('#group-messages .chat-msg:not(.pending-send)')]
            .some((x) => x.querySelector('.chat-bubble')?.textContent === t),
        text,
        { timeout: 25000 },
    );
    const id = await page.evaluate((t) => {
        const r = [...document.querySelectorAll('#group-messages .chat-msg:not(.pending-send)')]
            .find((x) => x.querySelector('.chat-bubble')?.textContent === t);
        return r ? Number(r.dataset.msgId) : null;
    }, text);
    assert.ok(id, `message "${text}" is rendered`);
    return id;
}

const rowFor = async (page, text) => page.locator(rowSel(await idByText(page, text)));

/** Wait until the row for `text` carries the open/armed action-bar state. */
const waitOpen = (page, text) => page.waitForFunction((t) => {
    const r = [...document.querySelectorAll('#group-messages .chat-msg')]
        .find((x) => x.querySelector('.chat-bubble')?.textContent === t);
    if (!r || !r.classList.contains('is-actions-open') || !r.classList.contains('is-actions-armed')) return false;
    const bar = r.querySelector('.chat-msg-actions-bar');
    return bar && getComputedStyle(bar).opacity === '1';
}, text, { timeout: 10000 });

async function revealDesktop(page, text) {
    const row = await rowFor(page, text);
    await row.locator('.chat-bubble').click({ button: 'right' });
    await waitOpen(page, text);
    return row;
}

async function revealTouch(page, text) {
    const row = await rowFor(page, text);
    // The touch reveal only opens for pointerType 'touch' clicks; a
    // desktop context's tap() is unavailable, so dispatch one directly.
    await row.locator('.chat-bubble').evaluate((el) =>
        el.dispatchEvent(new PointerEvent('click', { bubbles: true, pointerType: 'touch' })));
    await waitOpen(page, text);
    return row;
}

function barState(row) {
    return row.evaluate((r) => {
        const bar = r.querySelector('.chat-msg-actions-bar');
        const cs = getComputedStyle(bar);
        return {
            opacity: cs.opacity,
            pointer: cs.pointerEvents,
            buttons: [...bar.querySelectorAll('button')].map((b) => ({
                cls: b.className,
                label: b.getAttribute('aria-label'),
                visible: b.getBoundingClientRect().width > 0,
            })),
        };
    });
}

const barGeometry = (page, id) => page.evaluate((i) => {
    const bar = document.querySelector(`#group-messages .chat-msg[data-msg-id="${i}"] .chat-msg-actions-bar`);
    const br = bar.getBoundingClientRect();
    const lr = document.getElementById('group-messages').getBoundingClientRect();
    return { l: br.left, r: br.right, t: br.top, b: br.bottom, w: br.width, h: br.height,
        ll: lr.left, lr: lr.right, vw: innerWidth, vh: innerHeight,
        docSw: document.documentElement.scrollWidth };
}, id);

async function waitGone(page, id) {
    await page.waitForFunction((i) => !document.querySelector(`#group-messages .chat-msg[data-msg-id="${i}"]`), id, { timeout: 10000 });
}

async function main() {
    browser = await launch();
    const app = await startRealApp();
    server = app.server; io = app.io;
    const origin = app.origin;

    for (const u of ['alice', 'bob']) await registerUser(origin, u);
    // Bob is a real touch browser: he must sign in first so his keys exist.
    const bob = await signIn(origin, 'bob', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const alice = await signIn(origin, 'alice');
    const A = alice.page, B = bob.page;
    await A.setViewportSize({ width: 1280, height: 800 });

    const token = await tokenFromPage(A);
    const users = await listUsersViaApi(origin, token);
    const group = await createGroupViaApi(origin, token, 'Actions');
    await addGroupMembersViaApi(origin, token, group.id, users.find((u) => u.username === 'bob').id);
    await refreshGroupList(A); await refreshGroupList(B);
    await openGroupByName(A, 'Actions');
    await openGroupByName(B, 'Actions');

    await step('reveal', async () => {
        await send(A, 'Reveal target');
        const row = await revealDesktop(A, 'Reveal target');
        const st = await barState(row);
        assert.equal(st.opacity, '1', 'the action bar is visible');
        assert.equal(st.pointer, 'auto', 'the action bar is clickable');
        assert.deepEqual(st.buttons.map((b) => b.label),
            ['Reply', 'Forward message', 'Add reaction', 'Copy message text', 'Delete message'],
            'the owner sees Reply, Forward, React, Copy and Delete');
        assert.equal(st.buttons.every((b) => b.visible), true, 'all action buttons have a box');
        assert.equal(await A.locator('#group-messages .chat-msg.is-actions-open').count(), 1, 'only one row is open');
        await shot(A, 'actions-desktop');

        await A.keyboard.press('Escape');
        await A.waitForFunction(() => !document.querySelector('#group-messages .chat-msg.is-actions-open'));
        assert.equal(await A.locator('#group-messages .chat-msg.is-actions-open').count(), 0, 'Escape closes the bar');

        await revealDesktop(A, 'Reveal target');
        await A.mouse.click(5, 5);
        await A.waitForFunction(() => !document.querySelector('#group-messages .chat-msg.is-actions-open'));
        assert.equal(await A.locator('#group-messages .chat-msg.is-actions-open').count(), 0, 'an outside click closes the bar');

        // Keyboard: focusing a (normally hidden) action button reveals the bar.
        const hiddenRow = await rowFor(A, 'Reveal target');
        assert.equal(await hiddenRow.evaluate((r) => r.classList.contains('is-actions-open')), false, 'bar is closed before focus');
        await hiddenRow.locator('.chat-msg-reply').focus();
        assert.equal(await hiddenRow.locator('.chat-msg-actions-bar').evaluate((b) => getComputedStyle(b).opacity), '1',
            'focus-within reveals the action bar to keyboard users');
        await A.evaluate(() => document.activeElement.blur());
    });

    await step('reply', async () => {
        await send(B, 'Reply target');
        await waitBubble(A, 'Reply target');

        let row = await revealDesktop(A, 'Reply target');
        await row.locator('.chat-msg-reply').click();
        await A.waitForSelector('#group-reply-preview.active');
        assert.equal((await A.textContent('#group-reply-preview .reply-preview-name')).trim(), 'Replying to bob', 'preview names the author');
        assert.equal((await A.textContent('#group-reply-preview .reply-preview-text')).trim(), 'Reply target', 'preview quotes the text');
        await A.click('#group-reply-preview .reply-preview-close');
        await A.waitForFunction(() => !document.querySelector('#group-reply-preview.active'));
        assert.equal(await A.locator('#group-reply-preview').textContent(), '', 'Cancel clears the preview');

        row = await revealDesktop(A, 'Reply target');
        await row.locator('.chat-msg-reply').click();
        await A.waitForSelector('#group-reply-preview.active');
        await send(A, 'Reply answer');
        assert.equal(await A.locator('#group-reply-preview.active').count(), 0, 'sending clears the reply preview');

        const answer = await rowFor(A, 'Reply answer');
        assert.equal(await answer.locator('.reply-quote-name').textContent(), 'bob', 'the quote names Bob');
        assert.equal(await answer.locator('.reply-quote-text').textContent(), 'Reply target', 'the quote shows the original text');
        const targetId = await idByText(A, 'Reply target');
        assert.equal(await answer.locator('.reply-quote').getAttribute('data-msg-id'), String(targetId), 'the quote links to the original');

        await answer.locator('.reply-quote').click();
        await A.waitForFunction((id) => document.querySelector(`#group-messages .chat-msg[data-msg-id="${id}"]`)?.classList.contains('reply-highlight'), targetId, { timeout: 5000 });
        assert.equal(await A.locator(`#group-messages .chat-msg[data-msg-id="${targetId}"].reply-highlight`).count(), 1, 'clicking the quote pulses the original');

        await waitBubble(B, 'Reply answer');
        await B.waitForFunction(() => [...document.querySelectorAll('#group-messages .reply-quote-text')]
            .some((e) => e.textContent === 'Reply target'), null, { timeout: 25000 });
    });

    await step('react', async () => {
        await send(A, 'React target');
        let row = await revealDesktop(A, 'React target');
        await row.locator('.chat-msg-react').click();
        await A.waitForSelector('.emoji-picker[role="dialog"]');
        await A.fill('.emoji-picker-search', 'thumbs up');
        await A.waitForSelector('.emoji-picker-emoji[data-id="+1"]');
        await A.click('.emoji-picker-emoji[data-id="+1"]');
        // The picker is never removed from the DOM — it just loses .active.
        await A.waitForFunction(() => !document.querySelector('.emoji-picker.active'));
        await A.waitForSelector(`${rowSel(await idByText(A, 'React target'))} .reaction-pill`);

        row = await rowFor(A, 'React target');
        let pill = row.locator('.reaction-pill');
        assert.equal(await pill.count(), 1, 'one reaction pill');
        assert.equal(await pill.getAttribute('data-emoji'), '👍', 'the thumbs-up reaction is stored');
        assert.equal(await pill.locator('.reaction-count').textContent(), '1', 'the count is 1');
        assert.equal(await pill.evaluate((b) => b.classList.contains('own')), true, 'Alice sees it as her own');
        assert.match(await pill.getAttribute('title'), /alice/);

        const rid = await idByText(A, 'React target');
        await B.waitForFunction((id) => {
            const p = document.querySelector(`#group-messages .chat-msg[data-msg-id="${id}"] .reaction-pill`);
            return p && p.querySelector('.reaction-count')?.textContent === '1';
        }, rid, { timeout: 25000 });
        const bPill = B.locator(`${rowSel(rid)} .reaction-pill`);
        assert.equal(await bPill.evaluate((b) => b.classList.contains('own')), false, "Bob does not own Alice's reaction");
        assert.match(await bPill.getAttribute('title'), /alice/);

        await pill.click();
        await A.waitForFunction((id) => !document.querySelector(`#group-messages .chat-msg[data-msg-id="${id}"] .reactions-row`), rid, { timeout: 10000 });
        await B.waitForFunction((id) => !document.querySelector(`#group-messages .chat-msg[data-msg-id="${id}"] .reactions-row`), rid, { timeout: 15000 });
        assert.equal(await A.locator(`${rowSel(rid)} .reactions-row`).count(), 0, 'toggling removes the reaction row');
    });

    await step('copy', async () => {
        await send(B, 'Copy target 42');
        await waitBubble(A, 'Copy target 42');
        await A.evaluate(() => {
            window.__copied = null;
            // The copy path uses navigator.clipboard when the context is secure,
            // otherwise the offscreen field + execCommand('copy'). Intercept both
            // so the test is independent of the secure-context flag.
            try {
                Object.defineProperty(navigator, 'clipboard', {
                    configurable: true,
                    value: { writeText: async (t) => { window.__copied = t; } },
                });
            } catch { /* non-configurable; the execCommand path below still applies */ }
            const orig = document.execCommand.bind(document);
            document.execCommand = (cmd) => {
                if (cmd === 'copy') { window.__copied = window.getSelection ? window.getSelection().toString() : null; return true; }
                return orig(cmd);
            };
        });
        const row = await revealDesktop(A, 'Copy target 42');
        await row.locator('.chat-msg-copy').click();
        await A.waitForFunction(() => window.__copied !== null && window.__copied !== '', null, { timeout: 10000 });
        await A.waitForSelector('.toast.success');
        assert.equal(await A.evaluate(() => window.__copied), 'Copy target 42', 'only the plain message text is copied');
        assert.equal(await A.textContent('.toast.success'), 'Message copied', 'the copy success toast is shown');
    });

    await step('delete-member', async () => {
        await send(A, 'Alice protected');
        await waitBubble(B, 'Alice protected');
        let row = await revealTouch(B, 'Alice protected');
        assert.equal(await row.locator('.chat-msg-delete').count(), 0, "a member cannot delete the owner's message");
        assert.equal(await row.locator('.chat-msg-reply').count(), 1, 'Reply is still available');
        assert.equal(await row.locator('.chat-msg-copy').count(), 1, 'Copy is still available');
        await row.locator('.chat-bubble').evaluate((el) => el.dispatchEvent(new PointerEvent('click', { bubbles: true, pointerType: 'touch' })));
        await B.waitForFunction((id) => !document.querySelector(`#group-messages .chat-msg[data-msg-id="${id}"].is-actions-open`), await idByText(B, 'Alice protected'));

        await send(B, 'Bob own delete');
        const ownId = await idByText(B, 'Bob own delete');
        row = await revealTouch(B, 'Bob own delete');
        await row.locator('.chat-msg-delete').click();
        await B.waitForSelector('#confirm-modal.active');
        assert.equal(await B.textContent('#confirm-modal-title'), 'Delete message', 'confirm title');
        assert.match(await B.textContent('#confirm-modal-message'), /cannot be undone/, 'confirm explains the deletion');
        await B.click('#confirm-modal-cancel');
        await B.waitForFunction(() => !document.querySelector('#confirm-modal.active'));
        assert.equal(await B.locator(rowSel(ownId)).count(), 1, 'Cancel keeps the message');

        await row.locator('.chat-msg-delete').click();
        await B.waitForSelector('#confirm-modal.active');
        await B.click('#confirm-modal-ok');
        await waitGone(B, ownId);
        await waitGone(A, ownId);
    });

    await step('delete-owner', async () => {
        await send(B, 'Bob delete by owner');
        await waitBubble(A, 'Bob delete by owner');
        const id = await idByText(A, 'Bob delete by owner');
        const row = await revealDesktop(A, 'Bob delete by owner');
        assert.equal(await row.locator('.chat-msg-delete').count(), 1, 'the owner can delete a member message');
        await row.locator('.chat-msg-delete').click();
        await A.waitForSelector('#confirm-modal.active');
        await A.click('#confirm-modal-ok');
        await waitGone(A, id);
        await waitGone(B, id);
    });

    await step('phone', async () => {
        await send(A, 'Phone target');
        await waitBubble(B, 'Phone target');
        const id = await idByText(B, 'Phone target');
        // Dismiss the first-identity Recovery Key banner if present: it
        // pushes the message list below the fold at small heights.
        await B.evaluate(() => document.querySelector('#recovery-key-offer-skip')?.click());
        await B.waitForFunction(() => !document.querySelector('#recovery-key-offer'), null, { timeout: 5000 }).catch(() => {});

        for (const [w, h] of [[390, 844], [320, 568]]) {
            await B.setViewportSize({ width: w, height: h });
            await sleep(300); // let the responsive layout settle before measuring
            const row = await revealTouch(B, 'Phone target');
            const st = await barState(row);
            assert.equal(st.opacity, '1', `${w}px: tap reveals the bar`);
            assert.equal(st.pointer, 'auto', `${w}px: the bar is tappable`);
            assert.equal(st.buttons.length, 4, `${w}px: incoming member row has Reply/Forward/React/Copy (no Delete)`);
            assert.equal(st.buttons.every((b) => b.visible), true, `${w}px: all action buttons have a box`);
            const geo = await barGeometry(B, id);
            assert.ok(geo.w > 0 && geo.h > 0, `${w}px: the bar has a size`);
            assert.ok(geo.l >= 0 && geo.r <= geo.vw && geo.t >= 0 && geo.b <= geo.vh, `${w}px: the bar is inside the viewport`);
            assert.ok(geo.l >= geo.ll - 1 && geo.r <= geo.lr + 1, `${w}px: the bar stays inside the message list`);
            assert.ok(geo.docSw <= geo.vw, `${w}px: no horizontal page scroll`);
            if (w === 390) await shot(B, 'actions-phone');
            await row.locator('.chat-bubble').evaluate((el) => el.dispatchEvent(new PointerEvent('click', { bubbles: true, pointerType: 'touch' })));
            await B.waitForFunction((i) => !document.querySelector(`#group-messages .chat-msg[data-msg-id="${i}"].is-actions-open`), id);
        }
    });

    await step('csp', async () => {
        await assertNoCsp(A, 'alice');
        await assertNoCsp(B, 'bob');
        assert.equal(cspProblems.length, 0, `console CSP problems: ${cspProblems.slice(0, 5).join(' | ')}`);
        await assertNoEmptyStyleAttrsInGroupUI(A);
        await assertNoEmptyStyleAttrsInGroupUI(B);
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
