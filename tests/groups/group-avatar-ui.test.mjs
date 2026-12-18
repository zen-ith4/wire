// tests/groups/group-avatar-ui.test.mjs
//
// Roadmap R1.1 (avatar part): group avatar pick/preview/upload in the
// settings dialog, the members-only permission gate, client-side validation
// matching groupAvatarUpload, and the live avatar display (and cache busting
// by avatar_path) on a second client without a reload.
//
// Real server + sockets + client modules in jsdom via _browser-actor; no
// Chromium. The actor's Image polyfill stands in for jsdom's missing blob
// image decoder so ui/avatar.js's real validation/cache path runs.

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
const JPG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

let shared = null;
const cleanups = [];
after(async () => {
    for (const fn of cleanups.reverse()) { try { await fn(); } catch { /* ignore */ } }
});

let seq = 0;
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

function makeGroup(server, alice, bob, name) {
    return (async () => {
        const group = await apiCall(server.origin, alice.ident.token, '/api/groups', {
            method: 'POST', body: JSON.stringify({ name }),
        });
        await apiCall(server.origin, alice.ident.token, `/api/groups/${group.id}/members`, {
            method: 'POST', body: JSON.stringify({ user_id: bob.ident.id }),
        });
        return group;
    })();
}

function pickFile(u, panel, file) {
    const input = panel.querySelector('#grp-avatar-input');
    assert.ok(input, 'avatar file input missing');
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new u.actor.window.Event('change'));
    return input;
}

function avatarPosts(u, groupId) {
    return u.actor.fetchLog.filter(
        (f) => f.method === 'POST' && f.url.endsWith(`/api/groups/${groupId}/avatar`)
    ).length;
}

function avatarGets(u, groupId) {
    return u.actor.fetchLog.filter(
        (f) => f.method === 'GET' && f.url.endsWith(`/api/groups/${groupId}/avatar`)
    ).length;
}

test('owner uploads a group avatar; preview and stored avatar show; a second client updates and a new path busts the cache', async () => {
    const { server, users } = await boot(['alice', 'bob']);
    const { alice, bob } = users;
    const group = await makeGroup(server, alice, bob, 'avatar group');

    await mount(alice);
    await mount(bob);
    await openGroup(alice, group.id);
    await openGroup(bob, group.id);

    assert.equal(avatarGets(alice, group.id), 0, 'no avatar fetch before one exists');
    assert.equal(avatarGets(bob, group.id), 0, 'no avatar fetch before one exists');
    assert.equal(
        bob.actor.window.document.querySelector('#group-active-panel .chat-top-avatar .avatar-initials')?.textContent,
        'A',
        'initials fallback should show before an avatar exists'
    );

    const panel = await openSettings(alice, group.id);
    const changeBtn = panel.querySelector('#grp-avatar-change');
    const input = panel.querySelector('#grp-avatar-input');
    assert.ok(changeBtn, 'owner must get the change-photo control');
    assert.ok(input, 'owner must get the avatar file input');
    assert.match(input.getAttribute('accept'), /image\/png/);

    const firstAvatar = panel.querySelector('.grp-settings-avatar');
    pickFile(alice, panel, new File([PNG_BYTES], 'group.png', { type: 'image/png' }));
    assert.ok(firstAvatar.style.backgroundImage.includes('blob:'),
        'the picked file must preview immediately while it uploads');

    const refreshed = await waitFor(alice, () => {
        const el = panel.querySelector('.grp-settings-avatar');
        return el && el !== firstAvatar && el.style.backgroundImage.includes('blob:') ? el : null;
    });
    assert.ok(refreshed, 'dialog avatar did not update after upload');
    assert.equal(panel.querySelector('.grp-settings-avatar .avatar-initials')?.textContent, '',
        'initials should be hidden while the avatar image is shown');

    const toast = await waitFor(alice, (d) => {
        const t = d.querySelector('dialog.grp-dialog .toast');
        return t?.textContent === 'Photo updated' ? t : null;
    });
    assert.ok(toast, 'success toast missing');
    assert.equal(avatarPosts(alice, group.id), 1, 'expected exactly one upload request');

    const list = await apiCall(server.origin, alice.ident.token, '/api/groups');
    const firstPath = list.find((g) => g.id === group.id)?.avatar_path;
    assert.ok(firstPath, 'server did not store the avatar_path');

    const bobHeader = await waitFor(bob, (d) => {
        const el = d.querySelector('#group-active-panel .chat-top-avatar');
        return el && el.style.backgroundImage.includes('blob:') ? el : null;
    });
    assert.ok(bobHeader, 'second client chat header never showed the avatar without reload');
    const bobRow = await waitFor(bob, (d) => {
        const el = d.querySelector(`#group-list [data-group-id="${group.id}"] .conv-avatar`);
        return el && el.style.backgroundImage.includes('blob:') ? el : null;
    });
    assert.ok(bobRow, 'second client group list row never showed the avatar without reload');
    const firstBobGets = avatarGets(bob, group.id);
    const firstBobBg = bobHeader.style.backgroundImage;
    assert.ok(firstBobGets >= 1, 'second client did not fetch the group avatar');
    assert.equal(avatarGets(alice, group.id), 1, 'list + header should share one cached fetch');

    // Second upload gets a new server filename: the cache key includes
    // avatar_path, so both clients fetch the new image without a reload.
    const oldAvatar = panel.querySelector('.grp-settings-avatar');
    pickFile(alice, panel, new File([JPG_BYTES], 'group.jpg', { type: 'image/jpeg' }));
    const refreshedAgain = await waitFor(alice, () => {
        const el = panel.querySelector('.grp-settings-avatar');
        return el && el !== oldAvatar && el.style.backgroundImage.includes('blob:') ? el : null;
    });
    assert.ok(refreshedAgain, 'dialog avatar did not update after the second upload');
    assert.equal(avatarPosts(alice, group.id), 2, 'expected a second upload request');

    const list2 = await apiCall(server.origin, alice.ident.token, '/api/groups');
    const secondPath = list2.find((g) => g.id === group.id)?.avatar_path;
    assert.ok(secondPath && secondPath !== firstPath, 'second upload must store a new avatar_path');

    const bobUpdated = await waitFor(bob, (d) => {
        const el = d.querySelector('#group-active-panel .chat-top-avatar');
        return el && el.style.backgroundImage.includes('blob:') && el.style.backgroundImage !== firstBobBg
            ? el : null;
    });
    assert.ok(bobUpdated, 'second avatar did not replace the first on the other client');
    await waitFor(bob, () => avatarGets(bob, group.id) > firstBobGets);
    assert.ok(avatarGets(bob, group.id) > firstBobGets,
        'a changed avatar_path must miss the old cache entry and refetch');

    closeDialog(panel);
});

