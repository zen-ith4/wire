// tests/groups/group-delete-ui.test.mjs
//
// Roadmap R1.3: owner-only "Delete group" from the group-settings danger
// zone, typed-name confirmation, and the cleanup every member sees when
// the group disappears: open dialogs close, the thread is dropped, the
// group leaves the list, sender keys are forgotten. Real server, sockets
// and jsdom actors (no Chromium).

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

async function makeGroup(server, owner, ...others) {
    const group = await apiCall(server.origin, owner.ident.token, '/api/groups', {
        method: 'POST', body: JSON.stringify({ name: `group ${owner.n}-${Date.now()}` }),
    });
    for (const other of others) {
        await apiCall(server.origin, owner.ident.token, `/api/groups/${group.id}/members`, {
            method: 'POST', body: JSON.stringify({ user_id: other.ident.id }),
        });
    }
    return group;
}

function requestCount(u, method, suffix) {
    return u.actor.fetchLog.filter(
        (r) => r.method === method && r.url.endsWith(suffix)
    ).length;
}

async function addMember(server, owner, group, user) {
    await apiCall(server.origin, owner.ident.token, `/api/groups/${group.id}/members`, {
        method: 'POST', body: JSON.stringify({ user_id: user.ident.id }),
    });
    await owner.group.loadGroupsList();
    await user.group.loadGroupsList();
}

test('delete group: the owner sees the danger zone, an admin and a member do not', async () => {
    const { server, users } = await boot(['alice', 'bob', 'carol']);
    const { alice, bob, carol } = users;
    for (const u of Object.values(users)) await mount(u);

    const group = await makeGroup(server, alice);
    await addMember(server, alice, group, bob);
    await apiCall(server.origin, alice.ident.token, `/api/groups/${group.id}/admins/${bob.ident.id}`, { method: 'POST' });

    // Owner: danger zone with a working button.
    await openGroup(alice, group.id);
    const ownerPanel = await openSettings(alice, group.id);
    assert.ok(ownerPanel.querySelector('#grp-delete-start'), 'the owner sees Delete group');
    assert.match(ownerPanel.querySelector('#grp-delete-start').textContent.trim(), /Delete group/);
    assert.ok(ownerPanel.querySelector('.grp-danger-zone'), 'danger zone section present');

    // Admin: no danger zone at all.
    const adminPanel = await openSettings(bob, group.id);
    assert.ok(!adminPanel.querySelector('#grp-delete-start'),
        'an admin must not see the delete control');
    assert.ok(!adminPanel.querySelector('.grp-danger-zone'),
        'an admin must not see a danger zone');

    // Plain member: same.
    await addMember(server, alice, group, carol);
    const memberPanel = await openSettings(carol, group.id);
    assert.ok(!memberPanel.querySelector('#grp-delete-start'),
        'a member must not see the delete control');
    memberPanel.closest('dialog')?.close();
    adminPanel.closest('dialog')?.close();
    ownerPanel.closest('dialog')?.close();
});

test('delete group: a non-owner is refused by the server', async () => {
    const { server, users } = await boot(['alice', 'bob', 'carol']);
    const { alice, bob } = users;
    for (const u of Object.values(users)) await mount(u);

    const group = await makeGroup(server, alice, bob);

    // The server refuses a non-owner and the group survives.
    const refused = await apiCall(server.origin, bob.ident.token, `/api/groups/${group.id}`, { method: 'DELETE' })
        .then(() => null)
        .catch((e) => e);
    assert.match(String(refused?.message || ''), /\b403\b/, 'a member delete attempt was not refused with 403');
    assert.match(String(refused?.message || ''), /owner/i, 'the refusal does not name the owner rule');

    const still = await apiCall(server.origin, alice.ident.token, `/api/groups/${group.id}/members`);
    assert.ok(Array.isArray(still) || still.members, 'the group still exists after the refusal');
});

