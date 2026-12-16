// tests/groups/group-block.test.mjs
//
// Roadmap R4.1: Block user. Same real harness as the group audit suite
// — real Express + Socket.IO + SQLite server, real auth + identity,
// each actor running its OWN unmodified copy of public/js in jsdom —
// driven end to end:
//
//   - a DM send into a block is refused with the exact 404 response
//     an unknown account gets (the block is never revealed);
//   - the directory/picker excludes both directions of a block;
//   - a block made through the profile card lands on the server and
//     the button follows its state;
//   - a block made on this device hides the other person's GROUP
//     messages on this device only — the server still stores and
//     delivers them — and unblocking restores them.

import './_env.mjs';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createScenario, sleep } from './_scenario.mjs';

let S;
let alice, bob, carol, dave, erin;

before(async () => {
    S = await createScenario(['alice', 'bob', 'carol', 'dave', 'erin']);
    alice = S.users.alice;
    bob = S.users.bob;
    carol = S.users.carol;
    dave = S.users.dave;
    erin = S.users.erin;
});

after(async () => {
    await S.stop();
});

// The block surface is account state: a test that blocks must end
// with the pair unblocked so a failing (or skipped) test never leaks
// its block into the next test in this file.
async function blockPair(blocker, blocked) {
    return S.api(blocker, '/api/blocks', {
        method: 'POST',
        body: JSON.stringify({ user_id: blocked.ident.id }),
    });
}

async function unblockPair(blocker, blocked) {
    return S.api(blocker, `/api/blocks/${blocked.ident.id}`, { method: 'DELETE' });
}

// The client's block list is pulled once per session (app start) plus
// after every block/unblock made on this device. Tests drive the
// blocks module directly instead of booting app.js.
async function reloadClientBlocks(u) {
    const mod = await u.actor.importModule('core/blocks.js');
    await mod.loadBlocks();
}

function groupRows(u) {
    u.actor.use();
    return u.actor.window.document.querySelectorAll(
        '#group-messages .chat-msg[data-msg-id]'
    );
}

function groupText(u) {
    u.actor.use();
    return u.actor.window.document.getElementById('group-messages')?.textContent || '';
}

// ---------------------------------------------------------------------
// Server-side refusal
// ---------------------------------------------------------------------

test('a DM send into a block is refused with the exact 404 an unknown account gets — and stores nothing', async () => {
    await blockPair(alice, bob);

    const post = (recipientId) =>
        S.api(alice, '/api/dm/messages', {
            method: 'POST',
            body: JSON.stringify({ recipient_id: recipientId, content: 'hey' }),
        });

    const refused = async (recipientId) => {
        try {
            await post(recipientId);
            throw new Error('send unexpectedly succeeded');
        } catch (e) {
            return e;
        }
    };

    // Both refusals must be indistinguishable: same status, same body
    // (apiCall's error string embeds both, and the path is identical
    // in both calls, so the whole message must match).
    const blockedError = await refused(bob.ident.id);
    const missingError = await refused(987654);

    assert.equal(blockedError.message, missingError.message);
    assert.match(blockedError.message, /404/);
    assert.match(blockedError.message, /User not found/);

    assert.equal(
        S.server.db
            .prepare(
                'SELECT COUNT(*) AS c FROM direct_messages WHERE sender_id = ? AND recipient_id = ?'
            )
            .get(alice.ident.id, bob.ident.id).c,
        0,
        'a refused send must not write a DM row'
    );

    await unblockPair(alice, bob);
});

test('the directory/picker hides both directions of a block — and unblocking brings the pair back', async () => {
    await blockPair(bob, carol);

    const usersOf = async (u) => (await S.api(u, '/api/share/users')).map((x) => x.id);

    const bobList = await usersOf(bob);
    assert.ok(
        !bobList.includes(carol.ident.id),
        'the person bob blocked is still visible in bob’s picker'
    );

    const carolList = await usersOf(carol);
    assert.ok(
        !carolList.includes(bob.ident.id),
        'a person who blocked carol is still visible in carol’s picker — the block would be revealed'
    );

    await unblockPair(bob, carol);

    const after = await usersOf(bob);
    assert.ok(
        after.includes(carol.ident.id),
        'unblocking did not restore carol to bob’s picker'
    );
});

test('GET /api/blocks returns only the caller’s own blocked list', async () => {
    await blockPair(dave, erin);

    const daveList = await S.api(dave, '/api/blocks');
    assert.deepEqual(daveList, [{ id: erin.ident.id, username: erin.n }]);

    const erinList = await S.api(erin, '/api/blocks');
    assert.deepEqual(erinList, [], 'erin did not block anyone');

    await unblockPair(dave, erin);
});

// ---------------------------------------------------------------------
// The real flow: group messages, client-side hiding
// ---------------------------------------------------------------------

