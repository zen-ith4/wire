// tests/ui/group-list.playwright.mjs
//
// Groups list (the left conversation pane of the Groups view):
//   loading — the list shows "Loading…" while /api/groups is in flight
//   empty   — no groups: "No groups yet" + a working "New group" CTA
//   error   — a failed /api/groups shows "Couldn’t load groups" + Try again, and
//             Try again recovers once the request succeeds
//   filter  — the search box filters by name and shows a "No matches" state
//   active  — the opened group's row is highlighted (aria-selected) and rows
//             open by click and by Enter/Space
//   preview — a row shows "You: …" after sending, then updates live to
//             "bob: …" when another member sends (2 real users, E2EE)
//   scroll  — 35+ groups make the list scroll vertically with no sideways scroll
//   unicode — long names ellipsize; RTL / CJK / emoji names render intact
//   hostile — markup-looking names render as text (no img/script/b injected)
//   csp     — zero CSP violations, no empty style="" attributes in the group UI
//
//   node --env-file=tests/test.env tests/ui/group-list.playwright.mjs   [STEPS=...]
//
// STEPS=name,name skips the others. Steps are ordered: `active` and `preview`
// reuse the groups/data created by `filter`, so run those together when
// debugging a subset.
//
// Group creation for bulk/edge-case names uses the REST endpoint; every message
// is still sent through the real composer (the text is end-to-end encrypted).

import assert from 'node:assert/strict';
import {
    startRealApp,
    launch,
    registerUser,
    signIn,
    createGroupViaApi,
    tokenFromPage,
    refreshGroupList,
    openGroupsTab,
    openGroupByName,
    send,
    shot,
    noHScroll,
    step,
    failures,
    log,
    assertNoCsp,
    assertNoEmptyStyleAttrsInGroupUI,
    cspProblems,
    sleep,
    SHOTS,
} from './_helpers.mjs';

let server = null;
let io = null;
let browser = null;

const LONG_NAME = 'Long group name for ellipsis checking '.repeat(3).slice(0, 100).trim();

/** Create a group through the real "New group" dialog (Alice is signed in as A). */
async function createGroupThroughUi(page, name, { withBob = false } = {}) {
    await page.click('#new-chat-fab');
    await page.click('[data-fab-action="group"]');
    await page.waitForSelector('#new-group-create:not([disabled])');
    await page.fill('#new-group-name', name);
    if (withBob) await page.locator('#new-group-list .grp-picker-row', { hasText: 'bob' }).click();
    await page.click('#new-group-create');
    await page.waitForSelector('#group-input');
    await sleep(1200);
}

const rowByText = (page, text) => page.locator('#group-list .group-row', { hasText: text }).first();
const nameByText = (page, text) => page.locator('#group-list .group-row .dm-conv-name', { hasText: text }).first();

/** Open the Groups view only when it is not already rendered (idempotent). */
async function ensureList(page) {
    if (await page.locator('#group-list').count()) return;
    await openGroupsTab(page);
}

/** The preview text of the row whose name matches exactly. */
async function previewOf(page, name) {
    return page.evaluate((n) => {
        const row = [...document.querySelectorAll('#group-list .group-row')]
            .find((r) => r.querySelector('.dm-conv-name')?.textContent === n);
        return row ? {
            preview: row.querySelector('.dm-conv-preview')?.textContent ?? '',
            time: row.querySelector('.conv-time')?.textContent ?? '',
            active: row.classList.contains('active'),
            selected: row.getAttribute('aria-selected'),
            id: Number(row.dataset.groupId),
        } : null;
    }, name);
}