test('delete group: typed name is required; Escape and wrong names send nothing', async () => {
    const { server, users } = await boot(['alice', 'bob']);
    const { alice } = users;
    for (const u of Object.values(users)) await mount(u);

    const group = await makeGroup(server, alice);
    await openGroup(alice, group.id);
    const panel = await openSettings(alice, group.id);

    const before = requestCount(alice, 'DELETE', `/api/groups/${group.id}`);

    panel.querySelector('#grp-delete-start').click();
    const input = panel.querySelector('#grp-delete-input');
    assert.ok(input, 'clicking Delete group opens the typed-name confirmation');
    const confirmBox = panel.querySelector('.grp-transfer-confirm');
    assert.ok(confirmBox?.textContent.includes(group.name),
        'the confirmation prompts for the group name');

    // Wrong name: inline error, no request.
    input.value = 'not the group name';
    input.dispatchEvent(new alice.actor.window.Event('input'));
    panel.querySelector('#grp-delete-confirm').click();
    await sleep(100);
    assert.equal(requestCount(alice, 'DELETE', `/api/groups/${group.id}`) - before, 0,
        'a wrong name must not send a delete request');
    const err = panel.querySelector('#grp-delete-error');
    assert.ok(err && !err.hidden, 'a wrong name shows the inline error');
    assert.equal(err.getAttribute('role'), 'alert');

    // Escape: prompt closes, no request.
    input.dispatchEvent(new alice.actor.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await sleep(50);
    assert.equal(requestCount(alice, 'DELETE', `/api/groups/${group.id}`) - before, 0,
        'escaping the prompt sends no delete request');
    assert.ok(!panel.querySelector('#grp-delete-input'),
        'escaping the prompt returns to the danger zone');

    // Re-open, type the exact name and press Enter.
    panel.querySelector('#grp-delete-start').click();
    const input2 = panel.querySelector('#grp-delete-input');
    input2.value = group.name;
    input2.dispatchEvent(new alice.actor.window.Event('input'));
    input2.dispatchEvent(new alice.actor.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await sleep(150);

    assert.equal(requestCount(alice, 'DELETE', `/api/groups/${group.id}`) - before, 1,
        'Enter with the exact name sends exactly one DELETE');
});

test('delete group: every member with the group open drops it, forgets keys and returns to the list', async () => {
    const { server, users } = await boot(['alice', 'bob', 'carol']);
    const { alice, bob, carol } = users;
    for (const u of Object.values(users)) await mount(u);

    const group = await makeGroup(server, alice, bob, carol);
    await openGroup(bob, group.id);           // bob has the thread open
    const bobPanel = await openSettings(bob, group.id);  // ...and its settings dialog

    // Opening the group stored bob's sender key in his device key store.
    const bobKeyStore = await bob.actor.importModule('crypto/groups/sender-key-store.js');
    let keysBefore = [];
    for (let i = 0; i < 60 && !keysBefore.length; i++) {
        keysBefore = await bobKeyStore.getAllSenderKeysForGroup(group.id);
        if (!keysBefore.length) await sleep(50);
    }
    assert.ok(keysBefore.length >= 1, 'bob stored no sender key for the group before deleting it');

    // Carol is on the group list (not in the thread).
    await carol.group.loadGroupsList();
    await carol.group.showGroups();

    const del = await apiCall(server.origin, alice.ident.token, `/api/groups/${group.id}`, { method: 'DELETE' });
    assert.equal(del.success, true, 'the owner delete succeeded');

    // Server state: the group is gone for everyone. requireMembership
    // answers 403 'Not a member' for a group whose rows no longer exist
    // (a surviving group would still answer 200 to bob).
    const gone = await apiCall(server.origin, bob.ident.token, `/api/groups/${group.id}/members`)
        .then(() => null)
        .catch((e) => e);
    assert.match(String(gone?.message || ''), /\b403\b/, 'the group row is gone server-side');
    assert.match(String(gone?.message || ''), /Not a member/, 'the group row is gone server-side');

    // Bob: dialog closed, thread dropped, back to the list, "Group deleted".
    // (The active-group reset happens after the branch's awaited
    // forgetGroupKeys, so poll for it rather than race it.)
    const dropped = await waitFor(bob, () => bob.group.getActiveGroupId() === null ? true : null);
    assert.ok(dropped, "bob's active group was not dropped");
    const dialogClosed = await waitFor(bob, (d) => d.querySelectorAll('dialog.grp-dialog').length === 0 ? true : null);
    assert.ok(dialogClosed, "bob's open settings dialog survived the group deletion");
    const toast = await waitFor(bob, (d) => {
        const t = [...d.querySelectorAll('.toast')].find((el) => el.textContent.trim() === 'Group deleted');
        return t ? true : null;
    }, 4000);
    assert.ok(toast, 'bob saw no "Group deleted" toast');
    const bobListGone = await waitFor(bob, (d) => {
        const items = [...d.querySelectorAll('#group-list [data-group-id]')];
        return items.some((i) => i.dataset.groupId === String(group.id)) ? null : true;
    });
    assert.ok(bobListGone, "bob's group list still shows the deleted group");

    // Carol: the list refresh removes the group too.
    const carolListGone = await waitFor(carol, (d) => {
        const items = [...d.querySelectorAll('#group-list [data-group-id]')];
        return items.some((i) => i.dataset.groupId === String(group.id)) ? null : true;
    });
    assert.ok(carolListGone, "carol's group list still shows the deleted group");

    // Bob forgot his sender keys: the device key store no longer holds any
    // for the group (forgetGroupKeys runs in the same removed branch, right
    // after the dialog closes -- poll rather than race it).
    let keysAfter = await bobKeyStore.getAllSenderKeysForGroup(group.id);
    for (let i = 0; i < 60 && keysAfter.length; i++) {
        await sleep(50);
        keysAfter = await bobKeyStore.getAllSenderKeysForGroup(group.id);
    }
    assert.equal(keysAfter.length, 0, 'bob still holds sender keys for a deleted group');

    // Alice (the deleting owner): her dialog closed via the same removed
    // event, and her active group is gone too.
    const aliceDropped = await waitFor(alice, () => alice.group.getActiveGroupId() === null ? true : null);
    assert.ok(aliceDropped, 'the owner is not left in a dead thread');
    const aliceDialogs = await waitFor(alice, (d) => d.querySelectorAll('dialog.grp-dialog').length === 0 ? true : null);
    assert.ok(aliceDialogs, "alice's settings dialog survived her own delete");
});