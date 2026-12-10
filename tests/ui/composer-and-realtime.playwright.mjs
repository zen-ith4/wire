// tests/ui/composer-and-realtime.playwright.mjs
//
// Group composer input paths + live socket behaviour, end to end (messages are
// E2EE and sent through the real composer; reads happen in a second real browser).
//   send-button — the Send button sends text, clears the field and resets height
//   enter       — a plain physical Enter sends, without leaving a newline
//   shift-enter — Shift+Enter inserts a newline, does not send; the multi-line
//                 message sends intact and renders with pre-wrap
//   trim-empty  — surrounding whitespace is trimmed; Enter/Send on empty or
//                 whitespace-only input never posts a message and keeps the text
//   autogrow    — the textarea grows to the 140px clamp (scrolls after that) and
//                 collapses again after sending a multi-line message
//   typing      — "X is typing…" reaches the other member live, hides after the
//                 sender's silence, and the sender never sees their own indicator
//   live-message— a new message arrives on the open thread without a reload
//   live-reaction— a reaction reaches the other open thread live
//   live-delete — a deleted message disappears from both pages live
//   reconnect   — a message sent while a member's socket is offline is pulled in
//                 by the reconnect resync (and rendered exactly once)
//   phone       — 390x844 and 320x568: the composer fits, sends and shows no
//                 horizontal overflow
//   csp         — zero CSP violations, no empty style="" in the group UI
//
//   node --env-file=tests/test.env tests/ui/composer-and-realtime.playwright.mjs   [STEPS=...]
//
// Steps share the "Composer" group and are ordered. Alice is the owner, Bob the
// member; both are desktop contexts until the phone step resizes Alice.

import assert from 'node:assert/strict';
import {
    startRealApp, launch, registerUser, signIn, openGroupByName, createGroupViaApi,
    addGroupMembersViaApi, listUsersViaApi, tokenFromPage, refreshGroupList, send,
    shot, sleep, noHScroll, step, failures, log, assertNoCsp,
    assertNoEmptyStyleAttrsInGroupUI, cspProblems, SHOTS, waitBubble,
} from './_helpers.mjs';

let server = null, io = null, browser = null;
const rowSel = (id) => `#group-messages .chat-msg[data-msg-id="${id}"]`;

async function idByText(page, text) {
    const id = await page.evaluate((t) => {
        const r = [...document.querySelectorAll('#group-messages .chat-msg')]
            .find((x) => x.querySelector('.chat-bubble')?.textContent === t);
        return r ? Number(r.dataset.msgId) : null;
    }, text);
    assert.ok(id, `message "${text}" is rendered`);
    return id;
}

async function reveal(page, text) {
    const id = await idByText(page, text);
    const row = page.locator(rowSel(id));
    await row.locator('.chat-bubble').click({ button: 'right' });
    await page.waitForFunction((i) => {
        const r = document.querySelector(`#group-messages .chat-msg[data-msg-id="${i}"]`);
        const bar = r?.querySelector('.chat-msg-actions-bar');
        return r?.classList.contains('is-actions-open') && bar && getComputedStyle(bar).opacity === '1';
    }, id, { timeout: 10000 });
    return { id, row };
}

async function waitGone(page, id) {
    await page.waitForFunction((i) => !document.querySelector(`#group-messages .chat-msg[data-msg-id="${i}"]`), id, { timeout: 15000 });
}

const bubbleCount = (page) => page.locator('#group-messages .chat-msg').count();

/** Resolve true if a new row appears within `ms`, false if the deadline passes. */
async function appears(page, text, ms) {
    return page.waitForFunction((t) => [...document.querySelectorAll('#group-messages .chat-bubble')]
        .some((e) => e.textContent.trim() === t), text, { timeout: ms }).then(() => true).catch(() => false);
}

const inputState = (page, id = 'group-input') => page.$eval(`#${id}`, (el) => ({
    value: el.value,
    h: el.clientHeight,
    sh: el.scrollHeight,
    oy: getComputedStyle(el).overflowY,
    styleHeight: el.style.height,
}));

