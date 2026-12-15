// tests/groups/group-rename.test.mjs
//
// Roadmap R1.1 (rename only). Real server, real sockets, real client
// modules in jsdom via _browser-actor (no Chromium): the settings dialog's
// rename control, its permission gate, the client-side validation and the
// live update on a second client without a reload.

import './_env.mjs';

import { test, after } from 'node:test';
import assert from 'node:assert/strict';

import { startTestServer } from './_test-server.mjs';
import { createBrowserActor } from './_browser-actor.mjs';
import { sleep, waitForConnect, signUpAndUnlock, apiCall } from './_roundtrip-helpers.mjs';

globalThis.__nodeFetch = globalThis.fetch;

let seq = 0;

// One server + two long-lived users for the whole file (the registration
// rate limiter allows only a handful of sign-ups per process). Each test
// creates its own group.
let shared = null;
const cleanups = [];
after(async () => {
    for (const fn of cleanups.reverse()) { try { await fn(); } catch { /* ignore */ } }
});

async function boot(names) {
    if (!shared) {
        const server = await startTestServer();
        cleanups.push(() => server.stop());
        const users = {};
        for (const name of names) {
            const n = `${name}${seq++}`;
            const actor = createBrowserActor(n, server.origin);
            cleanups.push(() => actor.dispose());
            const password = `pw-${n}-long-enough`;
            const ident = await signUpAndUnlock(actor, { username: n, email: `${n}@example.test`, password });
            ident.password = password;
            users[name] = { actor, ident, n };
        }
        shared = { server, users };
    }
    return shared;
}

async function mount(u) {
    if (u.mounted) return;
    u.mounted = true;
    u.actor.use();
    u.group = await u.actor.importModule('chat/group.js');
    const socketMod = await u.actor.importModule('core/socket.js');
    socketMod.initSocket(u.ident.token);
    cleanups.push(() => socketMod.getSocket()?.disconnect());
    await waitForConnect(socketMod.getSocket(), u.n);
    await u.group.loadGroupsList();
    await u.group.showGroups();
}

async function openGroup(u, groupId) {
    u.actor.use();
    await u.group.loadGroupsList();
    await u.group.openGroup(groupId);
}

async function openSettings(u, groupId) {
    u.actor.use();
    await u.actor.window.openGroupSettings(groupId);
    const panel = u.actor.window.document.querySelector('dialog.grp-dialog .grp-dialog-panel');
    assert.ok(panel, 'settings dialog did not open');
    return panel;
}

function closeDialog(panel) {
    const dialog = panel?.closest?.('dialog');
    if (dialog && dialog.open) dialog.close();
}

async function waitFor(u, fn, ms = 5000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        u.actor.use();
        const v = fn(u.actor.window.document);
        if (v) return v;
        await sleep(50);
    }
    return null;
}

async function makeGroupWithBob(server, alice, bob, name) {
    const group = await apiCall(server.origin, alice.ident.token, '/api/groups', {
        method: 'POST', body: JSON.stringify({ name }),
    });
    await apiCall(server.origin, alice.ident.token, `/api/groups/${group.id}/members`, {
        method: 'POST', body: JSON.stringify({ user_id: bob.ident.id }),
    });
    return group;
}

const HOSTILE_NAME = `Eve's "<img src=x onerror=alert(1)>" club`;

test('owner renames from the settings header and the other client shows it without reload', async () => {
    const { server, users } = await boot(['alice', 'bob']);
    const { alice, bob } = users;
    const group = await makeGroupWithBob(server, alice, bob, 'rename me');

    await mount(alice);
    await mount(bob);
    await openGroup(alice, group.id);
    await openGroup(bob, group.id);
    assert.ok(await waitFor(bob, (d) => d.querySelector('.chat-top-name')?.textContent === 'rename me'),
        'control: Bob did not see the initial group name');

    const panel = await openSettings(alice, group.id);
    assert.equal(panel.querySelector('#grp-settings-name')?.textContent, 'rename me');

    const start = panel.querySelector('#grp-rename-start');
    assert.ok(start, 'owner has no rename control');
    start.click();

    const input = panel.querySelector('#grp-rename-input');
    assert.ok(input, 'rename editor did not open');
    input.value = HOSTILE_NAME;
    input.dispatchEvent(new alice.actor.window.Event('input'));
    assert.equal(panel.querySelector('#grp-rename-count').textContent, `${HOSTILE_NAME.length}/100`);

    panel.querySelector('#grp-rename-save').click();

    const title = await waitFor(alice, () => {
        const el = panel.querySelector('#grp-settings-name');
        return el && el.textContent === HOSTILE_NAME ? el : null;
    });
    assert.ok(title, 'dialog header did not show the new name');
    assert.equal(title.querySelectorAll('*').length, 0, 'hostile name created elements');
    assert.equal(panel.querySelectorAll('img, script').length, 0, 'hostile name created elements');
    for (const el of panel.querySelectorAll('*')) {
        for (const attr of el.attributes) {
            assert.ok(!/^on/i.test(attr.name), `unexpected handler attribute ${attr.name}`);
        }
    }

    const bobHeader = await waitFor(bob, (d) => d.querySelector('.chat-top-name')?.textContent === HOSTILE_NAME);
    assert.ok(bobHeader, 'second client never saw the rename without reload');
    const bobRow = await waitFor(bob, (d) => d.querySelector(`#group-list [data-group-id="${group.id}"] .dm-conv-name`)?.textContent === HOSTILE_NAME);
    assert.ok(bobRow, 'second client group list row did not update');
    const aliceRow = await waitFor(alice, (d) => d.querySelector(`#group-list [data-group-id="${group.id}"] .dm-conv-name`)?.textContent === HOSTILE_NAME);
    assert.ok(aliceRow, 'renaming client group list row did not update');

    closeDialog(panel);
});

