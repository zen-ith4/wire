// tests/groups/group-roles-ui.test.mjs
//
// Roadmap R1.2: promote/demote admin and transfer ownership from the
// group-settings member menu, with the typed-name confirmation, server
// permission refusals, and live role/control updates on a second client
// without a reload. Real server, sockets and jsdom actors (no Chromium).

import './_env.mjs';

import { test, after } from 'node:test';
import assert from 'node:assert/strict';

import { startTestServer } from './_test-server.mjs';
import { createBrowserActor } from './_browser-actor.mjs';
import { sleep, waitForConnect, signUpAndUnlock, apiCall } from './_roundtrip-helpers.mjs';

globalThis.__nodeFetch = globalThis.fetch;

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
            const n = name;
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

async function waitFor(u, fn, ms = 6000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        u.actor.use();
        const v = fn(u.actor.window.document);
        if (v) return v;
        await sleep(50);
    }
    return null;
}

async function makeGroup(server, alice, bob, name) {
    const group = await apiCall(server.origin, alice.ident.token, '/api/groups', {
        method: 'POST', body: JSON.stringify({ name }),
    });
    await apiCall(server.origin, alice.ident.token, `/api/groups/${group.id}/members`, {
        method: 'POST', body: JSON.stringify({ user_id: bob.ident.id }),
    });
    return group;
}

function memberRow(panel, username) {
    return [...panel.querySelectorAll('.grp-member-row')].find(
        (row) => row.querySelector('.grp-member-name')?.childNodes[0]?.textContent.trim() === username
    ) || null;
}

function roleOf(panel, username) {
    return memberRow(panel, username)?.querySelector('.grp-member-role')?.textContent.trim() || null;
}

function menuLabels(panel, username) {
    const row = memberRow(panel, username);
    if (!row) return [];
    return [...row.querySelectorAll('[data-member-menu] [data-member-action]')]
        .map((btn) => btn.textContent.trim());
}

function menuItem(panel, username, action) {
    return memberRow(panel, username)?.querySelector(`[data-member-action="${action}"]`) || null;
}

function clickMenuAction(panel, username, action) {
    const row = memberRow(panel, username);
    assert.ok(row, `member row for ${username} missing`);
    const trigger = row.querySelector('[data-member-actions]');
    assert.ok(trigger, `actions button for ${username} missing`);
    trigger.click();
    const menu = row.querySelector('[data-member-menu]');
    assert.equal(menu.hidden, false, `actions menu for ${username} did not open`);
    assert.equal(trigger.getAttribute('aria-expanded'), 'true');
    const item = menuItem(panel, username, action);
    assert.ok(item, `${action} item for ${username} missing`);
    item.click();
    return item;
}

function requestCount(u, method, suffix) {
    return u.actor.fetchLog.filter(
        (f) => f.method === method && f.url.endsWith(suffix)
    ).length;
}

