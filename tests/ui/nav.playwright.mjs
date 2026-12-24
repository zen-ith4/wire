// tests/ui/nav.playwright.mjs
//
// Groups UI navigation: the sidebar (desktop) and the bottom tab bar (phone),
// at 320 / 390 / 768 / 1280 px:
//   order   — sidebar top-to-bottom and bottom bar left-to-right are
//             Files, Messages, Groups, Settings (Groups sits between Messages and Settings)
//   off     — with the feature toggled off (separate server, GROUPS_ENABLED=false):
//             3 items, no Groups link/tab, the groups API is gone (404)
//   active  — clicking/tapping a tab moves the active state and swaps the view
//   keyboard — bottom bar buttons are tabbable in DOM order; sidebar links are focusable
//   csp     — zero CSP violations, no empty style="" attributes
//
//   node --env-file=tests/test.env tests/ui/nav.playwright.mjs   [STEPS=order,off,...]
//
// The nav swap breakpoint is @media (max-width:900px) in public/css/responsive.css,
// so 768 px already renders the phone bottom bar.

import assert from 'node:assert/strict';
import {
    startRealApp,
    launch,
    registerUser,
    signIn,
    startGroupsOffServer,
    shot,
    noHScroll,
    step,
    failures,
    log,
    assertNoCsp,
    assertNoEmptyStyleAttrsInGroupUI,
    cspProblems,
    SHOTS,
} from './_helpers.mjs';

const EXPECTED = ['files', 'messages', 'groups', 'settings'];
const EXPECTED_OFF = ['files', 'messages', 'settings'];
const phoneWidths = [320, 390, 768];
const desktopWidths = [1280];

let server = null;
let io = null;
let browser = null;
let offServer = null;
let davePage = null; // set in the 'off' step

/** No truncated labels and every item inside the viewport, for whichever nav is shown. */
async function assertNavLabels(page, { phone }) {
    const sel = phone ? '.bottom-nav-item .bottom-nav-label' : '#nav-links .nav-link > span:not(.nav-badge)';
    const items = phone ? '.bottom-nav-item' : '#nav-links .nav-link';
    const report = await page.evaluate((sels) => {
        const [labelSel, itemSel] = sels;
        const labels = [...document.querySelectorAll(labelSel)];
        const items = [...document.querySelectorAll(itemSel)];
        return {
            truncated: labels.map((e) => e.scrollWidth > e.clientWidth + 1),
            inside: items.every((e) => {
                const r = e.getBoundingClientRect();
                return r.right <= window.innerWidth + 0.5 && r.left >= -0.5;
            }),
            count: items.length,
        };
    }, [sel, items]);
    assert.deepEqual(report.truncated, new Array(report.count).fill(false),
        `${report.count} nav labels: truncated=${report.truncated.join(',')}`);
    assert.equal(report.inside, true, 'every nav item is inside the viewport');
}

/** Assert one viewport's nav: correct owner, order, labels, no sideways scroll. */
async function assertNavAt(page, width, { groupsEnabled, tag }) {
    const phone = width < 900; // responsive.css: @media (max-width:900px)
    const expected = groupsEnabled ? EXPECTED : EXPECTED_OFF;
    await page.waitForFunction((isPhone) => {
        const bar = getComputedStyle(document.getElementById('bottom-nav')).display;
        const side = getComputedStyle(document.querySelector('.sidebar')).display;
        return (isPhone && bar === 'flex' && side === 'none')
            || (!isPhone && bar === 'none' && side !== 'none');
    }, phone, { timeout: 15000 });
    const order = phone
        ? await page.$$eval('.bottom-nav-item', (els) =>
            els.map((n) => ({ v: n.dataset.view, x: n.getBoundingClientRect().left }))
              .sort((a, b) => a.x - b.x).map((n) => n.v))
        : await page.$$eval('#nav-links .nav-link', (els) => els.map((n) => n.dataset.view).filter((v) => !v.startsWith('admin-')));
    assert.deepEqual(order, expected, `${tag} (${width}px): nav order`);
    assertNavLabels(page, { phone });
    const m = await noHScroll(page);
    assert.ok(m.sw <= m.w && m.bodySw <= m.w, `${tag} (${width}px): no horizontal scroll (scrollWidth ${m.sw} > ${m.w})`);
}

