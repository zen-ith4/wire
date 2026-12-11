// tests/ui/a11y-and-security.playwright.mjs
//
// Accessibility + security of the Groups UI:
//   roles        — rows expose option semantics/focus/aria-selected; the list owns them.
//   keyboard     — Enter and Space on a focused row open the group and move selection.
//   dialog-focus — labelled modals: initial focus, inert background, Escape restores
//                  focus to the opener, empty-name error is an alert.
//   names        — every visible thread control has an accessible name; FAB ARIA state.
//   xss          — hostile names/messages render as inert text (list, header, bubbles).
//   authz        — 401 unauthenticated, 403 non-members, no cross-group list leak,
//                  426 for a missing/stale X-Wire-Group-Proto.
//   e2ee         — compose leaves as a v2 AES-GCM envelope; plaintext absent from the
//                  request body and from the server's relay.
//   csp          — ENFORCED shipped policy, zero violations, no inline handlers/scripts/
//                  empty style="" in the group UI.
//
//   node --env-file=tests/test.env tests/ui/a11y-and-security.playwright.mjs   [STEPS=...]
//
// This file starts the in-process server WITH the real CSP middleware (the earlier
// harness never mounted it), so the policy is genuinely enforced by the browser.

import assert from 'node:assert/strict';
import {
    startRealApp, launch, registerUser, signIn, createGroupViaApi, addGroupMembersViaApi,
    listUsersViaApi, tokenFromPage, refreshGroupList, ensureGroupsList, openGroupByName,
    openGroupsTab, openCreateGroupDialog, closeDialog, send, shot, step, failures, log,
    assertNoCsp, assertNoEmptyStyleAttrsInGroupUI, cspProblems, SHOTS,
} from './_helpers.mjs';

let server = null, io = null, browser = null;

const HOSTILE = '<img src=x onerror=window.__xssName=1>evil';
const XSS_MSG = '<img src=x onerror=window.__xssMsg=1><script>window.__xssScript=1</script>';

/** Raw REST call with explicit auth / protocol control (for negative cases). */
async function raw(origin, pathname, { token, proto, method = 'GET', body } = {}) {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (proto !== undefined && proto !== false) headers['X-Wire-Group-Proto'] = String(proto);
    const r = await fetch(origin + pathname, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON error page */ }
    return { status: r.status, json, text, headers: r.headers };
}

/** Visible group rows + their ARIA/list state. */
const groupRows = (page) => page.evaluate(() => [...document.querySelectorAll('#group-list .group-row')].map((r) => ({
    id: Number(r.dataset.groupId),
    name: r.querySelector('.dm-conv-name')?.textContent ?? '',
    preview: r.querySelector('.dm-conv-preview')?.textContent ?? '',
    role: r.getAttribute('role'),
    tab: r.tabIndex,
    selected: r.getAttribute('aria-selected'),
})));

const idOf = (rows, name) => {
    const row = rows.find((r) => r.name === name);
    assert.ok(row, `row "${name}" is in the list (${rows.map((r) => r.name).join(', ')})`);
    return row.id;
};

/** The group list's ARIA role/name plus how many option rows it currently owns. */
const listA11y = (page) => page.evaluate(() => {
    const list = document.getElementById('group-list');
    return {
        role: list?.getAttribute('role') ?? null,
        label: list?.getAttribute('aria-label') ?? null,
        rows: list?.querySelectorAll('.group-row').length ?? 0,
        text: list?.textContent.trim() ?? '',
    };
});

const threadName = (page) => page.locator('#group-active-panel .chat-top-name').textContent();