test('a member sees no avatar edit control, a forced upload gets the server 403, and a promoted admin can upload', async () => {
    const { server, users } = await boot(['alice', 'bob']);
    const { alice, bob } = users;
    const group = await makeGroup(server, alice, bob, 'member cannot set avatar');

    await mount(bob);
    await openGroup(bob, group.id);

    const panel = await openSettings(bob, group.id);
    assert.equal(panel.querySelector('#grp-avatar-change'), null, 'member sees Change photo');
    assert.equal(panel.querySelector('#grp-avatar-input'), null, 'member gets an avatar input');
    assert.equal(panel.querySelector('#grp-rename-start'), null, 'member sees Rename');
    closeDialog(panel);

    await assert.rejects(
        apiCall(server.origin, bob.ident.token, `/api/groups/${group.id}/avatar`, {
            method: 'POST', body: JSON.stringify({}),
        }),
        /403.*Only the owner or an admin can change the group avatar/s
    );

    await apiCall(server.origin, alice.ident.token, `/api/groups/${group.id}/admins/${bob.ident.id}`, {
        method: 'POST',
    });
    await sleep(800);

    const adminPanel = await openSettings(bob, group.id);
    assert.ok(adminPanel.querySelector('#grp-avatar-change'), 'promoted admin has no change-photo control');
    const oldAdminAvatar = adminPanel.querySelector('.grp-settings-avatar');
    pickFile(bob, adminPanel, new File([PNG_BYTES], 'admin.png', { type: 'image/png' }));

    const updated = await waitFor(bob, () => {
        const el = adminPanel.querySelector('.grp-settings-avatar');
        return el && el !== oldAdminAvatar && el.style.backgroundImage.includes('blob:') ? el : null;
    });
    assert.ok(updated, 'admin upload did not render');
    assert.equal(avatarPosts(bob, group.id), 1);

    const list = await apiCall(server.origin, bob.ident.token, '/api/groups');
    assert.ok(list.find((g) => g.id === group.id)?.avatar_path, 'admin upload was not persisted');
    closeDialog(adminPanel);
});

test('client-side validation rejects wrong types, wrong extensions and oversized files without a request', async () => {
    const { server, users } = await boot(['alice', 'bob']);
    const { alice, bob } = users;
    const group = await makeGroup(server, alice, bob, 'avatar validation');

    await mount(alice);
    await openGroup(alice, group.id);
    const panel = await openSettings(alice, group.id);

    pickFile(alice, panel, new File(['x'], 'not-an-image.txt', { type: 'text/plain' }));
    let errorToast = await waitFor(alice, (d) => {
        const t = d.querySelector('dialog.grp-dialog .toast.error');
        return t?.textContent.includes('Please choose a JPG, PNG, WEBP, or GIF image.') ? t : null;
    });
    assert.ok(errorToast, 'wrong MIME type did not show the validation toast');
    assert.equal(avatarPosts(alice, group.id), 0, 'invalid type still sent an upload');

    pickFile(alice, panel, new File([PNG_BYTES], 'spoofed.svg', { type: 'image/png' }));
    errorToast = await waitFor(alice, (d) => {
        const t = d.querySelector('dialog.grp-dialog .toast.error');
        return t?.textContent.includes('Please choose a JPG, PNG, WEBP, or GIF image.') ? t : null;
    });
    assert.ok(errorToast, 'wrong extension did not show the validation toast');
    assert.equal(avatarPosts(alice, group.id), 0, 'wrong extension still sent an upload');

    pickFile(alice, panel, new File(
        [new Uint8Array(5 * 1024 * 1024 + 1)],
        'too-big.png',
        { type: 'image/png' }
    ));
    errorToast = await waitFor(alice, (d) => {
        const t = d.querySelector('dialog.grp-dialog .toast.error');
        return t?.textContent.includes('Image is too large (max 5MB).') ? t : null;
    });
    assert.ok(errorToast, 'oversized file did not show the validation toast');
    assert.equal(avatarPosts(alice, group.id), 0, 'oversized file still sent an upload');
    assert.equal(panel.querySelector('.grp-settings-avatar').style.backgroundImage, '',
        'rejected picks must not leave a preview');

    closeDialog(panel);
});