async function main() {
    browser = await launch();
    const app = await startRealApp();
    server = app.server; io = app.io;
    const origin = app.origin;

    for (const u of ['alice', 'bob']) await registerUser(origin, u);
    const B = (await signIn(origin, 'bob')).page; // keys must exist before joining
    const A = (await signIn(origin, 'alice')).page;
    await A.setViewportSize({ width: 1280, height: 800 });
    await B.setViewportSize({ width: 1280, height: 800 });

    const token = await tokenFromPage(A);
    const users = await listUsersViaApi(origin, token);
    const group = await createGroupViaApi(origin, token, 'Composer');
    await addGroupMembersViaApi(origin, token, group.id, users.find((u) => u.username === 'bob').id);
    await refreshGroupList(A); await refreshGroupList(B);
    await openGroupByName(A, 'Composer');
    await openGroupByName(B, 'Composer');

    await step('send-button', async () => {
        assert.equal(await A.locator('[data-action="group-send"]').isVisible(), true, 'the Send button is visible');
        await A.fill('#group-input', 'Sent with the button');
        await A.click('[data-action="group-send"]');
        await waitBubble(A, 'Sent with the button');
        const st = await inputState(A);
        assert.equal(st.value, '', 'a successful send clears the input');
        assert.ok(st.h < 80, `the input collapses after sending (clientHeight ${st.h})`);
        assert.equal(await A.locator('#group-messages .empty-state').count(), 0, 'the empty state is gone');
    });

    await step('enter', async () => {
        await A.fill('#group-input', 'Sent with Enter');
        await A.press('#group-input', 'Enter');
        await waitBubble(A, 'Sent with Enter');
        const st = await inputState(A);
        assert.equal(st.value, '', 'Enter sends and clears the input');
        assert.equal(st.value.includes('\n'), false, 'Enter did not leave a newline');
    });

    await step('shift-enter', async () => {
        await A.fill('#group-input', 'Line one');
        await A.press('#group-input', 'Shift+Enter');
        assert.equal((await inputState(A)).value, 'Line one\n', 'Shift+Enter inserts a newline');
        await A.type('#group-input', 'Line two');
        assert.equal((await inputState(A)).value, 'Line one\nLine two', 'the second line is typed below the first');

        // "Nothing was sent" — asserted by TEXT, not by row count: with
        // optimistic sends the previous message's placeholder and its
        // confirmed row can momentarily coexist (the socket echo renders
        // the real row before resolvePendingSend swaps the placeholder
        // out), which would make a bare row-count check flaky.
        const sentEarly = await A.waitForFunction(
            () => [...document.querySelectorAll('#group-messages .chat-bubble')]
                .some((e) => e.textContent.includes('Line two')),
            null, { timeout: 1000 }
        ).then(() => true).catch(() => false);
        assert.equal(sentEarly, false, 'Shift+Enter alone never sends');
        assert.equal((await inputState(A)).value, 'Line one\nLine two', 'the typed text is still there after Shift+Enter');

        await A.press('#group-input', 'Enter');
        await waitBubble(A, 'Line one\nLine two');
        const bubble = A.locator('#group-messages .chat-bubble').filter({ hasText: 'Line one' }).last();
        assert.equal(await bubble.textContent(), 'Line one\nLine two', 'both lines survive the send');
        assert.equal(await bubble.evaluate((b) => getComputedStyle(b).whiteSpace), 'pre-wrap', 'the bubble preserves the newline');
        await shot(A, 'composer-desktop');
    });

    await step('trim-empty', async () => {
        const posts = [];
        const onReq = (r) => {
            if (r.method() === 'POST' && /\/api\/groups\/\d+\/messages$/.test(new URL(r.url()).pathname)) posts.push(r.url());
        };
        A.on('request', onReq);
        try {
            await A.fill('#group-input', '  padded text  ');
            await A.press('#group-input', 'Enter');
            await waitBubble(A, 'padded text');
            const padded = await A.$$eval('#group-messages .chat-bubble', (els) => els.map((e) => e.textContent).filter((t) => t.includes('padded')));
            assert.deepEqual(padded, ['padded text'], 'surrounding whitespace is trimmed');
            assert.equal(await A.locator('#group-messages .chat-bubble', { hasText: 'padded text' }).count(), 1, 'the trimmed text is shown once');

            // Wait until the "padded text" send has fully settled (its
            // optimistic placeholder swapped for the real row) BEFORE
            // zeroing the POST counter — otherwise the still-in-flight
            // POST lands after the reset and falsely looks like an
            // empty-send POST.
            await A.waitForFunction(
                () => !document.querySelector('#group-messages .chat-msg.pending-send'),
                null, { timeout: 15000 }
            );
            const before = await bubbleCount(A);
            posts.length = 0;
            await A.focus('#group-input');
            await A.press('#group-input', 'Enter'); // empty field
            await A.fill('#group-input', '   ');
            await A.click('[data-action="group-send"]'); // whitespace only
            assert.equal(await bubbleCount(A), before, 'empty/whitespace sends add no row');
            assert.equal((await inputState(A)).value, '   ', 'a rejected whitespace-only send keeps the text');
            assert.equal(posts.length, 0, 'no message POST is made for empty/whitespace input');
        } finally {
            A.off('request', onReq);
        }
        await A.fill('#group-input', '');
    });

    await step('autogrow', async () => {
        const lines = Array.from({ length: 14 }, (_, i) => `Auto line ${i + 1}`);
        await A.fill('#group-input', lines.join('\n'));
        const busy = await inputState(A);
        assert.ok(busy.h <= 145, `the textarea is clamped to ~140px (clientHeight ${busy.h})`);
        assert.ok(busy.sh > busy.h, 'the overflowing text scrolls inside the textarea');
        assert.equal(busy.oy, 'auto', 'the overflow is scrollable');

        await A.press('#group-input', 'Enter');
        await waitBubble(A, lines.join('\n'));
        const after = await inputState(A);
        assert.ok(after.h < 80, `the textarea collapses again after sending (clientHeight ${after.h})`);
        assert.equal(after.oy, 'hidden', 'the collapsed textarea no longer scrolls');
    });

    await step('typing', async () => {
        const active = () => A.evaluate(() => document.getElementById('group-typing-indicator')?.classList.contains('active'));

        await A.focus('#group-input');
        await A.type('#group-input', 'H');
        await B.waitForFunction(() => document.getElementById('group-typing-indicator')?.classList.contains('active'), null, { timeout: 10000 });
        assert.match((await B.textContent('#group-typing-indicator')).trim(), /^alice is typing…$/, 'Bob sees Alice typing');
        assert.equal(await active(), false, 'Alice never sees her own typing indicator');
        await B.waitForFunction(() => !document.getElementById('group-typing-indicator')?.classList.contains('active'), null, { timeout: 12000 });

        await A.fill('#group-input', ''); // stop + clear
        await B.focus('#group-input');
        await B.type('#group-input', 'H');
        await A.waitForFunction(() => document.getElementById('group-typing-indicator')?.classList.contains('active'), null, { timeout: 10000 });
        assert.match((await A.textContent('#group-typing-indicator')).trim(), /^bob is typing…$/, 'Alice sees Bob typing');
        await B.fill('#group-input', '');
        await A.waitForFunction(() => !document.getElementById('group-typing-indicator')?.classList.contains('active'), null, { timeout: 10000 });
    });

    await step('live-message', async () => {
        await send(B, 'Live from bob');
        await waitBubble(A, 'Live from bob'); // arrives without any reload
        assert.equal(await A.locator('#group-messages .chat-bubble', { hasText: 'Live from bob' }).count(), 1, 'rendered once on the open thread');
        const row = A.locator('#group-messages .chat-msg', { hasText: 'Live from bob' });
        assert.equal(await row.count(), 1, 'the live row is an incoming message');
    });

    await step('live-reaction', async () => {
        const { id, row } = await reveal(B, 'Live from bob');
        await row.locator('.chat-msg-react').click();
        await B.waitForSelector('.emoji-picker[role="dialog"]');
        await B.fill('.emoji-picker-search', 'thumbs up');
        await B.waitForSelector('.emoji-picker-emoji[data-id="+1"]');
        await B.click('.emoji-picker-emoji[data-id="+1"]');
        await B.waitForFunction(() => !document.querySelector('.emoji-picker.active'), null, { timeout: 10000 });
        await B.waitForSelector(`${rowSel(id)} .reaction-pill[data-emoji="👍"]`);
        await A.waitForSelector(`${rowSel(id)} .reaction-pill[data-emoji="👍"]`, { timeout: 25000 });
        const pill = A.locator(`${rowSel(id)} .reaction-pill[data-emoji="👍"]`);
        assert.equal(await pill.locator('.reaction-count').textContent(), '1', 'the reaction arrives live');
        assert.match(await pill.getAttribute('title'), /bob/);
    });

    await step('live-delete', async () => {
        const { id, row } = await reveal(B, 'Live from bob');
        await row.locator('.chat-msg-delete').click();
        await B.waitForSelector('#confirm-modal.active');
        await B.click('#confirm-modal-ok');
        await waitGone(B, id);
        await waitGone(A, id);
        assert.equal(await A.locator('#group-messages .chat-bubble', { hasText: 'Live from bob' }).count(), 0, 'the deleted message disappears on the other page');
    });

    await step('reconnect', async () => {
        const setSocket = (fn) => A.evaluate(async (action) => {
            const m = await import('/js/core/socket.js');
            const s = m.getSocket();
            if (!s) return false;
            if (action === 'off') s.disconnect(); else s.connect();
            return true;
        }, fn);
        assert.equal(await setSocket('off'), true, 'a socket exists');
        await A.waitForFunction(async () => {
            const m = await import('/js/core/socket.js');
            return m.getSocket()?.connected === false;
        }, null, { timeout: 10000 });

        await send(B, 'Offline catchup');
        const leaked = await appears(A, 'Offline catchup', 1500);
        assert.equal(leaked, false, 'a disconnected member does not receive the live event');

        await setSocket('on');
        await A.waitForFunction(async () => {
            const m = await import('/js/core/socket.js');
            return m.getSocket()?.connected === true;
        }, null, { timeout: 15000 });
        await waitBubble(A, 'Offline catchup'); // pulled in by the reconnect resync
        assert.equal(await A.locator('#group-messages .chat-bubble', { hasText: 'Offline catchup' }).count(), 1, 'the missed message is rendered exactly once');
        assert.equal(await B.locator('#group-messages .chat-bubble', { hasText: 'Offline catchup' }).count(), 1, 'the sender still sees one copy');
    });

    await step('phone', async () => {
        for (const [w, h] of [[390, 844], [320, 568]]) {
            await A.setViewportSize({ width: w, height: h });
            await sleep(300); // let the responsive layout settle before measuring
            if (!(await A.locator('#group-input').isVisible().catch(() => false))) await openGroupByName(A, 'Composer');
            const geo = await A.evaluate(() => {
                const rect = (sel) => {
                    const b = document.querySelector(sel)?.getBoundingClientRect();
                    return b ? { l: b.left, r: b.right, t: b.top, b: b.bottom, w: b.width, h: b.height } : null;
                };
                return {
                    vw: innerWidth, vh: innerHeight, docSw: document.documentElement.scrollWidth,
                    area: rect('#group-input-area'), input: rect('#group-input'),
                    send: rect('[data-action="group-send"]'), emoji: rect('[data-action="group-emoji"]'),
                };
            });
            for (const key of ['area', 'input', 'send', 'emoji']) {
                assert.ok(geo[key] && geo[key].w > 0 && geo[key].h > 0, `${w}px: ${key} has a box`);
                assert.ok(geo[key].l >= 0 && geo[key].r <= geo.vw + 1, `${w}px: ${key} stays inside the viewport (${geo[key].l}..${geo[key].r})`);
            }
            assert.ok(geo.input.w > 40, `${w}px: the textarea keeps usable width`);
            assert.ok(geo.docSw <= geo.vw, `${w}px: no horizontal page scroll`);
            const s = await noHScroll(A);
            assert.ok(s.sw <= s.w && s.bodySw <= s.w, `${w}px: no horizontal overflow`);

            await A.fill('#group-input', `Phone ${w}`);
            await A.click('[data-action="group-send"]');
            await waitBubble(A, `Phone ${w}`);
            assert.equal((await inputState(A)).value, '', `${w}px: the phone Send button clears the input`);
        }
        await shot(A, 'composer-phone');
        await A.setViewportSize({ width: 1280, height: 800 });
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