test('owner promotes and demotes an admin from the member menu; roles and controls update live on both clients; permissions hold', async () => {
    const { server, users } = await boot(['alice', 'bob']);
    const { alice, bob } = users;
    const group = await makeGroup(server, alice, bob, 'role controls');

    await mount(alice);
    await mount(bob);
    await openGroup(alice, group.id);
    await openGroup(bob, group.id);
    const alicePanel = await openSettings(alice, group.id);
    const bobPanel = await openSettings(bob, group.id);

    assert.equal(roleOf(alicePanel, 'alice'), 'owner');
    assert.equal(roleOf(alicePanel, 'bob'), 'member');
    assert.ok(memberRow(alicePanel, 'bob')?.querySelector('.grp-member-name bdi'),
        'member username is bidi-isolated (R5.4)');
    assert.ok(memberRow(alicePanel, 'alice')?.querySelector('.grp-member-name bdi'),
        'own username is bidi-isolated (R5.4)');
    assert.equal(memberRow(alicePanel, 'alice').querySelector('[data-member-actions]'), null,
        'owner must not get an actions menu on their own row');
    assert.deepEqual(menuLabels(alicePanel, 'bob'),
        ['Make admin', 'Transfer ownership']);
    assert.equal(memberRow(alicePanel, 'bob').querySelector('[data-remove-user]')?.textContent.trim(), 'Remove',
        'existing Remove button must stay visible for removable members');
    assert.equal(memberRow(alicePanel, 'alice').querySelector('[data-remove-user]'), null,
        'owner row has no Remove button');

    // Plain member: no role/remove actions and no elevated controls.
    assert.equal(bobPanel.querySelectorAll('[data-member-actions]').length, 0,
        'plain member sees member action menus');
    assert.equal(bobPanel.querySelector('#add-member-list'), null, 'plain member sees Add people');
    assert.equal(bobPanel.querySelector('#grp-rename-start'), null, 'plain member sees Rename');
    assert.equal(bobPanel.querySelector('#grp-avatar-change'), null, 'plain member sees Change photo');

    // Member cannot force owner-only role actions either.
    await assert.rejects(
        apiCall(server.origin, bob.ident.token, `/api/groups/${group.id}/admins/${alice.ident.id}`, {
            method: 'POST',
        }),
        /403.*Only the group owner can do this/s
    );

    // Alice opens Bob's menu and makes him admin.
    const row = memberRow(alicePanel, 'bob');
    row.querySelector('[data-member-actions]').click();
    assert.equal(row.querySelector('[data-member-menu]').hidden, false);
    const makeAdmin = menuItem(alicePanel, 'bob', 'promote');
    assert.equal(makeAdmin.textContent.trim(), 'Make admin');
    makeAdmin.click();

    assert.ok(await waitFor(alice, () => roleOf(alicePanel, 'bob') === 'admin'),
        'promoting client did not show Bob as admin');
    assert.ok(await waitFor(bob, () => roleOf(bobPanel, 'bob') === 'admin'),
        'second client did not show Bob as admin without a reload');
    assert.deepEqual(menuLabels(alicePanel, 'bob'),
        ['Remove admin', 'Transfer ownership']);

    // Bob's own-role controls appear live in the already-open dialog.
    assert.ok(await waitFor(bob, () => bobPanel.querySelector('#add-member-list')),
        'promoted admin did not get the Add people section live');
    assert.ok(bobPanel.querySelector('#grp-rename-start'), 'promoted admin has no Rename control');
    assert.ok(bobPanel.querySelector('#grp-avatar-change'), 'promoted admin has no Change photo control');
    assert.equal(bobPanel.querySelectorAll('[data-member-actions]').length, 0,
        'admin must not get a menu on the owner row');
    assert.equal(bobPanel.querySelectorAll('[data-remove-user]').length, 0,
        'admin must not see Remove on the owner row');

    // Admin still cannot use owner-only role endpoints.
    await assert.rejects(
        apiCall(server.origin, bob.ident.token, `/api/groups/${group.id}/admins/${alice.ident.id}`, {
            method: 'POST',
        }),
        /403.*Only the group owner can do this/s
    );
    await assert.rejects(
        apiCall(server.origin, bob.ident.token, `/api/groups/${group.id}/admins/${alice.ident.id}`, {
            method: 'DELETE',
        }),
        /403.*Only the group owner can do this/s
    );
    await assert.rejects(
        apiCall(server.origin, bob.ident.token, `/api/groups/${group.id}/transfer-ownership`, {
            method: 'POST', body: JSON.stringify({ userId: alice.ident.id }),
        }),
        /403.*Only the group owner can do this/s
    );

    // Alice opens Bob's menu and removes his admin role.
    const demote = clickMenuAction(alicePanel, 'bob', 'demote');
    assert.equal(demote.textContent.trim(), 'Remove admin');

    assert.ok(await waitFor(alice, () => roleOf(alicePanel, 'bob') === 'member'),
        'demoting client did not show Bob as member');
    assert.ok(await waitFor(bob, () => roleOf(bobPanel, 'bob') === 'member'),
        'second client did not show Bob demoted without a reload');
    assert.deepEqual(menuLabels(alicePanel, 'bob'),
        ['Make admin', 'Transfer ownership']);

    // Demoted Bob loses admin controls and the add section in the open dialog.
    assert.equal(bobPanel.querySelector('#add-member-list'), null,
        'demoted member still sees Add people');
    assert.equal(bobPanel.querySelector('#grp-rename-start'), null,
        'demoted member still sees Rename');
    assert.equal(bobPanel.querySelector('#grp-avatar-change'), null,
        'demoted member still sees Change photo');
    assert.equal(bobPanel.querySelectorAll('[data-member-actions]').length, 0,
        'demoted member still sees member action menus');

    closeDialog(alicePanel);
    closeDialog(bobPanel);
});

