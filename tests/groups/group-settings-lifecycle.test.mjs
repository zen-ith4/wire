// tests/groups/group-settings-lifecycle.test.mjs
//
// R1.2 regression suite for the group-settings dialog lifecycle and the
// in-flight action state, on top of the promote/demote/transfer feature
// itself (covered by group-roles-ui.test.mjs). Real server, real sockets,
// real client modules in jsdom via _browser-actor (no Chromium).
//
// M1  unsaved rename draft survives a live membership refresh
// M2  settings dialogs close when the current user is removed or the group
//     is deleted; a confirmation hosted inside such a dialog is cancelled
//     exactly once and #confirm-modal survives the dialog's removal
// M3  the typed transfer confirmation follows a remote group rename
// M4  a pending action (promote/demote, transfer, remove, leave, avatar
//     upload, add people) stays disabled through a live refresh, cannot
//     send a duplicate request, and is released on success AND failure

import './_env.mjs';

import { test, after } from 'node:test';
import assert from 'node:assert/strict';

import { startTestServer } from './_test-server.mjs';
import { createBrowserActor } from './_browser-actor.mjs';
import { sleep, waitForConnect, signUpAndUnlock, apiCall } from './_roundtrip-helpers.mjs';

globalThis.__nodeFetch = globalThis.fetch;

const PNG_BYTES = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

// index.html carries this markup; the jsdom actors get their own bare page,
// so tests that drive the confirm flow inject it first.
const CONFIRM_MODAL_HTML = `
    <div class="modal" id="confirm-modal">
        <div class="modal-content confirm-modal-content">
            <h3 id="confirm-modal-title">Are you sure?</h3>
            <p id="confirm-modal-message"></p>
            <div class="confirm-modal-actions">
                <button id="confirm-modal-cancel" class="btn btn-ghost btn-sm" data-action="confirm-cancel">Cancel</button>
                <button id="confirm-modal-ok" class="btn btn-danger btn-sm" data-action="confirm-ok">Delete</button>
            </div>
        </div>
    </div>
`;

let shared = null;
const cleanups = [];
after(async () => {
    for (const fn of cleanups.reverse()) { try { await fn(); } catch { /* ignore */ } }
});

