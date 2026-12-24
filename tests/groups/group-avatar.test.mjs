// tests/groups/group-avatar.test.mjs
//
// GET /api/groups/:groupId/avatar (roadmap R1.1 prerequisite): the read side
// of the group avatar upload. Real server (Express + routes + middleware,
// in-memory SQLite), real multipart upload.
//
// The route mirrors GET /api/me/avatar/:userId (getAvatar + avatarMediaAuth)
// with one difference that matters here: group avatars are members-only.
// Non-members must get 403 before any filesystem/avatar_path access, and a
// user-avatar media token must not be replayable against a same-numbered
// group id.

import './_env.mjs';

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startTestServer } from './_test-server.mjs';

const require = createRequire(import.meta.url);
const cred = require('../../utils/credentials.js');
const jwt = require('../../utils/jwt.js');

const PNG_BYTES = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

let seq = 0;

async function makeUser(server, label) {
    const username = `${label}${seq++}`;
    const salt = cred.newKdfSalt();
    const { authKey } = cred.deriveCredentialsNode('a very long group avatar probe password', salt);
    const credentials = {
        username,
        email: `${username}@x.invalid`,
        auth_key: authKey,
        kdf_salt: salt,
        kdf_iterations: cred.KDF_ITERATIONS,
    };

    const registered = await fetch(`${server.origin}/api/auth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(credentials),
    });
    assert.equal(registered.status, 201, await registered.text());

    const login = await fetch(`${server.origin}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, auth_key: authKey }),
    });
    const loginText = await login.text();
    assert.equal(login.status, 200, loginText);
    const { token } = JSON.parse(loginText);

    const me = await fetch(`${server.origin}/api/me`, {
        headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(me.status, 200);
    return { username, token, id: (await me.json()).id };
}

function api(server, token, path, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (token) headers.authorization = `Bearer ${token}`;
    if (path.startsWith('/api/groups')) headers['X-Wire-Group-Proto'] = '2';
    return fetch(`${server.origin}${path}`, { ...options, headers });
}

let shared = null;
after(async () => { if (shared) await shared.server.stop(); });

async function boot() {
    if (!shared) {
        const server = await startTestServer();
        const alice = await makeUser(server, 'owner');
        const bob = await makeUser(server, 'member');
        const carol = await makeUser(server, 'outsider');
        shared = { server, alice, bob, carol };
    }
    return shared;
}

async function createGroupWithMember(server, owner, member, name) {
    const created = await api(server, owner.token, '/api/groups', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
    });
    const createdText = await created.text();
    assert.equal(created.status, 201, createdText);
    const group = JSON.parse(createdText);

    if (member) {
        const added = await api(server, owner.token, `/api/groups/${group.id}/members`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ user_id: member.id }),
        });
        assert.ok(added.ok, `add member failed: ${added.status} ${await added.text()}`);
    }
    return group;
}

async function uploadAvatar(server, owner, groupId) {
    const form = new FormData();
    form.append('avatar', new Blob([PNG_BYTES], { type: 'image/png' }), 'group.png');
    const res = await api(server, owner.token, `/api/groups/${groupId}/avatar`, {
        method: 'POST',
        body: form,
    });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    return JSON.parse(text);
}

test('member: GET /api/groups/:groupId/avatar returns the uploaded bytes and content type', async () => {
    const { server, alice, bob } = await boot();
    const group = await createGroupWithMember(server, alice, bob, 'member reads avatar');

    const before = await api(server, bob.token, `/api/groups/${group.id}/avatar`);
    assert.equal(before.status, 404, 'a group with no avatar must 404 for a member');
    assert.deepEqual(await before.json(), { error: 'No avatar' });

    const uploaded = await uploadAvatar(server, alice, group.id);
    assert.match(uploaded.avatar_path, /\.png$/);

    for (const user of [alice, bob]) {
        const res = await api(server, user.token, `/api/groups/${group.id}/avatar`);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('content-type'), 'image/png');
        assert.equal(res.headers.get('cache-control'), 'no-cache');
        const bytes = new Uint8Array(await res.arrayBuffer());
        assert.deepEqual([...bytes], [...PNG_BYTES]);
    }
});