async function main() {
    browser = await launch();
    const app = await startRealApp({ csp: true });
    server = app.server; io = app.io;
    const origin = app.origin;

    await registerUser(origin, 'alice');
    await registerUser(origin, 'bob');
    await signIn(origin, 'bob'); // identity keys before joining any group
    const A = (await signIn(origin, 'alice')).page;
    const B = (await signIn(origin, 'bob')).page;

    const tokenA = await tokenFromPage(A);
    const tokenB = await tokenFromPage(B);
    const bobId = (await listUsersViaApi(origin, tokenA)).find((u) => u.username === 'bob').id;

    const shared = await createGroupViaApi(origin, tokenA, 'Shared');
    const priv = await createGroupViaApi(origin, tokenA, 'Private');
    await createGroupViaApi(origin, tokenA, HOSTILE);
    await addGroupMembersViaApi(origin, tokenA, shared.id, bobId);

    await refreshGroupList(A);
    await openGroupByName(A, 'Shared');

    await step('roles', async () => {
        await ensureGroupsList(A);
        const rows = await groupRows(A);
        assert.ok(rows.length >= 3, `the list has the seeded groups (${rows.length})`);
        for (const r of rows) {
            assert.equal(r.role, 'option', `${r.name}: the row exposes option semantics`);
            assert.equal(r.tab, 0, `${r.name}: the row is keyboard-focusable`);
            assert.ok(r.selected === 'true' || r.selected === 'false', `${r.name}: aria-selected is boolean`);
            assert.ok(r.name.length > 0, 'the option has an accessible name from its visible text');
        }
        const selected = rows.filter((r) => r.selected === 'true');
        assert.equal(selected.length, 1, `exactly one row is selected (got ${selected.length})`);
        assert.equal(selected[0].name, 'Shared', 'the open group is the selected row');

        // [A11Y] role="option" only has meaning inside a listbox/group owner.
        const owner = await A.evaluate(() => {
            const list = document.getElementById('group-list');
            return {
                role: list.getAttribute('role'),
                label: list.getAttribute('aria-label'),
                listboxAncestor: list.closest('[role="listbox"]')?.id ?? null,
            };
        });
        assert.ok(owner.role === 'listbox' || owner.listboxAncestor,
            '#group-list renders rows with role="option"/aria-selected but has no role="listbox" '
            + `(role=${owner.role}, aria-label=${owner.label}), so assistive tech cannot treat it as a selection list`);
    });

    await step('keyboard', async () => {
        await ensureGroupsList(A);
        let rows = await groupRows(A);

        await A.locator(`#group-list .group-row[data-group-id="${idOf(rows, 'Private')}"]`).focus();
        assert.equal(await A.evaluate(() => document.activeElement?.dataset?.groupId),
            String(idOf(rows, 'Private')), 'a row can hold keyboard focus');
        await A.keyboard.press('Enter');
        await A.waitForFunction(() => document.querySelector('#group-active-panel .chat-top-name')?.textContent === 'Private',
            null, { timeout: 15000 });
        rows = await groupRows(A);
        assert.equal(rows.find((r) => r.name === 'Private').selected, 'true', 'Enter opens and selects the group');
        assert.equal(rows.filter((r) => r.selected === 'true').length, 1, 'selection stays single after Enter');

        await A.locator(`#group-list .group-row[data-group-id="${idOf(rows, 'Shared')}"]`).focus();
        await A.keyboard.press('Space');
        await A.waitForFunction(() => document.querySelector('#group-active-panel .chat-top-name')?.textContent === 'Shared',
            null, { timeout: 15000 });
        rows = await groupRows(A);
        assert.equal(rows.find((r) => r.name === 'Shared').selected, 'true', 'Space opens and selects the group');
        assert.equal(rows.find((r) => r.name === 'Private').selected, 'false', 'the previous row is deselected');
    });

    await step('dialog-focus', async () => {
        await openCreateGroupDialog(A);
        let d = await A.evaluate(() => ({
            label: document.querySelector('dialog[open]')?.getAttribute('aria-label'),
            active: document.activeElement?.id,
            inside: !!document.activeElement?.closest('dialog[open]'),
        }));
        assert.equal(d.label, 'Create group', 'the create dialog has an accessible label');
        assert.equal(d.active, 'new-group-name', 'focus starts in the group-name field');
        assert.ok(d.inside, 'focus starts inside the modal');

        await A.click('#new-group-create');
        await A.waitForSelector('#new-group-name-error:not([hidden])');
        const err = await A.evaluate(() => ({
            role: document.getElementById('new-group-name-error').getAttribute('role'),
            text: document.getElementById('new-group-name-error').textContent.trim(),
            focus: document.activeElement?.id,
            invalid: document.getElementById('new-group-name').classList.contains('has-error'),
        }));
        assert.equal(err.role, 'alert', 'the validation error is an alert');
        assert.ok(err.text.length > 0, 'the alert explains what is wrong');
        assert.equal(err.focus, 'new-group-name', 'the invalid field is re-focused');
        assert.equal(err.invalid, true, 'the invalid field is marked');
        await closeDialog(A);

        await openGroupByName(A, 'Shared');
        const settings = A.locator('#group-active-panel [data-action="group-settings"][title="Manage group"]');
        await settings.click();
        await A.waitForSelector('dialog[open] .grp-dialog-panel');
        assert.equal(await A.evaluate(() => document.querySelector('dialog[open]').getAttribute('aria-label')),
            'Group settings', 'the members dialog has an accessible label');
        assert.ok(await A.evaluate(() => !!document.activeElement?.closest('dialog[open]')),
            'settings dialog focus starts inside the modal');

        // A native modal makes the rest of the page inert; a background control
        // must not be able to take focus while the dialog is open.
        const containment = await A.evaluate(() => {
            const fab = document.getElementById('new-chat-fab');
            fab.focus();
            return {
                tookFocus: document.activeElement === fab,
                inside: !!document.activeElement?.closest('dialog[open]'),
            };
        });
        assert.equal(containment.tookFocus, false, 'background controls cannot take focus while the modal is open');
        assert.ok(containment.inside, 'focus stays inside the modal (inert background)');

        // A few real Tab presses must also stay within the dialog.
        for (let i = 0; i < 4; i++) {
            await A.keyboard.press('Tab');
            assert.ok(await A.evaluate(() => !!document.activeElement?.closest('dialog[open]')),
                `Tab ${i + 1} stays inside the modal`);
        }

        await A.keyboard.press('Escape');
        await A.waitForFunction(() => !document.querySelector('dialog[open]'), null, { timeout: 10000 });
        await A.waitForFunction(() => document.activeElement?.getAttribute('title') === 'Manage group',
            null, { timeout: 5000 });
        const restored = await A.evaluate(() => ({
            action: document.activeElement?.dataset?.action,
            title: document.activeElement?.getAttribute('title'),
        }));
        assert.equal(restored.action, 'group-settings', 'Escape restores focus to the control that opened the dialog');
        assert.equal(restored.title, 'Manage group', 'the restored control is the group-settings button');
    });

    await step('names', async () => {
        await openGroupByName(A, 'Shared');
        const controls = await A.evaluate(() => [...document.querySelectorAll('#group-active-panel button, #group-active-panel input, #group-active-panel textarea')]
            .filter((e) => e.getBoundingClientRect().width > 0)
            .map((e) => ({
                tag: e.tagName,
                desc: `${e.tagName.toLowerCase()}${e.id ? `#${e.id}` : ''}`,
                name: (e.getAttribute('aria-label') || e.getAttribute('title')
                    || e.getAttribute('placeholder') || e.textContent || '').trim(),
            })));
        assert.ok(controls.length >= 4, `the thread has interactive controls (${controls.length})`);
        for (const c of controls) {
            assert.ok(c.name.length > 0, `${c.desc} has an accessible name`);
        }

        const fab = await A.evaluate(() => {
            const f = document.getElementById('new-chat-fab');
            return {
                label: f.getAttribute('aria-label'),
                title: f.getAttribute('title'),
                haspopup: f.getAttribute('aria-haspopup'),
                expanded: f.getAttribute('aria-expanded'),
            };
        });
        assert.equal(fab.label, 'New chat', 'the FAB has an accessible name');
        assert.equal(fab.title, 'New chat', 'the FAB keeps its tooltip');
        assert.equal(fab.haspopup, 'menu', 'the FAB advertises its popup menu');
        assert.equal(fab.expanded, 'false', 'the FAB starts collapsed');
        await A.click('#new-chat-fab');
        await A.waitForSelector('#new-chat-menu:not([hidden])');
        assert.equal(await A.evaluate(() => document.getElementById('new-chat-fab').getAttribute('aria-expanded')),
            'true', 'opening the menu sets aria-expanded');
        await A.keyboard.press('Escape');
        await A.waitForFunction(() => document.getElementById('new-chat-menu')?.hidden === true, null, { timeout: 5000 });
        assert.equal(await A.evaluate(() => document.getElementById('new-chat-fab').getAttribute('aria-expanded')),
            'false', 'Escape closes the menu and clears aria-expanded');
        await shot(A, 'a11y-thread');
    });

    await step('xss', async () => {
        await ensureGroupsList(A);
        let rows = await groupRows(A);
        assert.ok(rows.some((r) => r.name === HOSTILE), 'the hostile group name is shown as text in the list');

        await openGroupByName(A, HOSTILE);
        assert.equal(await threadName(A), HOSTILE, 'the hostile name is the header text, not markup');
        assert.equal(await A.evaluate(() => window.__xssName), undefined, 'the hostile group name executed nothing');
        const injected = await A.evaluate(() => ({
            imgs: document.querySelectorAll('#content-area img[src="x"]').length,
            scripts: document.querySelectorAll('#content-area script, #content-area [onerror]').length,
        }));
        assert.equal(injected.imgs, 0, 'no element from the hostile group name is created');
        assert.equal(injected.scripts, 0, 'no handler/script from the hostile group name survives');

        await openGroupByName(A, 'Shared');
        await send(A, XSS_MSG);
        const bubble = await A.evaluate(() => {
            const b = [...document.querySelectorAll('#group-messages .chat-bubble')]
                .find((e) => e.textContent.includes('<img src=x'));
            return b ? {
                text: b.textContent.trim(),
                imgs: b.querySelectorAll('img').length,
                scripts: b.querySelectorAll('script').length,
            } : null;
        });
        assert.ok(bubble, 'the hostile message bubble exists');
        assert.equal(bubble.text, XSS_MSG, 'the message is rendered literally');
        assert.equal(bubble.imgs, 0, 'markup in a message does not create elements');
        assert.equal(bubble.scripts, 0, 'a script tag in a message does not create a script element');
        assert.equal(await A.evaluate(() => window.__xssMsg), undefined, 'the onerror handler never ran');
        assert.equal(await A.evaluate(() => window.__xssScript), undefined, 'the script never ran');
        // The list preview refreshes when the sender's own message lands
        // (group.js onMessage repaints after the swap); wait for that
        // repaint instead of reading the row a microtask early.
        await A.waitForFunction(
            () => [...document.querySelectorAll('#group-list .group-row')]
                .some((r) => r.querySelector('.dm-conv-name')?.textContent === 'Shared'
                    && (r.querySelector('.dm-conv-preview')?.textContent || '').includes('<img src=x')),
            null,
            { timeout: 10000 },
        );
        const preview = (await groupRows(A)).find((r) => r.name === 'Shared').preview;
        assert.ok(preview.includes('<img src=x'), 'the list preview also shows the literal text');
        assert.equal(await A.evaluate(() => document.querySelectorAll('#group-list img[src="x"]').length), 0,
            'the preview creates no elements');
    });

    await step('authz', async () => {
        const sharedPath = `/api/groups/${shared.id}`;
        const privPath = `/api/groups/${priv.id}`;

        const anon = await raw(origin, '/api/groups');
        assert.equal(anon.status, 401, 'unauthenticated group listing is rejected');

        const bobList = await raw(origin, '/api/groups', { token: tokenB });
        assert.equal(bobList.status, 200, 'bob can list his own groups');
        assert.ok(bobList.json.some((g) => g.id === shared.id), 'bob sees the group he belongs to');
        assert.ok(!bobList.json.some((g) => g.id === priv.id), 'a group bob is not in does not leak into his list');

        const bobMembers = await raw(origin, `${privPath}/members`, { token: tokenB });
        assert.equal(bobMembers.status, 403, 'a non-member cannot read the roster');
        assert.match(String(bobMembers.json?.error), /not a member/i, 'the roster rejection says why');

        const bobRecent = await raw(origin, `${privPath}/messages/recent`, { token: tokenB, proto: 2 });
        assert.equal(bobRecent.status, 403, 'a non-member cannot read ciphertext');

        const bobSend = await raw(origin, `${privPath}/messages`, {
            token: tokenB, proto: 2, method: 'POST', body: { content: '{"v":2}' },
        });
        assert.equal(bobSend.status, 403, 'a non-member cannot post into a group');

        const anonMembers = await raw(origin, `${privPath}/members`);
        assert.equal(anonMembers.status, 401, 'unauthenticated roster access is rejected');

        const noProto = await raw(origin, `${privPath}/messages/recent`, { token: tokenA, proto: false });
        assert.equal(noProto.status, 426, 'a missing protocol header is refused');
        assert.match(String(noProto.json?.error), /too old|update/i, 'the 426 explains the client is too old');

        const stale = await raw(origin, `${privPath}/messages/recent`, { token: tokenA, proto: 1 });
        assert.equal(stale.status, 426, 'a stale protocol version is refused');

        const ownerRecent = await raw(origin, `${privPath}/messages/recent`, { token: tokenA, proto: 2 });
        assert.equal(ownerRecent.status, 200, 'the member passes the protocol + membership gate');
        const memberRoster = await raw(origin, `${sharedPath}/members`, { token: tokenB });
        assert.equal(memberRoster.status, 200, 'a member can read the shared roster');
    });

    await step('e2ee', async () => {
        await openGroupByName(A, 'Shared');
        const secret = `E2EE-CHECK-${Date.now().toString(36)}`;
        const requestP = A.waitForRequest(
            (r) => r.method() === 'POST' && new RegExp(`/api/groups/${shared.id}/messages$`).test(r.url()),
            { timeout: 25000 },
        );
        await send(A, secret);
        const req = await requestP;
        const posted = req.postData() || '';
        assert.ok(posted.length > 0, 'the send produced a request body');
        assert.ok(!posted.includes(secret), 'the plaintext never leaves the browser');

        const sent = JSON.parse(posted);
        const env = JSON.parse(sent.content);
        assert.equal(env.v, 2, 'the envelope declares protocol v2');
        assert.equal(env.alg, 'AES-GCM', 'the envelope names the AEAD');
        for (const key of ['senderKeyId', 'counter', 'iv', 'ciphertext', 'sig']) {
            assert.ok(env[key] !== undefined && String(env[key]).length > 0, `the envelope carries ${key}`);
        }
        assert.notEqual(env.ciphertext, secret, 'ciphertext is not the plaintext');
        assert.ok(env.ciphertext.length > secret.length, 'ciphertext is longer than the short plaintext');

        // The relay the server hands back must be the same opaque envelope.
        const recent = await raw(origin, `/api/groups/${shared.id}/messages/recent?limit=50`, { token: tokenA, proto: 2 });
        assert.equal(recent.status, 200, 'the owner can read recent messages');
        assert.ok(!recent.text.includes(secret), 'the server relay contains no plaintext');
        assert.ok(recent.text.includes(env.ciphertext), 'the server relay returns the ciphertext envelope');
    });

    await step('list-semantics', async () => {
        await ensureGroupsList(A);
        let s = await listA11y(A);
        assert.ok(s.rows > 0, 'the list currently renders option rows');
        assert.equal(s.role, 'listbox', 'rows get the listbox role');
        assert.equal(s.label, 'Groups', 'the listbox has an accessible name');

        // Zero groups (fresh user): the empty state is text + a button, not options.
        await registerUser(origin, 'carol');
        const C = (await signIn(origin, 'carol')).page;
        await openGroupsTab(C);
        await C.waitForFunction(() => (document.getElementById('group-list')?.textContent || '').includes('No groups yet'),
            null, { timeout: 15000 });
        s = await listA11y(C);
        assert.equal(s.rows, 0, 'the empty state renders no options');
        assert.equal(s.role, null, 'the empty state is not a listbox');
        assert.equal(s.label, null, 'the empty state has no listbox name');
        await C.context().close();

        // Load failure (fresh user, forced 500 on the first GET /api/groups).
        await registerUser(origin, 'dave');
        const D = (await signIn(origin, 'dave')).page;
        await D.route('**/api/groups', (r) => r.fulfill({
            status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'forced failure' }),
        }));
        await openGroupsTab(D);
        await D.waitForSelector('#group-list [data-action="group-reload"]');
        s = await listA11y(D);
        assert.equal(s.rows, 0, 'the load-error state renders no options');
        assert.equal(s.role, null, 'the load-error state is not a listbox');
        assert.equal(s.label, null, 'the load-error state has no listbox name');
        await D.context().close();

        // Restoring rows restores the listbox role.
        await refreshGroupList(A);
        await A.waitForFunction(() => document.querySelectorAll('#group-list .group-row').length > 0,
            null, { timeout: 15000 });
        s = await listA11y(A);
        assert.equal(s.role, 'listbox', 'the listbox role comes back with the rows');
        assert.equal(s.label, 'Groups', 'the restored listbox keeps its name');
    });

    await step('csp', async () => {
        const home = await fetch(`${origin}/`);
        const policy = home.headers.get('content-security-policy');
        assert.ok(policy, 'the served page carries an enforced Content-Security-Policy header');
        assert.equal(home.headers.get('content-security-policy-report-only'), null,
            'the policy is enforced, not report-only');
        for (const directive of ["default-src 'self'", "script-src 'self'", "object-src 'none'",
            "base-uri 'self'", "frame-ancestors 'none'"]) {
            assert.ok(policy.includes(directive), `the policy keeps ${directive}`);
        }
        assert.ok(!/unsafe-inline|unsafe-eval/.test(policy), 'the policy allows no unsafe inline/eval');

        await ensureGroupsList(A);
        await assertNoCsp(A, 'alice');
        assert.equal(cspProblems.length, 0, `console CSP problems: ${cspProblems.slice(0, 5).join(' | ')}`);
        await assertNoEmptyStyleAttrsInGroupUI(A);

        const inline = await A.evaluate(() => ({
            handlers: document.querySelectorAll(
                '#content-area [onclick], #content-area [onerror], #content-area [onload], '
                + 'dialog[open] [onclick], dialog[open] [onerror], dialog[open] [onload]').length,
            scripts: document.querySelectorAll('#content-area script, dialog[open] script').length,
        }));
        assert.equal(inline.handlers, 0, 'the group UI uses no inline event handlers');
        assert.equal(inline.scripts, 0, 'the group UI injects no script elements');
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