test('a block made on this device hides the other’s group messages here — the server still delivers them, and unblocking restores them', async () => {
    const g = await S.createGroup(alice, 'blockgrp');
    const gid = g.id;

    await S.addMember(alice, gid, bob);
    await S.mount(alice);
    await S.mount(bob);
    await S.open(alice, gid);
    await S.open(bob, gid);

    // Control: an unblocked sender's message reaches both devices.
    assert.equal(await S.send(bob, 'visible-before-block'), true);
    assert.ok(
        await S.waitFor(alice, (doc) =>
            doc.getElementById('group-messages')?.textContent.includes('visible-before-block')
        ),
        'the control message never reached alice before the block'
    );

    await blockPair(alice, bob);
    await reloadClientBlocks(alice);

    const envelopesBefore = S.envelopes(gid).length;

    // Control again on bob's side: his own send still succeeds — a
    // block on alice's side must never stop bob from sending.
    assert.equal(await S.send(bob, 'hidden-while-blocked'), true);

    // Wait for the server to STORE the message (proves the group path
    // took it), then give alice's client delivery slack. The message
    // must be in alice's cache but never in her DOM.
    let stored = false;
    const end = Date.now() + 4000;
    while (Date.now() < end) {
        stored = S.envelopes(gid).length > envelopesBefore;
        if (stored) break;
        await sleep(50);
    }
    assert.ok(stored, 'the server never stored the message');

    await sleep(600);
    assert.ok(
        !groupText(alice).includes('hidden-while-blocked'),
        'a blocked sender’s group message was rendered on the blocker’s device'
    );

    // Unblock: the client list refreshes, the thread repaints from
    // cache, and the hidden message comes back without a refetch.
    await unblockPair(alice, bob);
    await reloadClientBlocks(alice);

    assert.ok(
        await S.waitFor(alice, (doc) =>
            doc.getElementById('group-messages')?.textContent.includes('hidden-while-blocked')
        ),
        'unblocking did not restore the blocked message'
    );
});

// ---------------------------------------------------------------------
// The block/unblock actions as the UI drives them
// ---------------------------------------------------------------------

test('blocking from the profile card lands on the server, confirms first, and the button follows its state', async () => {
    alice.actor.use();
    const doc = alice.actor.window.document;

    // The bare actor DOM has no modals; the card only needs its own
    // container (showConfirm falls back to window.confirm without
    // #confirm-modal, and this test makes that fallback answer YES).
    if (!doc.getElementById('profile-card-modal')) {
        const modal = doc.createElement('div');
        modal.id = 'profile-card-modal';
        const body = doc.createElement('div');
        body.id = 'profile-card-body';
        modal.appendChild(body);
        doc.body.appendChild(modal);
    }

    const card = await alice.actor.importModule('ui/profile-card.js');
    let confirms = 0;
    alice.actor.window.confirm = (message) => {
        confirms++;
        assert.match(message, /Block/, 'the confirmation did not say what it would do');
        return true;
    };

    await card.openProfileCard(bob.ident.id);

    const btn = await S.waitFor(alice, (d) =>
        d.querySelector('#profile-card-body [data-action="profile-card-block"]')
    );
    assert.ok(btn, 'the profile card rendered no block button for another user');
    assert.match(btn.textContent.trim(), /^Block$/);

    await alice.actor.window.profileCardToggleBlock(btn);

    assert.equal(confirms, 1, 'blocking never asked for confirmation');

    const list = await S.api(alice, '/api/blocks');
    assert.deepEqual(list, [{ id: bob.ident.id, username: bob.n }]);

    assert.match(btn.textContent.trim(), /Unblock/, 'the button did not follow to Unblock');

    await unblockPair(alice, bob);
});

test('the Security settings blocked-users section renders the server’s list — and its empty state', async () => {
    await blockPair(alice, bob);
    await reloadClientBlocks(alice);

    const settingsRender = await alice.actor.importModule('settings/settings-render.js');

    // The same fetch settings.js does when the screen opens.
    const blocks = await S.api(alice, '/api/blocks');

    const html = settingsRender.renderSettingsHtml({
        me: { id: alice.ident.id, username: alice.n },
        security: {},
        privacy: {},
        blocks,
        hardwareAccelerationEnabled: true,
        activeCategoryId: 'security',
    });

    assert.ok(html.includes('Blocked users'), 'no Blocked users section in Security');
    assert.ok(
        html.includes(`data-action="settings-unblock-user"`) &&
        html.includes(`data-user-id="${bob.ident.id}"`),
        'the blocked user rendered no Unblock control'
    );
    assert.ok(
        html.includes('hidden on this device only'),
        'the section did not explain that group messages stay visible to the blocked person'
    );

    const emptyHtml = settingsRender.renderSettingsHtml({
        me: { id: alice.ident.id, username: alice.n },
        security: {},
        privacy: {},
        blocks: [],
        hardwareAccelerationEnabled: true,
        activeCategoryId: 'security',
    });

    assert.ok(emptyHtml.includes('No blocked users.'));

    await unblockPair(alice, bob);
});