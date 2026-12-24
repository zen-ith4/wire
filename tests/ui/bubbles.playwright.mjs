// tests/ui/bubbles.playwright.mjs
//
// Group message bubbles, end to end (messages go through the real composer,
// E2EE, and are decrypted from the other member's real browser).
//   empty    — a group with no messages shows the empty state, no bubbles
//   own      — own bubbles: class, side, avatar/name/time, dir=auto; date
//              separator + time element match the browser locale
//   other    — the peer's view flips "own": Bob's row is own on his page,
//              Alice's rows show bob as sender on hers
//   grouping — consecutive same-sender rows join (joined-prev/next, hidden
//              avatar+name); a peer message breaks both runs
//   links    — http(s) text becomes a safe .chat-link (target/rel, trailing
//              punctuation kept outside), malformed text stays plain
//   hostile  — markup/javascript: text is escaped, nothing executes
//   unicode  — RTL + CJK + emoji + newline survive, bubble carries dir=auto
//   long     — a 300-char unbroken word wraps inside the bubble; no page or
//              bubble horizontal overflow; messages stay in chronological order
//              and the newest is in view
//   reload   — reloading decrypts and repaints the same bubbles/grouping
//   phone    — 390x844 and 320x568: bubbles fit, both sides render, no overflow
//   csp      — zero CSP violations, no empty style="" in the group UI
//
//   node --env-file=tests/test.env tests/ui/bubbles.playwright.mjs   [STEPS=...]
//
// Steps are ordered and share the "Bubbles" group: run a subset in the listed
// order (empty is standalone).

import assert from 'node:assert/strict';
import {
    startRealApp, launch, registerUser, signIn, openGroupsTab, openGroupByName,
    createGroupViaApi, addGroupMembersViaApi, listUsersViaApi, tokenFromPage,
    refreshGroupList, reloadAndUnlock, send, shot, sleep, noHScroll, step, failures, log,
    assertNoCsp, assertNoEmptyStyleAttrsInGroupUI, cspProblems, SHOTS,
} from './_helpers.mjs';

let server = null, io = null, browser = null;
const UNI = 'سلام دنیا\n你好 世界 👋';
const LONG = 'W'.repeat(300);
const HOSTILE = '<img src=x onerror="window.__bubbleXss=1"> javascript:alert(1)';
const ORDER = [
    'Own first', 'Own second', 'Peer first', 'Own after peer', 'Own after peer two',
    'Peer second', 'Peer third', 'Docs https://example.com/a/b?x=1.', HOSTILE, UNI, LONG,
];

const row = (page, text) => page.locator('#group-messages .chat-msg', { hasText: text }).first();

/**
 * Snapshot every rendered bubble: text, own/grouping classes, sender, visible
 * meta/avatar, direction, time, and geometry relative to #group-messages.
 */
function rowInfo(page) {
    return page.$$eval('#group-messages .chat-msg', (rows) => {
        const c = document.getElementById('group-messages');
        const cr = c.getBoundingClientRect();
        const cs = getComputedStyle(c);
        const innerW = c.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
        return rows.map((r) => {
            const b = r.querySelector('.chat-bubble');
            // Hostname chips (R6.5) are not message text.
            const bClone = b ? b.cloneNode(true) : null;
            bClone?.querySelectorAll('.chat-link-host').forEach((n) => n.remove());
            const br = b?.getBoundingClientRect();
            const meta = r.querySelector('.chat-meta');
            const av = r.querySelector('.chat-avatar');
            const t = r.querySelector('.chat-meta .chat-time');
            return {
                text: bClone?.textContent ?? '',
                own: r.classList.contains('own'),
                jp: r.classList.contains('chat-msg--joined-prev'),
                jn: r.classList.contains('chat-msg--joined-next'),
                sender: r.querySelector('.chat-sender')?.textContent.trim() ?? '',
                senderClass: r.querySelector('.chat-sender')?.className ?? '',
                metaShown: !!meta && getComputedStyle(meta).display !== 'none',
                avatarShown: !!av && getComputedStyle(av).visibility !== 'hidden',
                dir: b?.getAttribute('dir'),
                flex: getComputedStyle(r).flexDirection,
                time: t?.getAttribute('datetime') ?? '',
                timeText: t?.textContent.trim() ?? '',
                timeTitle: t?.getAttribute('title') ?? '',
                bubble: br ? { l: br.left, r: br.right, w: br.width, sw: b.scrollWidth, cw: b.clientWidth } : null,
                center: br ? (br.left + br.right) / 2 : null,
                container: { l: cr.left, r: cr.right, center: (cr.left + cr.right) / 2, innerW, sw: c.scrollWidth, cw: c.clientWidth },
            };
        });
    });
}