test('non-member: GET /api/groups/:groupId/avatar is refused with 403 and the bytes are not served', async () => {
    const { server, alice, bob, carol } = await boot();
    const group = await createGroupWithMember(server, alice, bob, 'outsider cannot read avatar');
    await uploadAvatar(server, alice, group.id);

    // Control: the member CAN read it, so the 403 below is the membership gate.
    const control = await api(server, bob.token, `/api/groups/${group.id}/avatar`);
    assert.equal(control.status, 200);

    const res = await api(server, carol.token, `/api/groups/${group.id}/avatar`);
    assert.equal(res.status, 403);
    assert.deepEqual(await res.json(), { error: 'Not a member of this group' });
    assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
});

test('unauthenticated: GET /api/groups/:groupId/avatar is refused with 401', async () => {
    const { server, alice, bob } = await boot();
    const group = await createGroupWithMember(server, alice, bob, 'no token no avatar');
    await uploadAvatar(server, alice, group.id);

    const none = await api(server, null, `/api/groups/${group.id}/avatar`);
    assert.equal(none.status, 401);
    assert.deepEqual(await none.json(), { error: 'Unauthorized' });

    const bad = await api(server, 'not-a-jwt', `/api/groups/${group.id}/avatar`);
    assert.equal(bad.status, 401);
    assert.deepEqual(await bad.json(), { error: 'Invalid token' });
});

test('media tokens are scoped to group-avatar: a user-avatar token is rejected and a group-avatar token is members-only', async () => {
    const { server, alice, bob, carol } = await boot();
    const group = await createGroupWithMember(server, alice, bob, 'scoped avatar tokens');
    await uploadAvatar(server, alice, group.id);

    // A token minted for the 'avatar' (user) scope with this numeric id must
    // not open the same-numbered group's avatar.
    const userScoped = jwt.signMediaToken({ id: bob.id }, { type: 'avatar', id: group.id });
    const rejected = await api(server, null, `/api/groups/${group.id}/avatar?token=${encodeURIComponent(userScoped)}`);
    assert.equal(rejected.status, 401);
    assert.deepEqual(await rejected.json(), { error: 'Invalid token' });

    // The group-avatar scope works for a member...
    const memberToken = jwt.signMediaToken({ id: bob.id }, { type: 'group-avatar', id: group.id });
    const ok = await api(server, null, `/api/groups/${group.id}/avatar?token=${encodeURIComponent(memberToken)}`);
    assert.equal(ok.status, 200);
    assert.deepEqual([...new Uint8Array(await ok.arrayBuffer())], [...PNG_BYTES]);

    // ...is bound to this group id...
    const wrongGroup = jwt.signMediaToken({ id: bob.id }, { type: 'group-avatar', id: group.id + 1000 });
    const mismatched = await api(server, null, `/api/groups/${group.id}/avatar?token=${encodeURIComponent(wrongGroup)}`);
    assert.equal(mismatched.status, 401);

    // ...and membership is still checked on every request for the token holder.
    const outsiderToken = jwt.signMediaToken({ id: carol.id }, { type: 'group-avatar', id: group.id });
    const forbidden = await api(server, null, `/api/groups/${group.id}/avatar?token=${encodeURIComponent(outsiderToken)}`);
    assert.equal(forbidden.status, 403);
    assert.deepEqual(await forbidden.json(), { error: 'Not a member of this group' });
});

test('removed member: access is refused immediately after removal', async () => {
    const { server, alice, bob } = await boot();
    const group = await createGroupWithMember(server, alice, bob, 'removed loses avatar');
    await uploadAvatar(server, alice, group.id);

    const before = await api(server, bob.token, `/api/groups/${group.id}/avatar`);
    assert.equal(before.status, 200);

    const removed = await api(server, alice.token, `/api/groups/${group.id}/members/${bob.id}`, { method: 'DELETE' });
    assert.ok(removed.ok, `remove member failed: ${removed.status} ${await removed.text()}`);

    const after = await api(server, bob.token, `/api/groups/${group.id}/avatar`);
    assert.equal(after.status, 403);
    assert.deepEqual(await after.json(), { error: 'Not a member of this group' });
});
