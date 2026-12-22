// tests/ui/layout-matrix.playwright.mjs
//
// The Groups UI across viewport sizes and both layout breakpoints:
//   breakpoints — 1280/1101/1100/901/900/768/761/760/390/320: nav owner
//                 (sidebar vs bottom bar at 900), pane mode (two-pane vs
//                 single-pane overlay at 760), group-list width (348 vs 280 vs
//                 full), FAB placement, content ends above the bottom bar, no
//                 horizontal overflow.
//   panes-desktop— 1280/900/761: list + thread side by side, back hidden,
//                 thread fills the rest of the content; at 760 the same open
//                 thread becomes a full-content overlay with a visible Back.
//   panes-phone  — 390 and 320: the list is the landing screen, opening a row
//                 covers it with the thread, Back returns, both stay full width.
//   nav-keyboard — focusing the composer sets html.kb-open: the bottom bar
//                 animates out (stays display:flex, becomes invisible and
//                 un-hit-testable, slides below the viewport) while the
//                 composer settles at the bottom edge; blur restores it.
//   dialogs      — the create dialog is a centred card at 761 and a full-width
//                 bottom sheet at 760/320 (grab handle, top-only radius, docked
//                 bottom, both action buttons inside).
//   long-name    — a 100-char group name ellipsizes in the thread header without
//                 pushing the Back/Settings controls out, at 1280/900/390/320.
//   landscape    — 1000x480 (short landscape) gets the phone bottom bar by the
//                 height rule even though it is wider than 900; 1000x481 keeps
//                 the desktop sidebar; the two-pane thread/composer still fit.
//   csp          — zero CSP violations, no empty style="" in the group UI.
//
//   node --env-file=tests/test.env tests/ui/layout-matrix.playwright.mjs   [STEPS=...]
//
// Breakpoints live in public/css/responsive.css: nav at max-width:900px (plus
// short landscape), panes/dialogs at max-width:760px, list width at max-width:1100px.
// Steps are ordered and resize the same signed-in page.

import assert from 'node:assert/strict';
import {
    startRealApp, launch, registerUser, signIn, openGroupByName, createGroupViaApi,
    addGroupMembersViaApi, listUsersViaApi, tokenFromPage, refreshGroupList, send,
    shot, step, failures, log, assertNoCsp, assertNoEmptyStyleAttrsInGroupUI,
    cspProblems, SHOTS, ensureGroupsList, openCreateGroupDialog, closeDialog, noHScroll,
} from './_helpers.mjs';

let server = null, io = null, browser = null;
const ROWS = ['Matrix one', 'Matrix two', 'Matrix three'];
const LONG_NAME = 'L'.repeat(100);

/** Snapshot the shell + groups layout boxes and display states. */
const shell = (page) => page.evaluate(() => {
    const q = (s) => document.querySelector(s);
    const rect = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { l: r.left, r: r.right, t: r.top, b: r.bottom, w: r.width, h: r.height };
    };
    const content = q('#content-area');
    const side = q('.dm-layout .dm-sidebar');
    const lay = q('.dm-layout');
    const thread = q('#group-active-panel');
    const nav = q('#bottom-nav');
    const fab = q('#new-chat-fab');
    const back = q('[data-action="group-back"]');
    const cs = (el) => (el ? getComputedStyle(el) : null);
    return {
        vw: innerWidth, vh: innerHeight,
        docSw: document.documentElement.scrollWidth, bodySw: document.body.scrollWidth,
        content: { ...rect(content), padTop: cs(content).paddingTop, sw: content.scrollWidth, cw: content.clientWidth },
        layout: { ...rect(lay), pos: cs(lay).position, showing: lay.classList.contains('showing-thread') },
        side: { ...rect(side), display: cs(side).display, pos: cs(side).position, z: cs(side).zIndex },
        thread: { ...rect(thread), display: cs(thread).display, pos: cs(thread).position, z: cs(thread).zIndex },
        back: cs(back)?.display ?? null,
        fab: fab ? rect(fab) : null,
        nav: { ...rect(nav), display: cs(nav).display },
        appSidebar: cs(q('#sidebar')).display,
        msg: { ...rect(q('#group-messages')), ox: cs(q('#group-messages'))?.overflowY ?? null },
        composer: rect(q('.composer-wrapper')),
    };
});

