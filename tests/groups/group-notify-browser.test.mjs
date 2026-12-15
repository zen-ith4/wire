// tests/groups/group-notify-browser.test.mjs
//
// Roadmap R2.1 end to end: a group message arriving on a client with
// NO open thread for that group must produce a system notification
// (web Notification API, stubbed here) -- and only after the envelope
// has been decrypted and its signature verified. Plus the open-group
// path through thread.js's onDecrypted hook, and the sender-echo rule.
// Real server, sockets and jsdom actors (no Chromium), via the shared
// createScenario harness like the other group audit tests.
//
// Why the closed-group case is reachable in one session: when alice
// adds bob, the server distributes a KDM to bob; bob's client drains
// it on the group:kdm-delivered event WITHOUT ever opening the group,
// so his device holds the sender key while groupThreads has no entry
// for the group. That is exactly the state the closed-group
// notification path exists for -- and the state a returning user's
// device is in, because the key store survives across sessions.
//
// Sending goes through the REAL composer (S.send): the server only
// relays envelopes, it never encrypts, so a plaintext POST would be
// dropped as a malformed envelope by every recipient.

import './_env.mjs';
import { test, before, after } from 'node:test';
import { createScenario, assert, sleep } from './_scenario.mjs';

let S;

before(async () => { S = await createScenario(['alice', 'bob']); });
after(async () => { await S?.stop(); });

// A minimal web Notification implementation for one actor's window:
// enough for web-notifications.js's support check, permission gate and
// constructor call. Every constructed notification is captured.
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

test('a message for a group with no open thread notifies bob after decrypt-verify', async () => {
    const { alice, bob } = S.users;
    await S.mount(alice);
    await S.mount(bob);

    // alice creates + adds bob; bobs device gets the KDM via the
    // mailbox WITHOUT opening the group.
    const g = await S.createGroup(alice, 'notify-closed');
    await S.addMember(alice, g.id, bob);

    // Wait for bob's device to hold the group's sender key -- the
    // precondition of a closed-group notification (no thread, no open).
    const bobKeyStore = await bob.actor.importModule('crypto/groups/sender-key-store.js');
    let keys = [];
    for (let i = 0; i < 120 && !keys.length; i++) {
        bob.actor.use();
        keys = await bobKeyStore.getAllSenderKeysForGroup(g.id);
        if (!keys.length) await sleep(50);
    }
    assert.ok(keys.length >= 1,
        'bob never received the group sender key without opening the group');
    assert.equal(bob.group.getActiveGroupId(), null,
        'bob must not have opened the group for this test');

    // Stub the platform, then alice opens her group and sends.
    const shown = [];
    stubNotifications(bob, shown);
    await S.open(alice, g.id);
    assert.equal(await S.send(alice, 'hello from alice'), true);

    const notification = await S.waitFor(bob, () => shown.length >= 1 ? shown[0] : null, 8000);
    assert.ok(notification, 'no notification was shown for a closed-group message');

    assert.equal(notification.title, alice.n, 'the notification titles with the verified sender');
    assert.equal(notification.options.body, 'hello from alice',
        'the preview is the decrypted text, not the envelope');
    assert.equal(notification.options.tag, `wire-group-${g.id}`,
        'the tag is group-scoped so it cannot clobber a DM tag');
    assert.equal(notification.options.data.conversationId, g.id,
        'click data carries the group id');

    // A second, distinct message notifies again (different id => distinct dedupe key).
    assert.equal(await S.send(alice, 'second message'), true);
    const second = await S.waitFor(bob, () => shown.length >= 2 ? shown[1] : null, 8000);
    assert.ok(second, 'the second message did not notify');
    assert.equal(second.options.body, 'second message');
});

test('an open group on an unfocused tab notifies through the thread hook', async () => {
    const { alice, bob } = S.users;
    await S.mount(alice);
    await S.mount(bob);

    const g = await S.createGroup(alice, 'notify-open');
    await S.addMember(alice, g.id, bob);

    // bob opens the group: thread exists, sender key lands.
    await S.open(bob, g.id);
    assert.equal(bob.group.getActiveGroupId(), g.id);

    const shown = [];
    stubNotifications(bob, shown);

    // jsdom reports the document unfocused, so the open-group-on-a-
    // focused-tab silence rule does not apply here.
    assert.equal(await S.send(alice, 'ping'), true);

    const notification = await S.waitFor(bob, () => shown.length >= 1 ? shown[0] : null, 8000);
    assert.ok(notification, 'no notification from the open-thread path');
    assert.equal(notification.title, alice.n);
    assert.equal(notification.options.body, 'ping');
});

test('the sender never notifies about their own echoed messages', async () => {
    const { alice, bob } = S.users;
    await S.mount(alice);
    await S.mount(bob);

    const g = await S.createGroup(alice, 'notify-echo');
    await S.addMember(alice, g.id, bob);

    // bob opens the group (his open-thread path for the next assertion).
    await S.open(bob, g.id);

    const shown = [];
    stubNotifications(alice, shown);

    assert.equal(await S.send(alice, 'my own words'), true);

    // Give the echo time to land; alice must stay silent.
    await sleep(1500);
    assert.equal(shown.length, 0,
        'the sender must never get a notification for their own message');

    // And bob (recipient, group open, unfocused) does get it.
    const bobShown = [];
    stubNotifications(bob, bobShown);
    assert.equal(await S.send(alice, 'second thought'), true);
    const bobNotification = await S.waitFor(bob, () => bobShown.length >= 1 ? bobShown[0] : null, 8000);
    assert.ok(bobNotification, 'bob saw no notification for an open-group message');
    assert.equal(bobNotification.options.body, 'second thought');
});