async function boot() {
    if (!shared) {
        const server = await startTestServer();
        cleanups.push(() => server.stop());
        const users = {};
        // REGISTER_MAX_ATTEMPTS is 5 per IP; four sign-ups leave headroom.
        for (const name of ['alice', 'bob', 'carol', 'dave']) {
            const actor = createBrowserActor(name, server.origin);
            cleanups.push(() => actor.dispose());
            const password = `pw-${name}-long-enough`;
            const ident = await signUpAndUnlock(actor, { username: name, email: `${name}@example.test`, password });
            ident.password = password;
            users[name] = { actor, ident, n: name };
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
    // A test whose assertions threw before its own closeDialog cleanup can
    // leave its settings dialog open; close any stale one so the query
    // below never picks up a previous test's panel.
    u.actor.window.document.querySelectorAll('dialog.grp-dialog').forEach((d) => d.close());
    await u.actor.window.openGroupSettings(groupId);
    const panel = u.actor.window.document.querySelector('dialog.grp-dialog .grp-dialog-panel');
    assert.ok(panel, 'settings dialog did not open');
    return panel;
}

function closeDialog(panel) {
    const dialog = panel?.closest?.('dialog');
    if (dialog && dialog.open) dialog.close();
}

async function waitFor(u, fn, ms = 8000) {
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

function injectConfirmModal(u) {
    u.actor.use();
    const doc = u.actor.window.document;
    if (!doc.getElementById('confirm-modal')) {
        doc.body.insertAdjacentHTML('beforeend', CONFIRM_MODAL_HTML);
    }
    return doc.getElementById('confirm-modal');
}

function pickFile(u, panel, file) {
    const input = panel.querySelector('#grp-avatar-input');
    assert.ok(input, 'avatar file input missing');
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new u.actor.window.Event('change'));
    return input;
}

// Carol joining is the cheapest way to produce a real, unrelated
// group:membership-changed event (which live-refreshes every open settings
// dialog of that group) while another action of ours is in flight.
async function addMember(server, actor, group, user) {
    await apiCall(server.origin, actor.ident.token, `/api/groups/${group.id}/members`, {
        method: 'POST', body: JSON.stringify({ user_id: user.ident.id }),
    });
}

async function waitDialogClosed(u) {
    return waitFor(u, (d) => d.querySelector('dialog.grp-dialog') === null ? d.body : null);
}

// ---------------------------------------------------------------------------
// M1: unsaved rename input survives a live refresh
// ---------------------------------------------------------------------------

test('M1: an unsaved rename draft survives a live membership refresh', async () => {
    const { server, users } = await boot();
    const { alice, bob, carol } = users;
    const group = await makeGroup(server, alice, bob, 'draft group');

    await mount(alice);
    await mount(bob);
    await openGroup(alice, group.id);
    const panel = await openSettings(alice, group.id);

    panel.querySelector('#grp-rename-start').click();
    const draft = 'unsaved draft name';
    const input = panel.querySelector('#grp-rename-input');
    assert.ok(input, 'rename form did not open');
    input.value = draft;
    input.dispatchEvent(new alice.actor.window.Event('input'));
    assert.equal(panel.querySelector('#grp-rename-count')?.textContent, `${draft.length}/100`);

    // Carol joins: her group:membership-changed event refreshes the dialog.
    await addMember(server, alice, group, carol);

    // The refresh re-renders the panel, so a NEW input element proves the
    // refresh happened; its value must still be the unsaved draft.
    const preserved = await waitFor(alice, () => {
        const el = panel.querySelector('#grp-rename-input');
        return el && el !== input && el.value === draft ? el : null;
    });
    assert.ok(preserved, 'the live refresh discarded the unsaved rename draft');
    assert.equal(panel.querySelector('#grp-rename-count')?.textContent, `${draft.length}/100`,
        'character counter lost the preserved draft');

    closeDialog(panel);
});

// ---------------------------------------------------------------------------
// M2: dialogs close on membership loss; pending confirms settle exactly once
// ---------------------------------------------------------------------------

test('M2: a settings dialog closes when its user is removed from the group', async () => {
    const { server, users } = await boot();
    const { alice, bob } = users;
    const group = await makeGroup(server, alice, bob, 'remove me group');

    await mount(alice);
    await mount(bob);
    await openGroup(bob, group.id);
    await openSettings(bob, group.id);
    assert.ok(bob.actor.window.document.querySelector('dialog.grp-dialog'),
        'control: the settings dialog is open');

    await apiCall(server.origin, alice.ident.token, `/api/groups/${group.id}/members/${bob.ident.id}`, {
        method: 'DELETE',
    });

    assert.ok(await waitDialogClosed(bob),
        'settings dialog stayed open after the member was removed');
});

test('M2: a settings dialog closes when its group is deleted', async () => {
    const { server, users } = await boot();
    const { alice, bob } = users;
    const group = await makeGroup(server, alice, bob, 'deleted group');

    await mount(alice);
    await mount(bob);
    await openGroup(bob, group.id);
    await openSettings(bob, group.id);
    assert.ok(bob.actor.window.document.querySelector('dialog.grp-dialog'),
        'control: the settings dialog is open');

    await apiCall(server.origin, alice.ident.token, `/api/groups/${group.id}`, { method: 'DELETE' });

    assert.ok(await waitDialogClosed(bob),
        'settings dialog stayed open after the group was deleted');
});

test('M2: closing a dialog cancels its pending confirmation exactly once', async () => {
    const { server, users } = await boot();
    const { alice, bob } = users;
    const group = await makeGroup(server, alice, bob, 'leave cancel group');

    await mount(alice);
    await mount(bob);
    const modal = injectConfirmModal(bob);
    await openGroup(bob, group.id);
    const panel = await openSettings(bob, group.id);

    panel.querySelector('#leave-group-btn').click();

    assert.equal(modal.parentNode, panel.closest('dialog'),
        'the confirmation should be hosted inside the dialog while pending');
    assert.ok(modal.classList.contains('active'));
    assert.equal(requestCount(bob, 'POST', '/leave'), 0, 'no leave request before confirming');

    // The group is deleted while Bob's leave confirmation is pending.
    await apiCall(server.origin, alice.ident.token, `/api/groups/${group.id}`, { method: 'DELETE' });

    assert.ok(await waitDialogClosed(bob),
        'settings dialog stayed open after the group was deleted');

    // The modal must not be destroyed with the dialog, and the cancelled
    // confirmation must never send the pending action.
    assert.equal(modal.parentNode, bob.actor.window.document.body,
        'the confirm modal must be returned to <body>, not destroyed with the dialog');
    assert.ok(!modal.classList.contains('active'),
        'the cancelled confirmation must not stay active');
    assert.equal(requestCount(bob, 'POST', '/leave'), 0,
        'a cancelled confirmation must never send the pending action');
});

test('M2: cancelPendingConfirm settles a pending confirmation once and is inert without one', async () => {
    const { server, users } = await boot();
    const { bob } = users;
    bob.actor.use();
    const modal = injectConfirmModal(bob);
    const confirm = await bob.actor.importModule('ui/confirm.js');

    assert.equal(confirm.cancelPendingConfirm(), false,
        'nothing is pending: a cancel must not claim to have settled a confirm');

    const p1 = confirm.showConfirm('first question');
    assert.ok(modal.classList.contains('active'));
    assert.equal(confirm.cancelPendingConfirm(), true,
        'a pending confirmation must settle when cancelled');
    assert.equal(await p1, false, 'a cancelled confirmation resolves as cancelled');
    assert.ok(!modal.classList.contains('active'));
    assert.equal(confirm.cancelPendingConfirm(), false,
        'after settling, a second cancel must not settle anything again');

    const p2 = confirm.showConfirm('second question');
    assert.equal(confirm.cancelPendingConfirm(), true);
    assert.equal(await p2, false);
});

// ---------------------------------------------------------------------------
// M3: the typed transfer confirmation follows a remote rename
// ---------------------------------------------------------------------------

test('M3: the typed transfer confirmation follows a remote rename', async () => {
    const { server, users } = await boot();
    const { alice, bob } = users;
    const group = await makeGroup(server, alice, bob, 'alpha club');

    await mount(alice);
    await mount(bob);
    await openGroup(alice, group.id);
    const panel = await openSettings(alice, group.id);

    clickMenuAction(panel, 'bob', 'transfer');
    const box = panel.querySelector('.grp-transfer-confirm');
    assert.ok(box, 'transfer confirmation did not open');
    assert.match(box.textContent, /alpha club/,
        'confirmation must show the group name as opened');

    await apiCall(server.origin, alice.ident.token, `/api/groups/${group.id}`, {
        method: 'PATCH', body: JSON.stringify({ name: 'beta club' }),
    });

    assert.ok(await waitFor(alice, () => {
        const b = panel.querySelector('.grp-transfer-confirm');
        return b && b.textContent.includes('beta club') ? b : null;
    }), 'the open confirmation did not pick up the renamed group');
    assert.ok(!panel.querySelector('.grp-transfer-confirm')?.textContent.includes('alpha club'),
        'the stale group name is still shown in the confirmation');

    const input = panel.querySelector('#grp-transfer-input');
    const confirmBtn = panel.querySelector('#grp-transfer-confirm');
    const err = panel.querySelector('#grp-transfer-error');

    // The stale name must no longer pass confirmation.
    input.value = 'alpha club';
    input.dispatchEvent(new alice.actor.window.Event('input'));
    confirmBtn.click();
    assert.equal(err.hidden, false, 'the stale group name must not pass confirmation');
    assert.equal(requestCount(alice, 'POST', '/transfer-ownership'), 0);

    // The current name passes and transfers exactly once.
    input.value = 'beta club';
    input.dispatchEvent(new alice.actor.window.Event('input'));
    assert.equal(err.hidden, true);
    confirmBtn.click();

    assert.ok(await waitFor(alice, () => roleOf(panel, 'bob') === 'owner' ? panel : null),
        'the transfer never completed');
    assert.equal(requestCount(alice, 'POST', '/transfer-ownership'), 1,
        'expected exactly one transfer request');

    closeDialog(panel);
});

// ---------------------------------------------------------------------------
// M4: pending actions stay disabled through live refreshes; no duplicates;
// failures release the control
// ---------------------------------------------------------------------------

test('M4: a pending transfer stays disabled through a live refresh and sends exactly once', async () => {
    const { server, users } = await boot();
    const { alice, bob, carol } = users;
    const group = await makeGroup(server, alice, bob, 'pending transfer group');

    await mount(alice);
    await mount(bob);
    await openGroup(alice, group.id);
    const panel = await openSettings(alice, group.id);

    alice.actor.delayNext('POST', new RegExp(`/api/groups/${group.id}/transfer-ownership$`), 1200);

    // alice's fetchLog is process-wide and an earlier test in this file
    // already sent a transfer; count deltas from here on.
    const transfersBefore = requestCount(alice, 'POST', '/transfer-ownership');

    clickMenuAction(panel, 'bob', 'transfer');
    const input = panel.querySelector('#grp-transfer-input');
    input.value = 'pending transfer group';
    input.dispatchEvent(new alice.actor.window.Event('input'));
    const confirmBtn = panel.querySelector('#grp-transfer-confirm');
    assert.ok(confirmBtn);
    confirmBtn.click();

    assert.equal(requestCount(alice, 'POST', '/transfer-ownership') - transfersBefore, 1,
        'the transfer request must be in flight');
    assert.equal(confirmBtn.disabled, true, 'the confirm button must be disabled while pending');
    assert.match(confirmBtn.textContent, /Transferring…/);

    // Unrelated membership event while the transfer is in flight.
    await addMember(server, alice, group, carol);

    const refreshed = await waitFor(alice, () => {
        const btn = panel.querySelector('#grp-transfer-confirm');
        return btn && btn !== confirmBtn && btn.disabled ? btn : null;
    });
    assert.ok(refreshed,
        'a live refresh re-enabled the in-flight transfer confirm button');
    refreshed.click();
    await sleep(150);
    assert.equal(requestCount(alice, 'POST', '/transfer-ownership') - transfersBefore, 1,
        'a re-click during flight must not send a second transfer request');

    assert.ok(await waitFor(alice, () => roleOf(panel, 'bob') === 'owner' ? panel : null),
        'the held transfer never completed');
    assert.equal(requestCount(alice, 'POST', '/transfer-ownership') - transfersBefore, 1);
    assert.equal(panel.querySelector('.grp-transfer-confirm'), null,
        'the confirmation box must close after a successful transfer');

    closeDialog(panel);
});

test('M4: a pending promote stays disabled through a live refresh and completes once', async () => {
    const { server, users } = await boot();
    const { alice, bob, carol } = users;
    const group = await makeGroup(server, alice, bob, 'pending promote group');

    await mount(alice);
    await mount(bob);
    await openGroup(alice, group.id);
    const panel = await openSettings(alice, group.id);

    alice.actor.delayNext('POST', new RegExp(`/api/groups/${group.id}/admins/${bob.ident.id}$`), 1200);

    const item = clickMenuAction(panel, 'bob', 'promote');

    // Unrelated membership event while the promote is in flight.
    await addMember(server, alice, group, carol);

    const refreshed = await waitFor(alice, () => {
        const it = menuItem(panel, 'bob', 'promote');
        return it && it !== item && it.disabled ? it : null;
    });
    assert.ok(refreshed,
        'a live refresh re-enabled the in-flight promote menu item');

    assert.ok(await waitFor(alice, () => roleOf(panel, 'bob') === 'admin' ? panel : null),
        'the held promote never completed');
    assert.equal(requestCount(alice, 'POST', `/admins/${bob.ident.id}`), 1,
        'expected exactly one promote request');

    closeDialog(panel);
});

test('M4: a failed role change releases the pending state and restores the control', async () => {
    const { server, users } = await boot();
    const { alice, bob } = users;
    const group = await makeGroup(server, alice, bob, 'role failure group');

    await mount(alice);
    await mount(bob);
    await openGroup(alice, group.id);
    const panel = await openSettings(alice, group.id);

    // Promote Bob for real first, so the failing call below is a demote.
    clickMenuAction(panel, 'bob', 'promote');
    assert.ok(await waitFor(alice, () => roleOf(panel, 'bob') === 'admin' ? panel : null),
        'control: Bob was not promoted');

    alice.actor.failNext('DELETE', new RegExp(`/api/groups/${group.id}/admins/${bob.ident.id}$`));

    clickMenuAction(panel, 'bob', 'demote');

    const toast = await waitFor(alice, (d) => {
        const t = d.querySelector('dialog.grp-dialog .toast.error');
        return t && t.textContent.includes('Failed to fetch') ? t : null;
    });
    assert.ok(toast, 'the failed demote produced no error toast');

    // The control must be usable again after the failure.
    const row = memberRow(panel, 'bob');
    assert.ok(row, 'Bob disappeared from the member list after a failed demote');
    row.querySelector('[data-member-actions]').click();
    const retried = menuItem(panel, 'bob', 'demote');
    assert.ok(retried, 'Remove admin menu item missing after the failure');
    assert.equal(retried.disabled, false,
        'the control stayed disabled after the failed request');

    // And the retry really works.
    retried.click();
    assert.ok(await waitFor(alice, () => roleOf(panel, 'bob') === 'member' ? panel : null),
        'the retry after a failure did not demote Bob');
    assert.equal(requestCount(alice, 'DELETE', `/admins/${bob.ident.id}`), 2,
        'expected the failed request plus the successful retry');

    closeDialog(panel);
});

test('M4: a pending remove stays disabled through a live refresh and sends exactly once', async () => {
    const { server, users } = await boot();
    const { alice, bob, carol } = users;
    const group = await makeGroup(server, alice, bob, 'pending remove group');

    await mount(alice);
    await mount(bob);
    injectConfirmModal(alice);
    await openGroup(alice, group.id);
    const panel = await openSettings(alice, group.id);

    alice.actor.delayNext('DELETE', new RegExp(`/api/groups/${group.id}/members/${bob.ident.id}$`), 1200);

    const removeBtn = memberRow(panel, 'bob')?.querySelector('[data-remove-user]');
    assert.ok(removeBtn, 'Remove button missing on Bob\'s row');
    removeBtn.click();

    const modal = alice.actor.window.document.getElementById('confirm-modal');
    assert.equal(modal?.parentNode, panel.closest('dialog'),
        'the remove confirmation should be hosted inside the dialog');
    modal.querySelector('#confirm-modal-ok').click();
    // The remove handler resumes on a microtask after its awaited
    // confirmation; give it a beat before counting requests.
    await sleep(100);

    assert.equal(requestCount(alice, 'DELETE', `/members/${bob.ident.id}`), 1,
        'the remove request must be in flight');

    // Unrelated membership event while the remove is in flight.
    await addMember(server, alice, group, carol);

    const refreshed = await waitFor(alice, () => {
        const btn = memberRow(panel, 'bob')?.querySelector('[data-remove-user]');
        return btn && btn !== removeBtn && btn.disabled ? btn : null;
    });
    assert.ok(refreshed, 'a live refresh re-enabled the in-flight Remove button');
    refreshed.click();
    await sleep(150);
    assert.equal(requestCount(alice, 'DELETE', `/members/${bob.ident.id}`), 1,
        'a re-click during flight must not send a second remove request');

    assert.ok(await waitFor(alice, () => memberRow(panel, 'bob') === null ? panel : null),
        'the held remove never completed');
    assert.equal(requestCount(alice, 'DELETE', `/members/${bob.ident.id}`), 1);

    closeDialog(panel);
});

test('M4: a pending leave stays disabled through a live refresh and closes the dialog once', async () => {
    const { server, users } = await boot();
    const { alice, bob, carol } = users;
    const group = await makeGroup(server, alice, bob, 'pending leave group');

    await mount(alice);
    await mount(bob);
    injectConfirmModal(alice);
    await openGroup(alice, group.id);
    const panel = await openSettings(alice, group.id);

    alice.actor.delayNext('POST', new RegExp(`/api/groups/${group.id}/leave$`), 1200);

    const leaveBtn = panel.querySelector('#leave-group-btn');
    assert.ok(leaveBtn);
    leaveBtn.click();

    const modal = alice.actor.window.document.getElementById('confirm-modal');
    assert.equal(modal?.parentNode, panel.closest('dialog'),
        'the leave confirmation should be hosted inside the dialog');
    modal.querySelector('#confirm-modal-ok').click();
    // The leave handler resumes on a microtask after its awaited
    // confirmation; give it a beat before counting requests.
    await sleep(100);

    assert.equal(requestCount(alice, 'POST', '/leave'), 1,
        'the leave request must be in flight');

    // Unrelated membership event while the leave is in flight.
    await addMember(server, alice, group, carol);

    const refreshed = await waitFor(alice, () => {
        const btn = panel.querySelector('#leave-group-btn');
        return btn && btn !== leaveBtn && btn.disabled ? btn : null;
    });
    assert.ok(refreshed, 'a live refresh re-enabled the in-flight Leave button');
    assert.match(refreshed.textContent, /Leaving…/);
    refreshed.click();
    await sleep(150);
    assert.equal(requestCount(alice, 'POST', '/leave'), 1,
        'a re-click during flight must not send a second leave request');

    assert.ok(await waitDialogClosed(alice),
        'the dialog did not close after the held leave completed');
    assert.equal(requestCount(alice, 'POST', '/leave'), 1,
        'expected exactly one leave request');
});

test('M4: a pending avatar upload stays disabled through a live refresh and sends exactly once', async () => {
    const { server, users } = await boot();
    const { alice, bob, carol } = users;
    const group = await makeGroup(server, alice, bob, 'pending avatar group');

    await mount(alice);
    await mount(bob);
    await openGroup(alice, group.id);
    const panel = await openSettings(alice, group.id);

    alice.actor.delayNext('POST', new RegExp(`/api/groups/${group.id}/avatar$`), 1200);

    const changeBtn = panel.querySelector('#grp-avatar-change');
    assert.ok(changeBtn, 'owner has no change-photo control');
    pickFile(alice, panel, new File([PNG_BYTES], 'group.png', { type: 'image/png' }));

    assert.equal(requestCount(alice, 'POST', '/avatar'), 1,
        'the avatar upload must be in flight');
    assert.equal(changeBtn.disabled, true, 'the upload control must be disabled while pending');

    // Unrelated membership event while the upload is in flight.
    await addMember(server, alice, group, carol);

    const refreshed = await waitFor(alice, () => {
        const btn = panel.querySelector('#grp-avatar-change');
        return btn && btn !== changeBtn && btn.disabled ? btn : null;
    });
    assert.ok(refreshed, 'a live refresh re-enabled the in-flight avatar upload control');
    refreshed.click();
    await sleep(150);
    assert.equal(requestCount(alice, 'POST', '/avatar'), 1,
        'a re-click during flight must not send a second upload');

    const toast = await waitFor(alice, (d) => {
        const t = d.querySelector('dialog.grp-dialog .toast.success');
        return t && t.textContent === 'Photo updated' ? t : null;
    });
    assert.ok(toast, 'the held avatar upload never completed');
    assert.equal(requestCount(alice, 'POST', '/avatar'), 1);

    closeDialog(panel);
});

test('M4: a pending add-people stays disabled through a live refresh and sends exactly once', async () => {
    const { server, users } = await boot();
    const { alice, bob, carol, dave } = users;
    const group = await makeGroup(server, alice, bob, 'pending add group');

    await mount(alice);
    await mount(bob);
    await openGroup(alice, group.id);
    const panel = await openSettings(alice, group.id);

    alice.actor.delayNext('POST', new RegExp(`/api/groups/${group.id}/members$`), 1200);

    const row = panel.querySelector(`.grp-picker-row[data-user-id="${dave.ident.id}"]`);
    assert.ok(row, 'Dave is not in the add-people picker');
    row.click();
    const addBtn = panel.querySelector('#add-member-btn');
    assert.ok(addBtn);
    addBtn.click();

    assert.equal(requestCount(alice, 'POST', '/members'), 1,
        'the add request must be in flight');

    // Unrelated membership event while the add is in flight.
    await addMember(server, alice, group, carol);

    const refreshed = await waitFor(alice, () => {
        const btn = panel.querySelector('#add-member-btn');
        return btn && btn !== addBtn && btn.disabled ? btn : null;
    });
    assert.ok(refreshed, 'a live refresh re-enabled the in-flight Add button');
    assert.match(refreshed.textContent, /Adding…/);
    refreshed.click();
    await sleep(150);
    assert.equal(requestCount(alice, 'POST', '/members'), 1,
        'a re-click during flight must not send a second add request');

    assert.ok(await waitFor(alice, () => memberRow(panel, 'dave') ? panel : null),
        'the held add never completed');
    assert.equal(requestCount(alice, 'POST', '/members'), 1,
        'the UI-driven add must have sent exactly one request');

    closeDialog(panel);
});