async function main() {
    browser = await launch();
    const app = await startRealApp();
    server = app.server;
    io = app.io;
    const origin = app.origin;
    await registerUser(origin, 'alice');
    const alice = await signIn(origin, 'alice');
    const A = alice.page;

    await step('order', async () => {
        for (const w of [...desktopWidths, ...phoneWidths]) {
            const height = w === 320 ? 568 : w === 390 ? 844 : w === 768 ? 1024 : 800;
            await A.setViewportSize({ width: w, height });
            await assertNavAt(A, w, { groupsEnabled: true, tag: `groups on` });
            if (w === 1280) await shot(A, 'nav-desktop');
            if (w === 390) await shot(A, 'nav-phone');
        }
    });

    await step('off', async () => {
        offServer = await startGroupsOffServer();
        await registerUser(offServer.origin, 'dave');
        const dave = await signIn(offServer.origin, 'dave');
        davePage = dave.page;
        const D = dave.page;
        await D.setViewportSize({ width: 1280, height: 800 });
        await assertNavAt(D, 1280, { groupsEnabled: false, tag: `groups off` });
        assert.equal(await D.locator('#nav-links .nav-link[data-view="groups"]').count(), 0,
            'no Groups link in the sidebar when the feature is off');
        await D.setViewportSize({ width: 390, height: 844 });
        await assertNavAt(D, 390, { groupsEnabled: false, tag: `groups off` });
        const r = await fetch(`${offServer.origin}/api/groups`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: 'should not exist' }),
        });
        assert.equal(r.status, 404, 'POST /api/groups is 404 when the feature is off');
        await shot(D, 'nav-off-phone');
    });

    await step('active', async () => {
        await A.setViewportSize({ width: 1280, height: 800 });
        // desktop: click Groups -> it becomes active, the group list renders
        await A.click('.nav-link[data-view="groups"]');
        await A.waitForSelector('#group-list');
        assert.equal(await A.$eval('.nav-link.active', (e) => e.dataset.view), 'groups',
            'the Groups link carries the active class');
        assert.equal(await A.locator('#nav-links .nav-link.active').count(), 1,
            'exactly one nav link is active');
        // click Messages -> active moves, group list disappears
        await A.click('.nav-link[data-view="messages"]');
        assert.equal(await A.$eval('.nav-link.active', (e) => e.dataset.view), 'messages',
            'the active class moved to Messages');
        assert.equal(await A.locator('#group-list').isVisible(), false,
            'the group list is gone after leaving Groups');
        // phone: tap the Groups tab -> active tab + hash + list
        await A.setViewportSize({ width: 390, height: 844 });
        await A.click('.bottom-nav-item[data-view="groups"]');
        await A.waitForSelector('#group-list');
        assert.equal(await A.$eval('.bottom-nav-item.active', (e) => e.dataset.view), 'groups',
            'the active bottom-bar tab is Groups');
        assert.equal(await A.evaluate(() => location.hash), '#groups', 'hash is #groups after navigation');
        assert.equal(await A.locator('.bottom-nav-item.active').count(), 1,
            'exactly one bottom-bar tab is active');
    });

    await step('keyboard', async () => {
        // phone: the bottom bar buttons are tabbable, in DOM order
        await A.setViewportSize({ width: 390, height: 844 });
        await A.focus('.bottom-nav-item[data-view="files"]');
        const order = [];
        for (let i = 0; i < 3; i++) {
            await A.keyboard.press('Tab');
            order.push(await A.evaluate(() => document.activeElement?.dataset?.view ?? null));
        }
        assert.deepEqual(order, ['messages', 'groups', 'settings'],
            'Tab moves through the bottom bar in order: files -> messages -> groups -> settings');
        // desktop: all sidebar links expose link semantics and are focusable
        await A.setViewportSize({ width: 1280, height: 800 });
        const links = await A.$$eval('#nav-links .nav-link', (els) => els.map((e) => ({
            view: e.dataset.view, role: e.getAttribute('role'), tab: e.tabIndex,
        })));
        assert.deepEqual(links.map((l) => l.view), EXPECTED, 'all primary sidebar links are present');
        for (const l of links) {
            assert.equal(l.role, 'link', `${l.view}: the sidebar link has link semantics`);
            assert.equal(l.tab, 0, `${l.view}: the sidebar link is in the tab order`);
        }
        assert.equal(await A.evaluate(() => {
            const el = document.querySelector('#nav-links .nav-link[data-view="groups"]');
            el.focus();
            return document.activeElement === el;
        }), true, 'the sidebar nav links are keyboard-focusable');

        // Enter activates every link exactly like a click (hash + active state).
        for (const view of EXPECTED) {
            await A.evaluate((v) => document.querySelector(`#nav-links .nav-link[data-view="${v}"]`).focus(), view);
            await A.keyboard.press('Enter');
            await A.waitForFunction((v) => location.hash === `#${v}`
                && document.querySelector('#nav-links .nav-link.active')?.dataset.view === v,
            view, { timeout: 15000 });
        }
        // Space activates too, and leaves Groups open for the CSP step.
        await A.evaluate(() => document.querySelector('#nav-links .nav-link[data-view="groups"]').focus());
        await A.keyboard.press('Space');
        await A.waitForFunction(() => location.hash === '#groups'
            && document.querySelector('#nav-links .nav-link.active')?.dataset.view === 'groups',
        null, { timeout: 15000 });
        assert.equal(await A.locator('#nav-links .nav-link.active').count(), 1,
            'exactly one sidebar link is active after keyboard activation');

        // The fix includes a visible :focus-visible style, not only focusability.
        const focusRule = await A.evaluate(() => {
            const find = (rules) => {
                for (const rule of rules) {
                    if (rule.selectorText?.includes('.nav-link:focus-visible')) return rule.cssText;
                    const nested = rule.styleSheet?.cssRules || rule.cssRules;
                    if (nested) {
                        const hit = find(nested);
                        if (hit) return hit;
                    }
                }
                return null;
            };
            for (const sheet of document.styleSheets) {
                try {
                    const hit = find(sheet.cssRules);
                    if (hit) return hit;
                } catch { /* cross-origin sheet */ }
            }
            return null;
        });
        assert.ok(focusRule, 'sidebar links have a visible :focus-visible style');
    });

    await step('csp', async () => {
        await assertNoCsp(alice.page, 'alice');
        if (offServer) await assertNoCsp(davePage, 'dave');
        assert.equal(cspProblems.length, 0, `console CSP problems: ${cspProblems.slice(0, 5).join(' | ')}`);
        // Group UI (group view + open dialogs) must not carry inline styles.
        await assertNoEmptyStyleAttrsInGroupUI(A);
        if (offServer) await assertNoEmptyStyleAttrsInGroupUI(davePage);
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
    if (offServer) await offServer.stop().catch(() => {});
}

if (failures.length) {
    console.error('\nFAILED:\n - ' + failures.join('\n - '));
    process.exit(1);
}
log('ALL PASSED. Screenshots in', SHOTS);
process.exit(0);