test('a member sees no rename control, a forced PATCH gets the server 403, and an admin may rename', async () => {
    const { server, users } = await boot(['alice', 'bob']);
    const { alice, bob } = users;
    const group = await makeGroupWithBob(server, alice, bob, 'member cannot rename');

    await mount(bob);
    await openGroup(bob, group.id);

    const panel = await openSettings(bob, group.id);
    assert.equal(panel.querySelector('#grp-rename-start'), null, 'member sees a rename control');
    assert.equal(panel.querySelector('#grp-rename-input'), null, 'member sees a rename input');
    closeDialog(panel);

    await assert.rejects(
        apiCall(server.origin, bob.ident.token, `/api/groups/${group.id}`, {
            method: 'PATCH', body: JSON.stringify({ name: 'nope' }),
        }),
        /403.*Only the owner or an admin can rename the group/s
    );

    // Owner promotes Bob; the live membership event refreshes Bob's role.
    await apiCall(server.origin, alice.ident.token, `/api/groups/${group.id}/admins/${bob.ident.id}`, {
        method: 'POST',
    });
    await sleep(800);

    const adminPanel = await openSettings(bob, group.id);
    const start = adminPanel.querySelector('#grp-rename-start');
    assert.ok(start, 'admin has no rename control');
    start.click();
    const input = adminPanel.querySelector('#grp-rename-input');
    input.value = 'renamed by admin';
    input.dispatchEvent(new bob.actor.window.Event('input'));
    adminPanel.querySelector('#grp-rename-save').click();

    const title = await waitFor(bob, () => adminPanel.querySelector('#grp-settings-name')?.textContent === 'renamed by admin');
    assert.ok(title, 'admin rename did not update the dialog header');

    const persisted = await apiCall(server.origin, bob.ident.token, `/api/groups/${group.id}`, {
        method: 'PATCH', body: JSON.stringify({ name: 'still admin' }),
    });
    assert.equal(persisted.name, 'still admin');
    closeDialog(adminPanel);
});

test('empty names are blocked in the UI with the alert pattern and no request is sent', async () => {
    const { server, users } = await boot(['alice', 'bob']);
    const { alice, bob } = users;
    const group = await makeGroupWithBob(server, alice, bob, 'keep my name');

    await mount(alice);
    await openGroup(alice, group.id);
    const panel = await openSettings(alice, group.id);
    panel.querySelector('#grp-rename-start').click();

    const input = panel.querySelector('#grp-rename-input');
    input.value = '   ';
    input.dispatchEvent(new alice.actor.window.Event('input'));
    panel.querySelector('#grp-rename-save').click();

    const err = panel.querySelector('#grp-rename-error');
    assert.equal(err.hidden, false, 'empty name did not show the alert');
    assert.equal(err.getAttribute('role'), 'alert');
    assert.ok(input.classList.contains('has-error'));
    assert.equal(alice.actor.fetchLog.filter((f) => f.method === 'PATCH' && f.url.endsWith(`/api/groups/${group.id}`)).length, 0,
        'empty name still sent a PATCH');

    // Escape leaves the editor without saving.
    input.dispatchEvent(new alice.actor.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(panel.querySelector('#grp-rename-input'), null, 'Escape did not close the editor');
    assert.equal(panel.querySelector('#grp-settings-name')?.textContent, 'keep my name');

    closeDialog(panel);
});

test('server trims the name, rejects an empty one and caps at the 100-char DB limit', async () => {
    const { server, users } = await boot(['alice', 'bob']);
    const { alice, bob } = users;
    const group = await makeGroupWithBob(server, alice, bob, 'server rules');

    const trimmed = await apiCall(server.origin, alice.ident.token, `/api/groups/${group.id}`, {
        method: 'PATCH', body: JSON.stringify({ name: '  padded  ' }),
    });
    assert.equal(trimmed.name, 'padded');

    await assert.rejects(
        apiCall(server.origin, alice.ident.token, `/api/groups/${group.id}`, {
            method: 'PATCH', body: JSON.stringify({ name: '   ' }),
        }),
        /400.*Group name is required/s
    );

    const capped = await apiCall(server.origin, alice.ident.token, `/api/groups/${group.id}`, {
        method: 'PATCH', body: JSON.stringify({ name: 'x'.repeat(150) }),
    });
    assert.equal(capped.name.length, 100);
});