/** Clear text-entry focus so the mobile shell's kb-open class (hides the bar) is not active. */
async function releaseFocus(page) {
    await page.evaluate(() => document.activeElement?.blur());
    await page.waitForFunction(() => !document.documentElement.classList.contains('kb-open'), null, { timeout: 5000 });
}

/** Wait until the nav owner, pane mode and list width match the breakpoint expectations. */
function waitMode(page, { phone, single, listWidth }) {
    return page.waitForFunction(({ phone, single, listWidth }) => {
        const bar = getComputedStyle(document.getElementById('bottom-nav')).display;
        const appSide = getComputedStyle(document.getElementById('sidebar')).display;
        const navOk = phone ? (bar === 'flex' && appSide === 'none') : (bar === 'none' && appSide !== 'none');
        if (!navOk) return false;
        // --vh is updated by viewport-fix.js on resize; wait for the app shell to
        // match the new viewport so stale-height measurements are not asserted.
        const app = document.querySelector('.app');
        if (!app || Math.abs(app.getBoundingClientRect().height - innerHeight) > 1.5) return false;
        if (phone) {
            const nav = document.getElementById('bottom-nav').getBoundingClientRect();
            if (Math.abs(nav.bottom - innerHeight) > 1.5) return false;
        }
        const lay = document.querySelector('.dm-layout');
        const side = document.querySelector('.dm-layout .dm-sidebar');
        const thread = document.getElementById('group-active-panel');
        const sw = side.getBoundingClientRect().width;
        const cw = document.getElementById('content-area').getBoundingClientRect().width;
        if (single) {
            if (lay.classList.contains('showing-thread') || getComputedStyle(thread).display !== 'none') return false;
            return Math.abs(sw - cw) < 1.5;
        }
        if (getComputedStyle(side).display === 'none' || getComputedStyle(thread).display === 'none') return false;
        return Math.abs(sw - listWidth) < 1.5;
    }, { phone, single, listWidth }, { timeout: 15000 });
}

