// tests/groups/group-mute-sync.test.mjs
//
// Roadmap R2.3 end to end: chat/mute.js's local store mirrors to the
// server (GET/PUT /api/me/conversation-mutes -> the conversation_mutes
// table), and a second device of the same account picks the mirror up
// on login. Real server, real DB, real jsdom actors, real fetch — the
// FE sync code paths run exactly as they would in production. The
// merge rules themselves are pinned in tests/chat-mute.test.mjs and
// tests/conversation-mutes.test.mjs; this file proves the wiring.
//
// Push itself is inert in tests (no GOOGLE_APPLICATION_CREDENTIALS,
// exactly like the DM push path); the server-side decision it makes
// is pinned directly in tests/conversation-mutes.test.mjs.

import './_env.mjs';
import { test, before, after } from 'node:test';
import { createScenario, assert, sleep } from './_scenario.mjs';

let S;

before(async () => { S = await createScenario(['alice', 'bob']); });
after(async () => { await S?.stop(); });

const muteRows = (u, kind, id) =>
    S.server.db
        .prepare(
            'SELECT conversation_kind, conversation_id, expires_at_ms, updated_at_ms FROM conversation_mutes WHERE user_id = ? AND conversation_kind = ? AND conversation_id = ?'
        )
        .all(u.ident.id, kind, id);

async function waitForRow(u, kind, id, predicate, ms = 5000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        const rows = muteRows(u, kind, id);
        if (predicate(rows)) return rows;
        await sleep(40);
    }
    throw new Error(
        `condition never met for user ${u.n} ${kind}:${id}; rows: ${JSON.stringify(muteRows(u, kind, id))}`
    );
}

test('a local mute mirrors to the server and a fresh device picks it up on login (R2.3)', async () => {
    const { alice, bob } = S.users;
    await S.mount(alice);
    await S.mount(bob);

    const g = await S.createGroup(alice, 'mute-sync-e2e');
    await S.addMember(alice, g.id, bob);
    await S.open(alice, g.id);
    await S.open(bob, g.id);

    // 1. Bob mutes through the real store module; the menu path calls
    //    exactly these functions, and the sync fires on every change.
    bob.actor.use();
    const mute = await bob.actor.importModule('chat/mute.js');
    assert.equal(mute.setMute('group', g.id, mute.FOREVER), true);

    const rows = await waitForRow(bob, 'group', g.id, (r) => r.length === 1);
    assert.equal(rows[0].conversation_kind, 'group');
    assert.equal(rows[0].conversation_id, g.id);
    assert.equal(rows[0].expires_at_ms, null, 'a forever-mute did not mirror as null expiry');
    assert.ok(rows[0].updated_at_ms > 0, 'the mirrored entry carries no update timestamp');

    // 2. The endpoint is authenticated: no token, no mirror.
    const unauth = await globalThis.__nodeFetch(`${S.server.origin}/api/me/conversation-mutes`);
    assert.equal(unauth.status, 401, 'the mirror endpoint is reachable without a token');

    // 3. A brand-new device of the SAME account (fresh profile, empty
    //    local store) pulls the mirror exactly like a first login.
    const dev = await S.addDevice(bob, 'sync-dev');
    dev.actor.use();
    const devMute = await dev.actor.importModule('chat/mute.js');
    assert.equal(await devMute.syncMutesFromServer(), true, 'the new device pulled nothing');
    assert.equal(devMute.isMuted('group', g.id), true, 'the mirrored mute did not apply on the new device');

    // 4. The new device acts on its merged store: muting something
    //    else must not wipe the mirrored group mute (pull-then-push).
    assert.equal(devMute.setMute('dm', 424242, devMute.FOREVER), true);
    await waitForRow(bob, 'dm', 424242, (r) => r.length === 1);
    assert.equal(muteRows(bob, 'group', g.id).length, 1, 'the second device’s PUT overwrote the mirrored mute');
});

test('unmuting removes the server row; a device that never pulled keeps its stale local mute (R2.3)', async () => {
    const { alice, bob } = S.users;
    await S.mount(alice);
    await S.mount(bob);

    const g = await S.createGroup(alice, 'mute-unsync-e2e');
    await S.addMember(alice, g.id, bob);
    await S.open(alice, g.id);
    await S.open(bob, g.id);

    bob.actor.use();
    const mute = await bob.actor.importModule('chat/mute.js');
    assert.equal(mute.setMute('group', g.id, mute.FOREVER), true);
    await waitForRow(bob, 'group', g.id, (r) => r.length === 1);

    // A second device pulls the now-live mute, then goes away.
    const dev = await S.addDevice(bob, 'stale-dev');
    dev.actor.use();
    const devMute = await dev.actor.importModule('chat/mute.js');
    assert.equal(await devMute.syncMutesFromServer(), true);
    assert.equal(devMute.isMuted('group', g.id), true);

    // Bob unmutes: the server row is gone from his next PUT on.
    assert.equal(mute.unmute('group', g.id), true);
    await waitForRow(bob, 'group', g.id, (r) => r.length === 0);

    // A brand-new device now pulls nothing (the unmute propagated as a
    // deletion, because every write pulls first).
    const fresh = await S.addDevice(bob, 'fresh-dev');
    fresh.actor.use();
    const freshMute = await fresh.actor.importModule('chat/mute.js');
    await freshMute.syncMutesFromServer();
    assert.equal(freshMute.isMuted('group', g.id), false, 'the unmuted group was still muted on a new device');

    // The documented limitation, pinned: the device that never pulled
    // again still believes the group is muted. Full-replacement sync
    // does not push deletions to devices that stop asking.
    assert.equal(await devMute.syncMutesFromServer(), false, 'the stale pull reported a change');
    assert.equal(devMute.isMuted('group', g.id), true, 'the stale device lost its local mute on pull');
});