// tests/groups/group-jump-button.test.mjs
//
// Roadmap R3.2: the group thread gets the "Jump to latest" button the
// DM has had (R0.4's visibility rule), inside a .chat-messages-wrap so
// it floats over the scrollable list exactly like #dm-jump-latest.
// The observer/scroll mechanics behind it are pinned in
// tests/chat-thread.test.mjs; this file proves the group renders the
// control with the right identity and accessibility, and starts hidden
// (an opened thread is at the bottom).

import './_env.mjs';
import { test, before, after } from 'node:test';
import { createScenario, assert } from './_scenario.mjs';

let S;

before(async () => { S = await createScenario(['alice']); });
after(async () => { await S?.stop(); });

test('the group thread renders a jump-to-latest button (hidden until scrolled away)', async () => {
    const { alice } = S.users;
    await S.mount(alice);

    const g = await S.createGroup(alice, 'jump-button-e2e');
    await S.open(alice, g.id);

    alice.actor.use();
    const doc = alice.actor.window.document;

    const btn = doc.getElementById('group-jump-latest');
    assert.ok(btn, 'the group thread has no jump-to-latest button');

    // Same identity and accessibility as the DM's button.
    assert.equal(btn.classList.contains('jump-to-latest-btn'), true);
    assert.equal(btn.getAttribute('title'), 'Jump to latest');
    assert.equal(btn.getAttribute('aria-label'), 'Jump to latest messages');
    assert.equal(btn.getAttribute('data-action'), 'group-jump-to-latest');
    assert.ok(btn.querySelector('.unread-dot'), 'the unread indicator span is missing');

    // It floats over the scrollable list, not inside it.
    assert.equal(
        btn.parentElement.classList.contains('chat-messages-wrap'),
        true,
        'the button is not inside a .chat-messages-wrap'
    );

    // An opened thread is at the bottom: the button starts hidden.
    assert.equal(btn.classList.contains('visible'), false, 'the button is visible on an opened thread');
});