/** Assert the invariant shell geometry: nav owner, panes, FAB, overflow. */
function checkShell(m, { phone, single, listWidth, tag }) {
    assert.equal(m.content.padTop, '0px', `${tag}: the groups route is flush (no page padding)`);
    assert.ok(m.docSw <= m.vw && m.bodySw <= m.vw, `${tag}: no page horizontal scroll (${m.docSw}/${m.bodySw} > ${m.vw})`);
    assert.ok(m.content.sw <= m.content.cw + 1, `${tag}: the content area does not scroll sideways`);
    if (phone) {
        assert.equal(m.nav.display, 'flex', `${tag}: the bottom bar is shown`);
        assert.equal(m.appSidebar, 'none', `${tag}: the desktop sidebar is hidden`);
        assert.ok(Math.abs(m.nav.l) < 1 && Math.abs(m.nav.r - m.vw) < 1, `${tag}: the bottom bar spans the viewport`);
        assert.ok(Math.abs(m.nav.t - m.content.b) < 1.5, `${tag}: content ends where the bottom bar starts (${m.content.b} vs ${m.nav.t})`);
        assert.ok(Math.abs(m.nav.b - m.vh) < 1.5, `${tag}: the bottom bar sits on the bottom edge (${m.nav.b} vs ${m.vh})`);
        assert.ok(m.nav.h > 0 && m.nav.h <= 80, `${tag}: the bottom bar has its own height (${m.nav.h})`);
    } else {
        assert.equal(m.nav.display, 'none', `${tag}: the bottom bar is hidden on desktop`);
        assert.notEqual(m.appSidebar, 'none', `${tag}: the desktop sidebar is shown`);
    }

    assert.ok(m.fab && m.fab.w > 0 && m.fab.h > 0, `${tag}: the new-chat FAB has a box`);
    assert.ok(m.fab.l >= m.side.l - 1 && m.fab.r <= m.side.r + 1, `${tag}: the FAB stays inside the list panel`);
    assert.ok(m.fab.t >= 0 && m.fab.b <= m.vh + 1, `${tag}: the FAB stays inside the viewport`);
    assert.ok(Math.abs(m.side.r - m.fab.r - 18) < 2, `${tag}: the FAB keeps its 18px right inset`);
    if (phone) assert.ok(m.fab.b <= m.nav.t + 1, `${tag}: the FAB is not covered by the bottom bar`);

    if (single) {
        assert.ok(Math.abs(m.side.w - m.content.w) < 1.5, `${tag}: the list panel is full content width (${m.side.w}/${m.content.w})`);
        assert.equal(m.thread.display, 'none', `${tag}: the thread is hidden until a group is opened`);
    } else {
        assert.ok(Math.abs(m.side.w - listWidth) < 1.5, `${tag}: list width ${m.side.w} (expected ${listWidth})`);
        assert.equal(m.thread.display, 'flex', `${tag}: the thread pane is shown beside the list`);
        assert.ok(Math.abs(m.thread.l - m.side.r) < 1.5, `${tag}: the thread starts where the list ends`);
        assert.ok(Math.abs(m.thread.r - m.content.r) < 1.5, `${tag}: the thread reaches the content edge`);
        assert.ok(Math.abs(m.thread.t - m.content.t) < 1.5 && Math.abs(m.thread.b - m.content.b) < 1.5, `${tag}: the thread fills the content height`);
        assert.ok(Math.abs(m.thread.w - (m.content.w - m.side.w)) < 2, `${tag}: the thread takes the remaining width`);
        assert.equal(m.back, 'none', `${tag}: Back is hidden beside the list`);
    }
}