async function main() {
    browser = await launch();
    const app = await startRealApp();
    server = app.server;
    io = app.io;
    const origin = app.origin;

    for (const u of ['alice', 'bob', 'erin']) await registerUser(origin, u);
    // Bob signs in once so his identity keys exist before he is added to a group.
    const bob = await signIn(origin, 'bob');
    const erin = await signIn(origin, 'erin');
    const alice = await signIn(origin, 'alice');
    const A = alice.page;
    const B = bob.page;
    const E = erin.page;
    await A.setViewportSize({ width: 1280, height: 800 });

    const created = new Map(); // name -> group

    await step('loading', async () => {
        let release;
        const gate = new Promise((r) => (release = r));
        let sawRequest;
        const requested = new Promise((r) => (sawRequest = r));
        await A.route('**/api/groups', async (route) => {
            if (route.request().method() !== 'GET') return route.continue();
            sawRequest();
            await gate;
            await route.continue();
        });
        await openGroupsTab(A);
        await requested;
        const loading = await A.evaluate(() => {
            const el = document.querySelector('#group-list .loading-state');
            return el ? { text: el.textContent.trim(), spin: !!el.querySelector('.spin') } : null;
        });
        assert.ok(loading, 'the list shows a loading state while /api/groups is pending');
        assert.match(loading.text, /Loading/, 'loading state says Loading…');
        assert.equal(loading.spin, true, 'loading state has the spinner');
        await shot(A, 'group-list-loading');
        release();
        await A.waitForSelector('#group-list .empty-state', { timeout: 15000 });
        await A.unroute('**/api/groups');
    });

    await step('empty', async () => {
        const state = await A.evaluate(() => ({
            title: document.querySelector('#group-list .empty-state .title')?.textContent,
            sub: document.querySelector('#group-list .empty-state .sub')?.textContent,
            cta: document.querySelector('[data-action="group-new"]')?.textContent.trim(),
            rows: document.querySelectorAll('#group-list .group-row').length,
        }));
        assert.equal(state.title, 'No groups yet', 'empty title');
        assert.match(state.sub, /Create a group/, 'empty subtitle explains how to start');
        assert.equal(state.cta, 'New group', 'empty state offers a New group button');
        assert.equal(state.rows, 0, 'no rows in the empty list');
        await shot(A, 'group-list-empty');
        // The CTA really opens the create dialog (and Cancel closes it again).
        await A.click('[data-action="group-new"]');
        await A.waitForSelector('#new-group-name');
        assert.equal(await A.isVisible('dialog[open] #new-group-name'), true, 'New group opens the create dialog');
        await A.click('#new-group-cancel');
        await A.waitForFunction(() => !document.querySelector('dialog[open]'), null, { timeout: 10000 });
        assert.equal(await A.locator('#group-list .group-row').count(), 0, 'list is still empty after cancelling');
    });

    await step('error', async () => {
        await E.route('**/api/groups', (route) =>
            route.request().method() === 'GET' ? route.abort('failed') : route.continue());
        await openGroupsTab(E);
        await E.waitForSelector('[data-action="group-reload"]', { timeout: 20000 });
        const state = await E.evaluate(() => ({
            title: document.querySelector('#group-list .empty-state .title')?.textContent,
            sub: document.querySelector('#group-list .empty-state .sub')?.textContent,
            retry: document.querySelector('[data-action="group-reload"]')?.textContent.trim(),
        }));
        assert.equal(state.title, 'Couldn’t load groups', 'error title');
        assert.ok(state.sub && state.sub.length > 0, 'error subtitle carries the failure message');
        assert.equal(state.retry, 'Try again', 'error state offers Try again');
        await shot(E, 'group-list-error');
        // Recover: the same button re-runs the load once the request can succeed.
        await E.unroute('**/api/groups');
        await E.click('[data-action="group-reload"]');
        await E.waitForFunction(() =>
            document.querySelector('#group-list .empty-state .title')?.textContent === 'No groups yet',
            null, { timeout: 20000 });
        assert.equal(await E.locator('[data-action="group-reload"]').count(), 0, 'Try again is gone after recovery');
    });

    await step('filter', async () => {
        await ensureList(A);
        const token = await tokenFromPage(A);
        for (const name of ['Alpha team', 'Beta crew', 'Gamma']) {
            created.set(name, await createGroupViaApi(origin, token, name));
        }
        await refreshGroupList(A);
        assert.equal(await A.locator('#group-list .group-row').count(), 3, 'three groups listed');

        await A.fill('#group-conv-search', 'bet');
        await A.waitForFunction(() => document.querySelectorAll('#group-list .group-row').length === 1, null, { timeout: 10000 });
        assert.match(await nameByText(A, 'Beta crew').textContent(), /Beta crew/, 'search is case-insensitive');

        await A.fill('#group-conv-search', 'zzz');
        await A.waitForSelector('#group-list .empty-state', { timeout: 10000 });
        const noMatch = await A.evaluate(() => ({
            title: document.querySelector('#group-list .empty-state .title')?.textContent,
            sub: document.querySelector('#group-list .empty-state .sub')?.textContent,
        }));
        assert.equal(noMatch.title, 'No matches', 'no-match title');
        assert.match(noMatch.sub, /zzz/, 'no-match subtitle quotes the query');
        assert.equal(await A.locator('#group-list .group-row').count(), 0, 'no rows while filtered out');

        await A.fill('#group-conv-search', '');
        await A.waitForFunction(() => document.querySelectorAll('#group-list .group-row').length === 3, null, { timeout: 10000 });
        await shot(A, 'group-list-desktop');
    });

    await step('active', async () => {
        await ensureList(A);
        await rowByText(A, 'Alpha team').click();
        await A.waitForFunction(() => document.querySelector('.chat-top-name')?.textContent.trim() === 'Alpha team', null, { timeout: 20000 });
        let state = await previewOf(A, 'Alpha team');
        assert.equal(state.id, created.get('Alpha team').id, 'Alpha team row id');
        assert.equal(state.active, true, 'opened row carries .active');
        assert.equal(state.selected, 'true', 'opened row is aria-selected=true');
        assert.equal(await A.locator('#group-list .group-row.active').count(), 1, 'exactly one active row');

        // Click moves the highlight.
        await rowByText(A, 'Beta crew').click();
        await A.waitForFunction(() => document.querySelector('.chat-top-name')?.textContent.trim() === 'Beta crew', null, { timeout: 20000 });
        state = await previewOf(A, 'Beta crew');
        assert.equal(state.active, true, 'clicked row is active');
        assert.deepEqual(await previewOf(A, 'Alpha team').then((s) => s.active), false, 'previous row is no longer active');

        // Keyboard: Enter and Space both open a row (rows are role=option, tabindex=0).
        const gammaRow = rowByText(A, 'Gamma');
        await gammaRow.focus();
        await A.keyboard.press('Enter');
        await A.waitForFunction(() => document.querySelector('.chat-top-name')?.textContent.trim() === 'Gamma', null, { timeout: 20000 });
        assert.equal((await previewOf(A, 'Gamma')).active, true, 'Enter opens the focused row');

        await rowByText(A, 'Alpha team').focus();
        await A.keyboard.press(' ');
        await A.waitForFunction(() => document.querySelector('.chat-top-name')?.textContent.trim() === 'Alpha team', null, { timeout: 20000 });
        assert.equal((await previewOf(A, 'Alpha team')).active, true, 'Space opens the focused row');
    });

    await step('preview', async () => {
        await ensureList(A);
        await createGroupThroughUi(A, 'Weekend plans', { withBob: true });
        await send(A, 'Hello team');
        await A.waitForFunction(() => {
            const row = [...document.querySelectorAll('#group-list .group-row')]
                .find((r) => r.querySelector('.dm-conv-name')?.textContent === 'Weekend plans');
            return !!row && /You: Hello team/.test(row.querySelector('.dm-conv-preview')?.textContent || '');
        }, null, { timeout: 20000 });
        let state = await previewOf(A, 'Weekend plans');
        assert.match(state.preview, /^You: Hello team$/, 'own message preview is "You: …"');
        assert.ok(state.time.length > 0, 'a message time is shown');

        // Bob (a real member, decrypted via the group KDM) sends while Alice is on
        // the list. Alice's list row must update over the socket, not on reload.
        await openGroupByName(B, 'Weekend plans');
        await send(B, 'In for Saturday');
        await A.waitForFunction(() => {
            const row = [...document.querySelectorAll('#group-list .group-row')]
                .find((r) => r.querySelector('.dm-conv-name')?.textContent === 'Weekend plans');
            return !!row && /bob: In for Saturday/.test(row.querySelector('.dm-conv-preview')?.textContent || '');
        }, null, { timeout: 25000 });
        state = await previewOf(A, 'Weekend plans');
        assert.match(state.preview, /^bob: In for Saturday$/, 'live preview shows the other member and text');
        assert.ok(state.time.length > 0, 'the time is still shown after the live update');
        await shot(A, 'group-list-preview');
    });

    await step('scroll', async () => {
        await ensureList(A);
        const token = await tokenFromPage(A);
        for (let i = 1; i <= 32; i++) {
            const name = `Bulk group ${String(i).padStart(2, '0')}`;
            created.set(name, await createGroupViaApi(origin, token, name));
        }
        await refreshGroupList(A);
        const count = await A.locator('#group-list .group-row').count();
        assert.ok(count >= 35, `35+ groups are listed (got ${count})`);
        const metrics = await A.$eval('#group-list', (el) => ({
            scrollHeight: el.scrollHeight,
            clientHeight: el.clientHeight,
            overflowY: getComputedStyle(el).overflowY,
        }));
        assert.ok(metrics.scrollHeight > metrics.clientHeight + 10,
            `the list scrolls vertically (scrollHeight ${metrics.scrollHeight} > clientHeight ${metrics.clientHeight})`);
        assert.equal(metrics.overflowY, 'auto', 'list uses overflow-y:auto');
        const last = await A.evaluate(() => {
            const list = document.getElementById('group-list');
            list.scrollTop = list.scrollHeight;
            const rows = [...list.querySelectorAll('.group-row')];
            const row = rows[rows.length - 1];
            const lr = list.getBoundingClientRect();
            const rr = row.getBoundingClientRect();
            return {
                text: row.querySelector('.dm-conv-name')?.textContent,
                inView: rr.bottom <= lr.bottom + 1 && rr.top >= lr.top - 1,
                scrollTop: list.scrollTop,
            };
        });
        assert.ok(last.scrollTop > 0, 'the list actually scrolled');
        assert.equal(last.inView, true, `the last row (${last.text}) is reachable by scrolling`);
        const m = await noHScroll(A);
        assert.ok(m.sw <= m.w, 'no sideways scroll with 35+ groups');
        await shot(A, 'group-list-scroll');
    });

    await step('unicode', async () => {
        await ensureList(A);
        const token = await tokenFromPage(A);
        const names = [
            LONG_NAME,
            'קבוצת הפרויקט',
            '团队计划',
            'Party 🎉🚀',
            'Développement – équipe',
        ];
        for (const name of names) created.set(name, await createGroupViaApi(origin, token, name));
        await refreshGroupList(A);

        for (const name of names) {
            const el = nameByText(A, name);
            assert.equal(await el.count(), 1, `row for ${name}`);
            assert.equal(await el.textContent(), name, `name renders intact: ${name}`);
            assert.ok(!(await el.textContent()).includes('\uFFFD'), `no replacement chars in ${name}`);
        }
        // The long name is clipped with an ellipsis, not wrapped or overflowing.
        const clip = await A.evaluate((name) => {
            const el = [...document.querySelectorAll('#group-list .dm-conv-name')]
                .find((n) => n.textContent === name);
            const cs = getComputedStyle(el);
            return {
                overflows: el.scrollWidth > el.clientWidth + 1,
                overflow: cs.textOverflow,
                whiteSpace: cs.whiteSpace,
            };
        }, LONG_NAME);
        assert.equal(clip.overflow, 'ellipsis', 'long names use text-overflow:ellipsis');
        assert.equal(clip.whiteSpace, 'nowrap', 'long names stay on one line');
        assert.equal(clip.overflows, true, 'the long name is actually wider than its box');
        // Every preview carries dir=auto so RTL text is laid out correctly.
        const previews = await A.$$eval('#group-list .group-row .dm-conv-preview', (els) => els.every((e) => e.getAttribute('dir') === 'auto'));
        assert.equal(previews, true, 'previews carry dir=auto');
        const m = await noHScroll(A);
        assert.ok(m.sw <= m.w, 'no sideways scroll with long / RTL / emoji names');
        await shot(A, 'group-list-names');
    });

    await step('hostile', async () => {
        await ensureList(A);
        const token = await tokenFromPage(A);
        const names = [
            '<img src=x onerror="window.__pwned=1">',
            '"><script>window.__pwned=2</script>',
            'Team "quotes" & <b>bold</b>',
        ];
        for (const name of names) created.set(name, await createGroupViaApi(origin, token, name));
        await refreshGroupList(A);

        for (const name of names) {
            const info = await A.evaluate((n) => {
                const row = [...document.querySelectorAll('#group-list .group-row')]
                    .find((r) => r.querySelector('.dm-conv-name')?.textContent === n);
                if (!row) return null;
                const el = row.querySelector('.dm-conv-name');
                return {
                    text: el.textContent,
                    injected: el.querySelector('img, script, b') !== null,
                    html: el.innerHTML,
                };
            }, name);
            assert.ok(info, `row exists for ${name}`);
            assert.equal(info.text, name, `hostile name is shown verbatim as text: ${name}`);
            assert.equal(info.injected, false, `no img/script/b element was parsed from ${name}`);
            assert.match(info.html, /&lt;|&quot;|&amp;/, `markup characters are escaped in ${name}`);
        }
        assert.equal(await A.evaluate(() => window.__pwned), undefined, 'no injected event handler ran');
    });

    await step('csp', async () => {
        await ensureList(A);
        await ensureList(B);
        await ensureList(E);
        await assertNoCsp(A, 'alice');
        await assertNoCsp(B, 'bob');
        await assertNoCsp(E, 'erin');
        assert.equal(cspProblems.length, 0, `console CSP problems: ${cspProblems.slice(0, 5).join(' | ')}`);
        // The group list + thread + any dialog must not use inline style="".
        await A.setViewportSize({ width: 1280, height: 800 });
        await assertNoEmptyStyleAttrsInGroupUI(A);
        await assertNoEmptyStyleAttrsInGroupUI(B);
        await assertNoEmptyStyleAttrsInGroupUI(E);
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
