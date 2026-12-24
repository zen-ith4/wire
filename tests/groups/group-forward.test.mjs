// tests/groups/group-forward.test.mjs
//
// Roadmap R3.3 acceptance: a message forwarded from one client lands
// readable in ANOTHER client. Real Express + SQLite server, real
// crypto on both sides — alice forwards a group text message to bob
// through the real picker, and bob's own dm.js decrypts and renders it
// with the "Forwarded" label and the marker stripped.
//
// The picker/send mechanics are pinned in tests/chat-forward.test.mjs;
// this file proves the end-to-end path (real /api/share/users, real
// key trust on the send side, real DM delivery + decryption on the
// receive side).

import './_env.mjs';
import { test, before, after } from 'node:test';
import { createScenario, assert } from './_scenario.mjs';

let S;

before(async () => { S = await createScenario(['alice', 'bob']); });
after(async () => { await S?.stop(); });

test('a group text forwarded to a DM arrives decrypted, labelled, marker-stripped', async () => {
    const { alice, bob } = S.users;

    await S.mount(alice);
    const g = await S.createGroup(alice, 'forward-e2e');
    await S.open(alice, g.id);
    assert.equal(await S.send(alice, 'forward-me-text'), true, 'the source message never sent');

    // The rendered text row carries the forward action.
    const row = await S.waitFor(alice, (d) =>
        [...d.querySelectorAll('#group-messages .chat-msg[data-msg-id]')]
            .find((el) => el.textContent.includes('forward-me-text')));
    assert.ok(row, 'the source message never rendered');

    const fwdBtn = row.querySelector('[data-action="thread-forward"]');
    assert.ok(fwdBtn, 'no forward action on the text row');
    assert.equal(fwdBtn.getAttribute('aria-label'), 'Forward message');

    fwdBtn.click();

    // The picker opens over the real data.
    const modal = await S.waitFor(alice, (d) => d.getElementById('forward-picker-modal'));
    assert.ok(modal, 'the picker did not open');

    // Bob is a real person here (the picker lists /api/share/users).
    const bobRow = await S.waitFor(alice, (d) =>
        modal.querySelector(`.forward-picker-row[data-kind="dm"][data-id="${bob.ident.id}"]`));
    assert.ok(bobRow, 'bob is missing from the forward picker');
    bobRow.click();

    const sendBtn = modal.querySelector('#forward-send-btn');
    assert.equal(sendBtn.disabled, false, 'send button stayed disabled after selecting bob');
    sendBtn.click();

    // sendForwards() closes the picker only after EVERY target settles,
    // so the picker disappearing IS the completion signal — wait for it
    // before asking bob for his history (his own fetch must not race
    // alice's POST).
    const pickerGone = await S.waitFor(alice, (d) => !d.getElementById('forward-picker-modal'), 8000);
    assert.ok(pickerGone !== null, 'the picker never closed after clicking send');

    const toast = alice.actor.window.document.querySelector('.toast');
    if (toast) {
        assert.ok(
            toast.classList.contains('success'),
            `forward failed: ${toast.textContent}`
        );
    }

    // ---------- Bob's side: the real client decrypts ----------

    bob.actor.use();
    const vs = await bob.actor.importModule('core/view-session.js');
    // The router would mount this in a real navigation; the test
    // mounts the same view so dm.js's render claims are current.
    vs.enterView('messages');
    const dm = await bob.actor.importModule('chat/dm.js');
    // renderDm reaches app code that constructs DOM Events; the
    // actor deliberately leaves Node's native Event in place (the
    // socket needs it), so swap in the jsdom class for this call the
    // same way group-audit.test.mjs does. Same story for
    // openDmConversation: the app attaches it to window (a browser
    // global), which renderDm references by bare name — in the
    // actor's module realm it must be on globalThis too.
    const NativeEvent = globalThis.Event;
    const NativeOpenDm = globalThis.openDmConversation;
    globalThis.Event = bob.actor.window.Event;
    globalThis.openDmConversation = bob.actor.window.openDmConversation;
    try {
        await dm.renderDm(alice.ident.id);
    } finally {
        globalThis.Event = NativeEvent;
        globalThis.openDmConversation = NativeOpenDm;
    }

    const bubble = await S.waitFor(bob, (d) =>
        [...d.querySelectorAll('#dm-messages .chat-msg[data-msg-id]')]
            .find((el) => el.textContent.includes('forward-me-text')));
    assert.ok(bubble, 'bob never rendered the forwarded message');

    // The label is there and the marker never reaches the bubble.
    const label = bubble.querySelector('.chat-msg-forwarded');
    assert.ok(label, 'the forwarded label is missing');
    assert.equal(label.textContent, 'Forwarded');

    const raw = bubble.textContent;
    assert.ok(!raw.includes('\u27E6'), `the marker leaked into the render: ${raw}`);
    assert.ok(!raw.includes('forwarded'), 'a stray marker fragment leaked into the render');

    // ---------- server side: a real v3 envelope, alice's send path ----------

    const convs = await S.api(bob, '/api/dm/conversations');
    const conv = convs.find((c) => c.peer_id === alice.ident.id);
    assert.ok(conv, 'bob has no conversation with alice after the forward');

    const msgs = await S.api(
        bob,
        `/api/dm/messages/${alice.ident.id}/recent?limit=5`
    );
    const stored = msgs.find((m) => m.sender_id === alice.ident.id);
    assert.ok(stored, 'the server never stored the forwarded message');

    // Re-encrypted for bob, not the group's envelope: a DM v3 row (the
    // sender speaks v3 only; the server refuses older versions).
    const env = JSON.parse(stored.content);
    assert.equal(env.encryption.version, 3, 'the forward did not use the v3 DM envelope');
    assert.equal(env.senderId, alice.ident.id);
});