async function main() {
    browser = await launch();
    const app = await startRealApp();
    server = app.server; io = app.io;
    const origin = app.origin;

    await registerUser(origin, 'alice');
    await registerUser(origin, 'bob');
    await signIn(origin, 'bob'); // keys must exist before being added to a group
    const A = (await signIn(origin, 'alice')).page;

    const token = await tokenFromPage(A);
    const users = await listUsersViaApi(origin, token);
    const bobId = users.find((u) => u.username === 'bob').id;
    const matrix = await createGroupViaApi(origin, token, 'Matrix');
    await addGroupMembersViaApi(origin, token, matrix.id, bobId);
    await createGroupViaApi(origin, token, LONG_NAME);
    await refreshGroupList(A);
    await openGroupByName(A, 'Matrix');
    for (const t of ROWS) await send(A, t);
    await releaseFocus(A);

    const CASES = [
        { w: 1280, h: 800, phone: false, single: false, list: 348 },
        { w: 1101, h: 800, phone: false, single: false, list: 348 },
        { w: 1100, h: 800, phone: false, single: false, list: 280 },
        { w: 901, h: 800, phone: false, single: false, list: 280 },
        { w: 900, h: 800, phone: true, single: false, list: 280 },
        { w: 768, h: 1024, phone: true, single: false, list: 280 },
        { w: 761, h: 900, phone: true, single: false, list: 280 },
        { w: 760, h: 900, phone: true, single: true, list: null },
        { w: 390, h: 844, phone: true, single: true, list: null },
        { w: 320, h: 568, phone: true, single: true, list: null },
    ];

    await step('breakpoints', async () => {
        for (const c of CASES) {
            await A.setViewportSize({ width: c.w, height: c.h });
            if (c.single) await ensureGroupsList(A); // Back out of the open thread on phones
            try {
                await waitMode(A, { phone: c.phone, single: c.single, listWidth: c.list });
            } catch (e) {
                const m = await shell(A);
                throw new Error(`${c.w}x${c.h}: mode wait failed: ${e.message} | nav=${m.nav.display} appSide=${m.appSidebar} side=${m.side.display}/${m.side.w} thread=${m.thread.display} showing=${m.layout.showing} content.w=${m.content.w}`);
            }
            const m = await shell(A);
            checkShell(m, { phone: c.phone, single: c.single, listWidth: c.list, tag: `${c.w}x${c.h}` });
            if (c.w === 1280) await shot(A, 'matrix-desktop');
        }
    });

    await step('panes-desktop', async () => {
        await A.setViewportSize({ width: 1280, height: 800 });
        await openGroupByName(A, 'Matrix');
        let m = await shell(A);
        assert.equal(m.layout.showing, true, 'the open group sets showing-thread');
        assert.equal(m.thread.pos, 'relative', 'desktop thread is a normal flex pane');
        checkShell(m, { phone: false, single: false, listWidth: 348, tag: '1280' });
        assert.ok(m.composer && m.composer.b <= m.content.b + 1, '1280: the composer stays at the bottom of the thread');

        for (const [w, h, list] of [[900, 800, 280], [761, 900, 280]]) {
            await A.setViewportSize({ width: w, height: h });
            await waitMode(A, { phone: true, single: false, listWidth: list });
            m = await shell(A);
            checkShell(m, { phone: true, single: false, listWidth: list, tag: `${w}` });
        }

        // Crossing 760 turns the very same open thread into a full-content overlay.
        await A.setViewportSize({ width: 760, height: 900 });
        await A.waitForFunction(() => {
            const t = document.getElementById('group-active-panel');
            return getComputedStyle(t).display !== 'none'
                && getComputedStyle(t).position === 'absolute'
                && document.querySelector('.dm-layout').classList.contains('showing-thread');
        }, null, { timeout: 15000 });
        m = await shell(A);
        assert.ok(Math.abs(m.thread.l - m.content.l) < 1.5 && Math.abs(m.thread.r - m.content.r) < 1.5, '760: the overlay covers the content width');
        assert.ok(Math.abs(m.thread.t - m.content.t) < 1.5 && Math.abs(m.thread.b - m.content.b) < 1.5, '760: the overlay covers the content height');
        assert.notEqual(m.back, 'none', '760: Back becomes visible in the overlay');
        assert.ok(Number(m.thread.z) > Number(m.side.z), '760: the overlay paints above the list underneath');
        await A.setViewportSize({ width: 1280, height: 800 });
    });

    await step('panes-phone', async () => {
        for (const [w, h] of [[390, 844], [320, 568]]) {
            await A.setViewportSize({ width: w, height: h });
            await ensureGroupsList(A);
            await waitMode(A, { phone: true, single: true, listWidth: null });
            let m = await shell(A);
            checkShell(m, { phone: true, single: true, listWidth: null, tag: `${w} list` });
            assert.equal(m.side.pos, 'absolute', `${w}: the list is an absolute full-size layer`);
            if (w === 390) await shot(A, 'matrix-phone-list');

            await openGroupByName(A, 'Matrix');
            await A.waitForFunction(() => {
                const t = document.getElementById('group-active-panel');
                return getComputedStyle(t).display !== 'none' && getComputedStyle(t).position === 'absolute';
            }, null, { timeout: 15000 });
            m = await shell(A);
            assert.equal(m.layout.showing, true, `${w}: the open thread sets showing-thread`);
            assert.ok(Math.abs(m.thread.l - m.content.l) < 1.5 && Math.abs(m.thread.r - m.content.r) < 1.5, `${w}: the thread covers the content width`);
            assert.ok(Math.abs(m.thread.b - m.content.b) < 1.5, `${w}: the thread reaches the content bottom`);
            assert.notEqual(m.back, 'none', `${w}: Back is visible in the thread`);
            assert.ok(m.composer && m.composer.l >= m.thread.l - 1 && m.composer.r <= m.thread.r + 1, `${w}: the composer fits the thread`);
            if (w === 390) await shot(A, 'matrix-phone-thread');

            await A.click('[data-action="group-back"]');
            await A.waitForFunction(() => {
                const lay = document.querySelector('.dm-layout');
                return !lay.classList.contains('showing-thread')
                    && getComputedStyle(document.getElementById('group-active-panel')).display === 'none';
            }, null, { timeout: 10000 });
            m = await shell(A);
            assert.ok(Math.abs(m.side.w - m.content.w) < 1.5, `${w}: Back restores the full-width list`);
        }
        await A.setViewportSize({ width: 1280, height: 800 });
    });

    await step('nav-keyboard', async () => {
        // While the on-screen keyboard is up (html.kb-open, set by
        // ui/mobile-shell.js on composer focus), the bottom nav bar
        // ANIMATES away — transform/opacity/visibility + a collapsing
        // negative margin — instead of snapping out with display:none.
        // It must stay display:flex (no layout reflow), leave no dead
        // strip above the keyboard, and come straight back on blur.
        await A.setViewportSize({ width: 390, height: 844 });
        await A.evaluate(() => document.activeElement?.blur());
        await A.waitForFunction(
            () => !document.documentElement.classList.contains('kb-open'),
            null, { timeout: 5000 }
        );

        await openGroupByName(A, 'Matrix');
        // Dismiss the first-identity Recovery Key banner if present: it
        // is transient onboarding, and its height would otherwise push
        // the composer off the bottom edge this step measures.
        await A.waitForTimeout(500);
        await A.evaluate(() => document.querySelector('#recovery-key-offer-skip')?.click());
        await A.waitForFunction(() => !document.querySelector('#recovery-key-offer'), null, { timeout: 5000 }).catch(() => {});
        // 390px is single-pane mode: the thread is a full-content overlay
        // with the composer at its bottom (same wait as panes-phone).
        await A.waitForFunction(() => {
            const t = document.getElementById('group-active-panel');
            return getComputedStyle(t).display !== 'none'
                && document.querySelector('.dm-layout').classList.contains('showing-thread');
        }, null, { timeout: 15000 });

        const navState = () => A.evaluate(() => {
            const nav = document.getElementById('bottom-nav');
            const cs = getComputedStyle(nav);
            const composer = document.querySelector('.composer-wrapper');
            const r = nav.getBoundingClientRect();
            return {
                kbOpen: document.documentElement.classList.contains('kb-open'),
                display: cs.display,
                visibility: cs.visibility,
                pointerEvents: cs.pointerEvents,
                navBottom: r.bottom,
                navTop: r.top,
                vh: innerHeight,
                composerBottom: composer ? composer.getBoundingClientRect().bottom : null,
            };
        });

        // Focus the composer: the keyboard-awareness handler flips
        // html.kb-open, which must hide the bar without removing it
        // from the layout flow.
        await A.focus('#group-input');
        await A.waitForFunction(
            () => document.documentElement.classList.contains('kb-open'),
            null, { timeout: 5000 }
        );

        const up = await navState();
        assert.equal(up.kbOpen, true, 'focusing the composer sets html.kb-open');
        assert.equal(up.display, 'flex', 'the bar animates out — it stays display:flex, not display:none');
        assert.equal(up.visibility, 'hidden', 'the hidden bar is not visible');
        assert.equal(up.pointerEvents, 'none', 'the hidden bar is not hit-testable');
        assert.ok(
            up.navBottom >= up.vh - 1,
            `the bar slides below the viewport (${up.navBottom} vs ${up.vh})`
        );
        assert.ok(
            up.composerBottom !== null && up.composerBottom <= up.vh + 1 && up.composerBottom > up.vh - 60,
            `the composer settles at the bottom edge, not above a dead nav strip (${up.composerBottom})`
        );
        await shot(A, 'matrix-nav-keyboard-open');

        // Blur: the bar comes back to the bottom edge.
        await A.evaluate(() => document.activeElement?.blur());
        await A.waitForFunction(
            () => !document.documentElement.classList.contains('kb-open'),
            null, { timeout: 5000 }
        );
        await A.waitForTimeout(800); // let any restore transition settle
        const down = await navState();
        assert.equal(down.display, 'flex', 'the bar is display:flex again');
        assert.equal(down.visibility, 'visible', 'the bar is visible again after blur');
        assert.ok(
            Math.abs(down.navBottom - down.vh) < 1.5,
            `the bar returns to the bottom edge (${down.navBottom} vs ${down.vh})`
        );
        assert.ok(
            down.composerBottom !== null && down.composerBottom <= down.vh + 1 && down.composerBottom >= down.vh - 120,
            `the composer returns below the restored bar (${down.composerBottom})`
        );

        await A.setViewportSize({ width: 1280, height: 800 });
    });

    await step('dialogs', async () => {
        const dialogInfo = (page) => page.evaluate(() => {
            const dlg = document.querySelector('dialog[open]');
            const panel = dlg.querySelector('.grp-dialog-panel');
            const rect = (el) => { const r = el.getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom, w: r.width, h: r.height }; };
            const cs = getComputedStyle(panel);
            const before = getComputedStyle(panel, '::before');
            return {
                vw: innerWidth, vh: innerHeight,
                dialog: rect(dlg), panel: rect(panel),
                tl: cs.borderTopLeftRadius, bl: cs.borderBottomLeftRadius,
                br: cs.borderBottomRightRadius, tr: cs.borderTopRightRadius,
                handleContent: before.content, handleW: before.width, handleH: before.height,
                buttons: [...panel.querySelectorAll('.grp-dialog-actions .btn')].map(rect),
            };
        });

        // 761: centred card, all four corners rounded, no grab handle.
        await A.setViewportSize({ width: 761, height: 900 });
        await openCreateGroupDialog(A);
        let d = await dialogInfo(A);
        assert.ok(d.panel.w < d.vw, `761: the dialog is narrower than the viewport (${d.panel.w})`);
        assert.ok(d.panel.l > 1 && d.panel.r < d.vw - 1, '761: the dialog is centred horizontally');
        assert.ok(d.panel.t > 1 && d.panel.b < d.vh - 1, '761: the dialog is not docked to an edge');
        assert.equal(d.tl, d.bl, '761: desktop card has a uniform radius');
        assert.equal(d.br, d.tr, '761: desktop card has a uniform radius');
        assert.notEqual(d.bl, '0px', '761: the card keeps its bottom corners rounded');
        assert.equal(d.handleContent, 'none', '761: no bottom-sheet grab handle on desktop');
        await closeDialog(A);

        // 760 and 320: full-width bottom sheet, top-only radius, handle shown.
        for (const [w, h] of [[760, 900], [320, 568]]) {
            await A.setViewportSize({ width: w, height: h });
            await openCreateGroupDialog(A);
            d = await dialogInfo(A);
            assert.ok(Math.abs(d.panel.l) < 1 && Math.abs(d.panel.r - w) < 1, `${w}: the sheet spans the full width (${d.panel.l}..${d.panel.r})`);
            assert.ok(Math.abs(d.panel.b - h) < 1, `${w}: the sheet is docked to the bottom`);
            assert.ok(d.panel.t >= 0 && d.panel.h <= h * 0.92 + 1, `${w}: the sheet stays under the 92% height cap (${d.panel.h})`);
            assert.equal(d.tl, '18px', `${w}: the sheet's top corners are rounded`);
            assert.equal(d.bl, '0px', `${w}: the sheet's bottom corners are square`);
            assert.equal(d.handleContent, '""', `${w}: the sheet renders a grab handle`);
            assert.equal(d.handleW, '38px', `${w}: the grab handle has its width`);
            assert.equal(d.buttons.length, 2, `${w}: Cancel and Create are present`);
            assert.ok(d.buttons.every((b) => b.w > 80 && b.l >= d.panel.l && b.r <= d.panel.r), `${w}: both actions stay inside the sheet`);
            const hs = await noHScroll(A);
            assert.ok(hs.sw <= hs.w && hs.bodySw <= hs.w, `${w}: the sheet causes no horizontal overflow`);
            if (w === 320) await shot(A, 'matrix-dialog-phone');
            await closeDialog(A);
            await releaseFocus(A);
        }
        await A.setViewportSize({ width: 1280, height: 800 });
    });

    await step('long-name', async () => {
        for (const [w, h] of [[320, 568], [390, 844], [900, 800], [1280, 800]]) {
            await A.setViewportSize({ width: w, height: h });
            await openGroupByName(A, LONG_NAME);
            const info = await A.evaluate(() => {
                const name = document.querySelector('.grp-top-main .chat-top-name');
                const settings = document.querySelector('#group-active-panel [data-action="group-settings"].btn-icon');
                const back = document.querySelector('[data-action="group-back"]');
                const content = document.getElementById('content-area').getBoundingClientRect();
                const rect = (el) => { const r = el.getBoundingClientRect(); return { l: r.left, r: r.right, w: r.width, h: r.height }; };
                const cs = getComputedStyle(name);
                return {
                    text: name.textContent,
                    sw: name.scrollWidth, cw: name.clientWidth,
                    overflow: cs.overflow, ellipsis: cs.textOverflow, nowrap: cs.whiteSpace,
                    settings: rect(settings), back: rect(back), backDisplay: getComputedStyle(back).display,
                    content: { l: content.left, r: content.right },
                    docSw: document.documentElement.scrollWidth, vw: innerWidth,
                };
            });
            assert.equal(info.text, LONG_NAME, `${w}: the full 100-char name is kept`);
            assert.equal(info.ellipsis, 'ellipsis', `${w}: the header title is ellipsized`);
            assert.equal(info.nowrap, 'nowrap', `${w}: the header title stays on one line`);
            assert.equal(info.overflow, 'hidden', `${w}: the header title clips instead of widening`);
            if (w <= 900) assert.ok(info.sw > info.cw, `${w}: the long title actually needs ellipsis (${info.sw} > ${info.cw})`);
            assert.ok(info.settings.w > 0 && info.settings.l >= info.content.l - 1 && info.settings.r <= info.content.r + 1, `${w}: Settings stays inside the header`);
            assert.equal(info.backDisplay !== 'none', w <= 760, `${w}: Back visibility follows the 760 breakpoint (${info.backDisplay})`);
            assert.ok(info.docSw <= info.vw, `${w}: the long name causes no horizontal overflow`);
        }
        await A.setViewportSize({ width: 1280, height: 800 });
    });

    await step('landscape', async () => {
        // 1000x481: wider than 900 and tall enough -> desktop sidebar.
        await A.setViewportSize({ width: 1000, height: 481 });
        await openGroupByName(A, 'Matrix');
        await waitMode(A, { phone: false, single: false, listWidth: 280 });
        let m = await shell(A);
        checkShell(m, { phone: false, single: false, listWidth: 280, tag: '1000x481' });

        // 1000x480: the short-landscape height rule swaps in the phone bottom bar.
        await A.setViewportSize({ width: 1000, height: 480 });
        await waitMode(A, { phone: true, single: false, listWidth: 280 });
        m = await shell(A);
        checkShell(m, { phone: true, single: false, listWidth: 280, tag: '1000x480' });
        assert.ok(m.msg && m.msg.h > 40, `1000x480: the message list keeps usable height (${m.msg?.h})`);
        assert.equal(m.msg.ox, 'auto', '1000x480: the message list owns the vertical scroll');
        assert.ok(m.composer && m.composer.h > 0 && m.composer.b <= m.content.b + 1, '1000x480: the composer stays inside the content');
        assert.ok(m.composer.r <= m.vw + 1, '1000x480: the composer does not overflow the viewport');
        await A.setViewportSize({ width: 1280, height: 800 });
    });

    await step('csp', async () => {
        await assertNoCsp(A, 'alice');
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
