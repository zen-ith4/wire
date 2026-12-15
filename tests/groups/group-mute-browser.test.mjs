// tests/groups/group-mute-browser.test.mjs
//
// Roadmap R2.2 end to end: muting a group silences its system
// notification (and the row gets its marker), unmuting restores it.
// Real server, sockets and jsdom actors via createScenario, messages
// sent through the REAL composer (the server only relays envelopes).
//
// The notification decision itself is tested in tests/chat-mute.test.mjs
// and tests/group-notifications.test.mjs; this file pins the wiring:
// mute.js's store -> notification-manager's gate -> the actual
// platform call, plus the list-row marker.

import './_env.mjs';
import { test, before, after } from 'node:test';
import { createScenario, assert, sleep } from './_scenario.mjs';

let S;

before(async () => { S = await createScenario(['alice', 'bob']); });
after(async () => { await S?.stop(); });

function stubNotifications(u, captured) {
    u.actor.use();
    class FakeNotification {
        static permission = 'granted';
        static requestPermission() { return Promise.resolve('granted'); }
        constructor(title, options) { captured.push({ title, options }); }
        close() {}
    }
    u.actor.window.Notification = FakeNotification;
}

test('muting a group silences its notifications and marks the row; unmuting restores both', async () => {
    const { alice, bob } = S.users;
    await S.mount(alice);
    await S.mount(bob);

    const g = await S.createGroup(alice, 'mute-e2e');
    await S.addMember(alice, g.id, bob);
    await S.open(alice, g.id);
    await S.open(bob, g.id);
    assert.equal(bob.group.getActiveGroupId(), g.id);

    const shown = [];
    stubNotifications(bob, shown);

    // 1. Unmuted: the message notifies.
    assert.equal(await S.send(alice, 'first'), true);
    const first = await S.waitFor(bob, () => shown.length >= 1 ? shown[0] : null, 8000);
    assert.ok(first, 'unmuted group produced no notification');
    assert.equal(first.options.body, 'first');

    // 2. Bob mutes the group via the real store module.
    bob.actor.use();
    const mute = await bob.actor.importModule('chat/mute.js');
    assert.equal(mute.setMute('group', g.id, mute.FOREVER), true);
    assert.equal(mute.isMuted('group', g.id), true);

    // The list repaints on the event: the row carries the muted class
    // and the muted-bell marker.
    await sleep(150);
    const row = await S.waitFor(bob, () => {
        bob.actor.use();
        const el = bob.actor.window.document.querySelector(`.group-row[data-group-id="${g.id}"]`);
        return el && el.classList.contains('is-muted') ? el : null;
    }, 4000);
    assert.ok(row, 'the group row was not marked muted after the store event');
    assert.ok(row.querySelector('.conv-muted-badge'), 'no muted-bell marker in the row');

    // 3. Muted: a new message must NOT notify.
    assert.equal(await S.send(alice, 'second'), true);
    await sleep(1500);
    assert.equal(shown.length, 1, 'a muted group still notified');

    // 4. Unmute: notifications come back.
    assert.equal(mute.unmute('group', g.id), true);
    assert.equal(mute.isMuted('group', g.id), false);
    await sleep(150);
    const unmarked = await S.waitFor(bob, () => {
        bob.actor.use();
        const el = bob.actor.window.document.querySelector(`.group-row[data-group-id="${g.id}"]`);
        return el && !el.classList.contains('is-muted') ? el : null;
    }, 4000);
    assert.ok(unmarked, 'the group row was not unmarked after unmuting');

    assert.equal(await S.send(alice, 'third'), true);
    const third = await S.waitFor(bob, () => shown.length >= 2 ? shown[1] : null, 8000);
    assert.ok(third, 'unmuting did not restore notifications');
    assert.equal(third.options.body, 'third');
});

test('a mute for a fixed duration expires on read: notifications resume without a timer', async () => {
    const { alice, bob } = S.users;
    await S.mount(alice);
    await S.mount(bob);

    const g = await S.createGroup(alice, 'mute-expiry-e2e');
    await S.addMember(alice, g.id, bob);
    await S.open(alice, g.id);
    await S.open(bob, g.id);

    const shown = [];
    stubNotifications(bob, shown);

    assert.equal(await S.send(alice, 'before'), true);
    await S.waitFor(bob, () => shown.length >= 1 ? shown[0] : null, 8000);

    // Mute for 400 ms, then wait it out.
    bob.actor.use();
    const mute = await bob.actor.importModule('chat/mute.js');
    mute.setMute('group', g.id, 400);
    assert.equal(await S.send(alice, 'during'), true);
    await sleep(700);
    assert.equal(shown.length, 1, 'the muted message notified anyway');

    // No timer fired anything; the next arrival simply passes the
    // read-time expiry check.
    assert.equal(mute.isMuted('group', g.id), false);
    assert.equal(await S.send(alice, 'after'), true);
    const after = await S.waitFor(bob, () => shown.length >= 2 ? shown[1] : null, 8000);
    assert.ok(after, 'expired mute did not restore notifications');
    assert.equal(after.options.body, 'after');
});