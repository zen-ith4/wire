// tests/groups/group-drafts.test.mjs
//
// Roadmap R3.1 end to end: real server, real group UI on jsdom
// actors, real composer + real chat/drafts.js store — nothing
// mocked. The store rules themselves (scoping, debounce, flush,
// capture, restore guards) are pinned in tests/chat-drafts.test.mjs;
// this file proves the WIRING the roadmap's acceptance criteria name:
// type in A, switch to B and back restores it, a send clears the
// draft, and a reply target survives the switch. DMs use the same
// drafts.js functions (unit-covered) through dm.js's mirror of this
// wiring; the scenario harness only opens groups.

import './_env.mjs';
import { test, before, after } from 'node:test';
import { createScenario, assert, sleep } from './_scenario.mjs';

let S;

before(async () => { S = await createScenario(['alice', 'bob']); });
after(async () => { await S?.stop(); });

// drafts.js debounces its input saves at 400 ms; wait past the quiet
// period so the store holds the draft through the REAL debounce path,
// not just through a switch-time flush.
const DEBOUNCE_MS = 500;

async function typeIn(u, text) {
    u.actor.use();
    const input = u.actor.window.document.getElementById('group-input');
    assert.ok(input, `${u.n}: composer input not rendered`);
    input.value = text;
    input.dispatchEvent(new u.actor.window.Event('input', { bubbles: true }));
    await sleep(DEBOUNCE_MS);
}

function inputText(u) {
    u.actor.use();
    const input = u.actor.window.document.getElementById('group-input');
    return input ? input.value : null;
}

function replyBarText(u) {
    u.actor.use();
    const bar = u.actor.window.document.getElementById('group-reply-preview');
    return bar ? bar.textContent : null;
}

/** Polls the rendered thread until a message carrying `text` appears; returns its id. */
async function waitForMsgId(u, text, ms = 4000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        u.actor.use();
        const rows = [...u.actor.window.document.querySelectorAll(
            '#group-messages .chat-msg[data-msg-id]'
        )];
        const hit = rows.find((el) => el.textContent.includes(text));
        if (hit) return Number(hit.dataset.msgId);
        await sleep(40);
    }
    throw new Error(`${u.n}: message "${text}" never rendered`);
}

test('switching away parks a draft and switching back restores it (R3.1 acceptance)', async () => {
    const { alice } = S.users;
    await S.mount(alice);

    const g1 = await S.createGroup(alice, 'drafts-a');
    const g2 = await S.createGroup(alice, 'drafts-b');

    await S.open(alice, g1.id);
    await typeIn(alice, 'draft in group A');

    // Switching away must flush the input BEFORE the DOM is replaced:
    // group B opens with an empty box, and A's text is in the store.
    await S.open(alice, g2.id);
    assert.equal(inputText(alice), '', 'the other group opened with the previous draft in it');

    await S.open(alice, g1.id);
    assert.equal(inputText(alice), 'draft in group A', 'switching back did not restore the draft');
});

test('a successful send clears the draft (and the reopened box is empty)', async () => {
    const { alice } = S.users;
    await S.mount(alice);

    const g = await S.createGroup(alice, 'drafts-send');
    const g2 = await S.createGroup(alice, 'drafts-send-b');

    await S.open(alice, g.id);
    await typeIn(alice, 'this one gets sent');

    assert.equal(await S.send(alice, 'sent message'), true, 'the send never landed');

    const draftsMod = await alice.actor.importModule('chat/drafts.js');
    await sleep(100);
    assert.equal(
        draftsMod.getDraft(draftsMod.draftKey('group', g.id)),
        null,
        'a successful send left its snapshot in the draft store'
    );

    // And reopening through a switch shows the cleared box, not the
    // words the send consumed.
    await S.open(alice, g2.id);
    await S.open(alice, g.id);
    assert.equal(inputText(alice), '', 'the reopened conversation kept the sent draft');
});

test('a reply target survives the switch while its message is still loaded', async () => {
    const { alice, bob } = S.users;
    await S.mount(alice);
    await S.mount(bob);

    const g = await S.createGroup(alice, 'drafts-reply');
    const g2 = await S.createGroup(alice, 'drafts-reply-b');
    await S.addMember(alice, g.id, bob);
    await S.open(alice, g.id);
    await S.open(bob, g.id);

    // Bob posts something for Alice to reply to; her thread renders it.
    assert.equal(await S.send(bob, 'quote this'), true, "bob's message never landed");
    const msgId = await waitForMsgId(alice, 'quote this');

    // Alice replies to it through the real delegated action, then types.
    alice.actor.use();
    alice.actor.window.threadReply('group', msgId);
    await typeIn(alice, 'my reply draft');

    // Switch away and back: text AND reply target come back.
    await S.open(alice, g2.id);
    await S.open(alice, g.id);

    assert.equal(inputText(alice), 'my reply draft', 'the draft text did not restore');
    assert.ok(
        replyBarText(alice) && replyBarText(alice).includes('quote this'),
        `the reply preview did not restore: ${JSON.stringify(replyBarText(alice))}`
    );
});