async function main() {
    browser = await launch();
    const app = await startRealApp();
    server = app.server; io = app.io;
    const origin = app.origin;

    for (const u of ['alice', 'bob']) await registerUser(origin, u);
    const B = (await signIn(origin, 'bob')).page; // keys must exist before joining
    const A = (await signIn(origin, 'alice')).page;
    await A.setViewportSize({ width: 1280, height: 800 });

    const token = await tokenFromPage(A);
    const users = await listUsersViaApi(origin, token);
    const bobId = users.find((u) => u.username === 'bob').id;
    const bubbles = await createGroupViaApi(origin, token, 'Bubbles');
    await addGroupMembersViaApi(origin, token, bubbles.id, bobId);
    await createGroupViaApi(origin, token, 'Empty bubbles');
    await refreshGroupList(A);
    await refreshGroupList(B);
    await openGroupsTab(A);

    await step('empty', async () => {
        await openGroupByName(A, 'Empty bubbles');
        await A.waitForSelector('#group-messages .empty-state');
        assert.equal(await A.textContent('#group-messages .empty-state .title'), 'No messages yet', 'empty title');
        assert.equal(await A.textContent('#group-messages .empty-state .sub'), 'Say hello 👋', 'empty subtitle invites the first message');
        assert.equal(await A.locator('#group-messages .chat-msg').count(), 0, 'no bubbles in an empty group');
        assert.equal(await A.locator('#group-messages .dm-divider--date').count(), 0, 'no date divider yet');
    });

    await step('own', async () => {
        await openGroupByName(A, 'Bubbles');
        await send(A, 'Own first');
        await send(A, 'Own second');
        const rows = await rowInfo(A);
        const first = rows.find((r) => r.text === 'Own first');
        assert.ok(first, 'the own message is rendered');
        assert.equal(first.own, true, 'own message row has the own class');
        assert.equal(first.flex, 'row-reverse', 'own row lays out from the right');
        assert.equal(first.sender, '', 'own row does not repeat the sender name (R0.4)');
        assert.equal(first.metaShown && first.avatarShown, true, 'own avatar and meta are visible');
        assert.equal(first.dir, 'auto', 'bubble carries dir=auto');
        assert.ok(first.bubble && first.bubble.r > first.container.center, 'own bubble sits on the right half');
        assert.equal(first.timeText,
            await A.evaluate((iso) => new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }), first.time),
            'visible time matches the timestamp');
        assert.equal(first.timeTitle,
            await A.evaluate((iso) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }), first.time),
            'time title carries the full date/time');

        const divider = await A.$$eval('#group-messages .dm-divider--date', (els) => els.map((e) => ({
            role: e.getAttribute('role'), label: e.getAttribute('aria-label'), text: e.textContent.trim(),
            first: e === document.getElementById('group-messages').firstElementChild,
        })));
        assert.equal(divider.length, 1, 'one date separator for one calendar day');
        assert.equal(divider[0].role, 'separator', 'divider is a separator');
        assert.equal(divider[0].label,
            await A.evaluate((iso) => new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' }), first.time),
            'divider label is the local date');
        assert.equal(divider[0].text, divider[0].label, 'visible divider text matches its label');
        assert.equal(divider[0].first, true, 'the divider introduces the first message');
        await shot(A, 'bubbles-desktop');
    });

    await step('other', async () => {
        await openGroupByName(B, 'Bubbles');
        await send(B, 'Peer first');
        await A.waitForFunction(() => [...document.querySelectorAll('#group-messages .chat-bubble')]
            .some((e) => e.textContent.trim() === 'Peer first'), null, { timeout: 25000 });

        const onA = (await rowInfo(A)).find((r) => r.text === 'Peer first');
        assert.equal(onA.own, false, "Bob's message is not own for Alice");
        assert.equal(onA.flex, 'row', 'incoming row lays out from the left');
        assert.equal(onA.sender, 'bob', 'incoming row names Bob');
        assert.match(onA.senderClass, /chat-sender--c\d/, 'incoming sender gets a stable colour class');
        assert.equal(onA.metaShown && onA.avatarShown, true, 'incoming avatar and meta are visible');
        assert.ok(onA.center < onA.container.center, 'incoming bubble sits on the left half');

        const onB = await rowInfo(B);
        const bobOwn = onB.find((r) => r.text === 'Peer first');
        const aliceOnB = onB.find((r) => r.text === 'Own first');
        assert.equal(bobOwn.own, true, "Bob's message is own on his page");
        assert.equal(bobOwn.flex, 'row-reverse', 'own row is right-aligned on the peer page too');
        assert.equal(aliceOnB.own, false, "Alice's message is incoming on Bob's page");
        assert.equal(aliceOnB.sender, 'alice', "Bob sees Alice's name as the sender");
    });

    await step('grouping', async () => {
        await send(A, 'Own after peer');
        await send(A, 'Own after peer two');
        await send(B, 'Peer second');
        await send(B, 'Peer third'); // Bob's second message: joins his run
        await A.waitForFunction(() => {
            const get = (t) => [...document.querySelectorAll('#group-messages .chat-msg')]
                .find((r) => r.querySelector('.chat-bubble')?.textContent === t);
            const has = (t, c) => !!get(t)?.classList.contains(c);
            return has('Own first', 'chat-msg--joined-next')
                && has('Own second', 'chat-msg--joined-prev')
                && has('Own after peer', 'chat-msg--joined-next')
                && has('Own after peer two', 'chat-msg--joined-prev')
                && has('Peer second', 'chat-msg--joined-next')
                && has('Peer third', 'chat-msg--joined-prev')
                && !has('Peer first', 'chat-msg--joined-prev')
                && !has('Peer second', 'chat-msg--joined-prev');
        }, null, { timeout: 15000 });

        const rows = await rowInfo(A);
        const last = (t) => rows.find((r) => r.text === t);
        assert.equal(last('Own second').metaShown, false, 'a joined own row hides its name/time');
        assert.equal(last('Own second').avatarShown, false, 'a joined own row hides its avatar');
        assert.equal(last('Peer third').metaShown, false, 'a joined incoming row hides its name/time');
        assert.equal(last('Peer first').metaShown, true, 'the first of a run keeps its name');
        assert.equal(last('Peer third').sender, 'bob', 'the sender still exists in the DOM when joined');
        await shot(A, 'bubbles-grouped');
    });

    await step('links', async () => {
        await send(A, 'Docs https://example.com/a/b?x=1.');
        const link = row(A, 'Docs https://example.com').locator('.chat-link');
        assert.equal(await link.count(), 1, 'the URL becomes one link');
        assert.equal(await link.textContent(), 'https://example.com/a/b?x=1', 'trailing punctuation stays outside the link');
        assert.equal(await link.getAttribute('href'), 'https://example.com/a/b?x=1', 'href is the URL');
        assert.equal(await link.getAttribute('target'), '_blank', 'links open in a new tab');
        assert.match(await link.getAttribute('rel'), /noopener/, 'links are noopener');
        const bubbleText = await A.evaluate(() => {
            const el = [...document.querySelectorAll('#group-messages .chat-bubble')]
                .find((e) => e.textContent.includes('Docs https://example.com'));
            if (!el) return '';
            const c = el.cloneNode(true);
            c.querySelectorAll('.chat-link-host').forEach((n) => n.remove());
            return c.textContent;
        });
        assert.equal(bubbleText, 'Docs https://example.com/a/b?x=1.', 'bubble text keeps the punctuation');
    });

    await step('hostile', async () => {
        await send(A, HOSTILE);
        const hostile = row(A, '<img src=x');
        assert.equal(await hostile.locator('img, script').count(), 0, 'no markup element is created');
        assert.equal(await hostile.locator('.chat-link').count(), 0, 'javascript: is not linkified');
        assert.equal(await hostile.locator('.chat-bubble').textContent(), HOSTILE, 'markup renders as literal text');
        assert.equal(await A.evaluate(() => window.__bubbleXss), undefined, 'no handler ran');
    });

    await step('unicode', async () => {
        await send(A, UNI);
        const uni = (await rowInfo(A)).find((r) => r.text === UNI);
        assert.ok(uni, 'RTL/CJK/emoji text survives intact');
        assert.equal(uni.dir, 'auto', 'bubble still carries dir=auto');
        assert.equal(await row(A, 'سلام دنیا').locator('.chat-bubble').evaluate((b) => getComputedStyle(b).whiteSpace), 'pre-wrap', 'newlines are preserved by pre-wrap');
    });

    await step('long', async () => {
        await send(A, LONG);
        const rows = await rowInfo(A);
        const long = rows.find((r) => r.text === LONG);
        assert.ok(long, 'the long message is rendered');
        assert.equal(long.text.length, 300, 'all 300 characters are kept');
        assert.ok(long.bubble.sw <= long.bubble.cw + 1, `the bubble wraps instead of scrolling (${long.bubble.sw} <= ${long.bubble.cw})`);
        assert.ok(long.bubble.w <= long.container.innerW + 1, 'the bubble fits the message column');
        const pageScroll = await noHScroll(A);
        assert.ok(pageScroll.sw <= pageScroll.w && pageScroll.bodySw <= pageScroll.w, 'no horizontal page scroll');
        assert.deepEqual(rows.map((r) => r.text), ORDER, 'bubbles stay in chronological order');
        // content-visibility rows settle across frames; wait for the
        // scroll to land rather than sampling it mid-paint.
        await A.waitForFunction(() => {
            const el = document.getElementById('group-messages');
            return el && el.scrollTop + el.clientHeight >= el.scrollHeight - 2;
        }, null, { timeout: 10000 });
    });

    await step('reload', async () => {
        await reloadAndUnlock(A);
        await openGroupByName(A, 'Bubbles');
        await A.waitForFunction((n) => document.querySelectorAll('#group-messages .chat-msg').length === n, ORDER.length, { timeout: 30000 });
        const rows = await rowInfo(A);
        assert.deepEqual(rows.map((r) => r.text), ORDER, 'history decrypts and repaints in the same order');
        assert.equal(rows[0].own, true, 'own/incoming is preserved after reload');
        assert.equal(rows.find((r) => r.text === 'Peer first').own, false, 'incoming row is still incoming');
        assert.equal(rows.find((r) => r.text === 'Own second').jp, true, 'grouping is restored after reload');
        assert.equal(await A.locator('#group-messages .dm-divider--date').count(), 1, 'one divider after reload');
        assert.equal(await A.locator('#group-messages').evaluate((el) => el.textContent.includes('Waiting for encryption key')), false, 'no undecryptable placeholders');
    });

    await step('phone', async () => {
        for (const [w, h] of [[390, 844], [320, 568]]) {
            await A.setViewportSize({ width: w, height: h });
            await sleep(300); // let the responsive layout settle before measuring
            const rows = await rowInfo(A);
            assert.ok(rows.length >= ORDER.length, `${w}px: all bubbles are still rendered`);
            assert.ok(rows.some((r) => r.own) && rows.some((r) => !r.own), `${w}px: both sides are present`);
            for (const r of rows) {
                assert.ok(r.bubble, `${w}px: "${r.text.slice(0, 12)}" has a bubble`);
                assert.ok(r.bubble.l >= r.container.l - 1 && r.bubble.r <= r.container.r + 1,
                    `${w}px: bubble stays inside the message column (${r.bubble.l}..${r.bubble.r})`);
                assert.ok(r.bubble.w <= r.container.innerW + 1, `${w}px: bubble is not wider than the column`);
                assert.ok(r.bubble.sw <= r.bubble.cw + 1, `${w}px: bubble does not scroll sideways`);
            }
            assert.ok(rows[0].container.sw <= rows[0].container.cw + 1, `${w}px: the message list does not scroll sideways`);
            const s = await noHScroll(A);
            assert.ok(s.sw <= s.w && s.bodySw <= s.w, `${w}px: no horizontal page scroll`);
        }
        await shot(A, 'bubbles-phone');
        await A.setViewportSize({ width: 1280, height: 800 });
    });

    await step('csp', async () => {
        await assertNoCsp(A, 'alice');
        await assertNoCsp(B, 'bob');
        assert.equal(cspProblems.length, 0, `console CSP problems: ${cspProblems.slice(0, 5).join(' | ')}`);
        await assertNoEmptyStyleAttrsInGroupUI(A);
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