test('owner transfers ownership only after typing the group name; both clients update roles and controls live', async () => {
    const { server, users } = await boot(['alice', 'bob']);
    const { alice, bob } = users;
    const groupName = 'Ownership <club> & "co"';
    const group = await makeGroup(server, alice, bob, groupName);

    await mount(alice);
    await mount(bob);
    await openGroup(alice, group.id);
    await openGroup(bob, group.id);
    const alicePanel = await openSettings(alice, group.id);
    const bobPanel = await openSettings(bob, group.id);

    clickMenuAction(alicePanel, 'bob', 'transfer');
    const confirmBox = alicePanel.querySelector('.grp-transfer-confirm');
    assert.ok(confirmBox, 'transfer confirmation did not open');
    assert.match(confirmBox.textContent, /Transfer ownership/);
    assert.match(confirmBox.textContent, /Ownership <club> & "co"/,
        'confirmation must show the escaped group name as text');
    assert.equal(confirmBox.querySelectorAll('img, script').length, 0,
        'hostile-looking group name/member name created elements');
    assert.equal(requestCount(alice, 'POST', `/api/groups/${group.id}/transfer-ownership`), 0,
        'opening the confirmation must not send a request');

    const input = alicePanel.querySelector('#grp-transfer-input');
    const confirmBtn = alicePanel.querySelector('#grp-transfer-confirm');
    const err = alicePanel.querySelector('#grp-transfer-error');
    assert.equal(err.getAttribute('role'), 'alert');

    // Wrong typed name is rejected client-side with no request.
    input.value = 'not the group name';
    input.dispatchEvent(new alice.actor.window.Event('input'));
    confirmBtn.click();
    assert.equal(err.hidden, false, 'wrong group name did not show the alert');
    assert.ok(input.classList.contains('has-error'));
    assert.equal(requestCount(alice, 'POST', `/api/groups/${group.id}/transfer-ownership`), 0,
        'wrong group name still sent the transfer request');
    assert.equal(roleOf(alicePanel, 'alice'), 'owner');

    // Exact name + Enter submits the transfer.
    input.value = groupName;
    input.dispatchEvent(new alice.actor.window.Event('input'));
    assert.equal(err.hidden, true);
    input.dispatchEvent(new alice.actor.window.KeyboardEvent('keydown', {
        key: 'Enter', bubbles: true,
    }));

    assert.ok(await waitFor(alice, () => roleOf(alicePanel, 'bob') === 'owner'),
        'transferring client did not show Bob as owner');
    assert.ok(await waitFor(alice, () => roleOf(alicePanel, 'alice') === 'admin'),
        'transferring client did not show Alice as admin');
    assert.ok(await waitFor(bob, () => roleOf(bobPanel, 'bob') === 'owner'),
        'second client did not show Bob as owner without a reload');
    assert.ok(await waitFor(bob, () => roleOf(bobPanel, 'alice') === 'admin'),
        'second client did not show Alice as admin without a reload');

    assert.equal(requestCount(alice, 'POST', `/api/groups/${group.id}/transfer-ownership`), 1,
        'expected exactly one transfer request');
    assert.equal(alicePanel.querySelector('.grp-transfer-confirm'), null,
        'confirmation did not close after success');
    assert.equal(await waitFor(alice, (d) => {
        const t = d.querySelector('dialog.grp-dialog .toast.success');
        return t?.textContent === 'Ownership transferred' ? t : null;
    }) !== null, true, 'success toast missing');

    // Controls follow the new roles in both already-open dialogs.
    assert.equal(memberRow(alicePanel, 'bob').querySelector('[data-member-actions]'), null,
        'new admin must not get owner-only actions on the new owner');
    assert.equal(alicePanel.querySelectorAll('[data-member-actions]').length, 0,
        'new admin (Alice) sees member action menus');
    assert.ok(alicePanel.querySelector('#add-member-list'), 'new admin still sees Add people');
    assert.ok(alicePanel.querySelector('#grp-rename-start'), 'new admin still sees Rename');

    assert.ok(memberRow(bobPanel, 'alice').querySelector('[data-member-actions]'),
        'new owner (Bob) did not get member actions on Alice');
    assert.deepEqual(menuLabels(bobPanel, 'alice'),
        ['Remove admin', 'Transfer ownership']);
    assert.equal(memberRow(bobPanel, 'bob').querySelector('[data-member-actions]'), null,
        'new owner must not get an actions menu on their own row');

    // The former owner is now an admin and is refused owner-only endpoints.
    await assert.rejects(
        apiCall(server.origin, alice.ident.token, `/api/groups/${group.id}/transfer-ownership`, {
            method: 'POST', body: JSON.stringify({ userId: bob.ident.id }),
        }),
        /403.*Only the group owner can do this/s
    );
    await assert.rejects(
        apiCall(server.origin, alice.ident.token, `/api/groups/${group.id}/admins/${bob.ident.id}`, {
            method: 'POST',
        }),
        /403.*Only the group owner can do this/s
    );

    // The transfer is persisted on the server.
    const members = await apiCall(server.origin, bob.ident.token, `/api/groups/${group.id}/members`);
    const roles = Object.fromEntries(members.map((m) => [m.username, m.role]));
    assert.equal(roles[bob.n], 'owner');
    assert.equal(roles[alice.n], 'admin');

    closeDialog(alicePanel);
    closeDialog(bobPanel);
});
