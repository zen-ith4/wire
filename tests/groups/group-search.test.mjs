// tests/groups/group-search.test.mjs
//
// Roadmap R3.4 acceptance: bob opens a group thread whose messages
// alice sent, and really searches his in-memory decrypted cache —
// highlight, count, unwrap on close — plus the forwarded-copy rule:
// a message whose ciphertext carries the R3.3 marker is indexed by
// the text the bubble shows, never by the marker.
//
// The bar/matching/paging mechanics are pinned in
// tests/chat-search.test.mjs; this file proves the group-side
// provider registration (group.js) against a real server.

import './_env.mjs';
import { test, before, after } from 'node:test';
import { createScenario, assert } from './_scenario.mjs';

let S;

before(async () => { S = await createScenario(['alice', 'bob']); });
after(async () => { await S?.stop(); });

function groupRows(doc, groupId) {
  return [...doc.querySelectorAll('#group-messages .chat-msg[data-msg-id]')];
}

test('the group search bar highlights matches and unwinds on close', async () => {
  const { alice, bob } = S.users;

  await S.mount(alice);
  const g = await S.createGroup(alice, 'search-e2e');
  await S.open(alice, g.id);

  // bob joins BEFORE the first message — and is already online when he
  // does, so the KDM for him is pushed the moment he is added (the
  // group-e2e-browser flow does the same). A bob who is offline at
  // addMember time instead has to win a queued-KDM-vs-openGroup race,
  // which this test must not depend on.
  await S.mount(bob);
  assert.ok(S.addMember(alice, g.id, bob), 'adding bob to the group failed');
  await new Promise((r) => setTimeout(r, 400));

  assert.equal(await S.send(alice, 'searchable needle alpha'), true);

  await S.open(bob, g.id);

  const doc = bob.actor.window.document;
  const row = await S.waitFor(bob, (d) =>
      groupRows(d).find((el) => el.textContent.includes('searchable needle alpha')));
  assert.ok(row, 'bob never rendered the message');

  // ---------- open via the header button ----------
  const searchBtn = doc.querySelector('[data-action="group-search"]');
  assert.ok(searchBtn, 'no search action in the group header');
  searchBtn.click();

  const bar = await S.waitFor(bob, (d) => d.getElementById('thread-search-bar'));
  assert.ok(bar, 'the search bar did not open');
  assert.equal(bar.hidden, false);

  const input = bar.querySelector('#thread-search-input');
  assert.ok(input, 'the bar has no search input');
  input.value = 'needle';
  input.dispatchEvent(new bob.actor.window.Event('input', { bubbles: true }));

  const hit = await S.waitFor(bob, (d) => d.querySelector('#group-messages mark.search-hit'));
  assert.ok(hit, 'no highlight appeared for "needle"');
  assert.equal(hit.textContent, 'needle');
  assert.equal(hit.closest('.chat-msg')?.dataset.msgId, row.dataset.msgId);

  const count = bar.querySelector('#thread-search-count');
  assert.ok(count?.textContent.includes('of 1'), `unexpected match count: ${count?.textContent}`);

  // Exactly one active highlight, on the match itself.
  assert.equal(doc.querySelectorAll('#group-messages mark.search-hit-active').length, 1);

  // ---------- Escape closes and unwinds ----------
  input.dispatchEvent(
    new bob.actor.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
  );

  const gone = await S.waitFor(bob, (d) => !d.getElementById('thread-search-bar'));
  assert.ok(gone, 'the bar never closed on Escape');

  // Unwinding restored the DOM exactly: no marks, text intact.
  assert.equal(doc.querySelectorAll('#group-messages mark.search-hit').length, 0,
      'highlights survived closing the bar');
  assert.ok(row.textContent.includes('searchable needle alpha'),
      'unhighlighting corrupted the rendered text');

  // A fresh open works (the bar is rebuilt from scratch, empty).
  searchBtn.click();
  const bar2 = await S.waitFor(bob, (d) => d.getElementById('thread-search-bar'));
  assert.ok(bar2, 'the bar did not reopen');
  const input2 = bar2.querySelector('#thread-search-input');
  assert.equal(input2.value, '', 'a reopened bar should start empty');
  input2.value = 'needle';
  input2.dispatchEvent(new bob.actor.window.Event('input', { bubbles: true }));
  await S.waitFor(bob, (d) => d.querySelector('#group-messages mark.search-hit'));
});

test('the DM search provider indexes stripped text too (via a forwarded DM)', async () => {
  const { alice, bob } = S.users;

  // bob gets a DM the only way the actor harness can: alice forwards a
  // group message to him (the R3.3 path), which lands in his inbox as
  // a real v2 envelope with the marker inside the ciphertext.
  await S.mount(alice);
  const g = await S.createGroup(alice, 'dm-search-e2e');
  await S.open(alice, g.id);
  assert.equal(await S.send(alice, 'dm needle delta'), true);

  alice.actor.use();
  const adoc = alice.actor.window.document;
  const srcRow = groupRows(adoc).find((el) => el.textContent.includes('dm needle delta'));
  assert.ok(srcRow, 'the source message never rendered');

  srcRow.querySelector('[data-action="thread-forward"]').click();
  const modal = await S.waitFor(alice, (d) => d.getElementById('forward-picker-modal'));
  assert.ok(modal, 'the picker did not open');

  const bobRow = await S.waitFor(alice, (d) =>
      modal.querySelector(`.forward-picker-row[data-kind="dm"][data-id="${bob.ident.id}"]`));
  assert.ok(bobRow, 'bob is missing from the forward picker');
  bobRow.click();

  const sendBtn = modal.querySelector('#forward-send-btn');
  assert.equal(sendBtn.disabled, false);
  sendBtn.click();
  const pickerGone = await S.waitFor(alice, (d) => !d.getElementById('forward-picker-modal'), 8000);
  assert.ok(pickerGone !== null, 'the picker never closed after sending');

  // ---------- bob opens the DM and searches it ----------
  bob.actor.use();
  const vs = await bob.actor.importModule('core/view-session.js');
  vs.enterView('messages');
  const dm = await bob.actor.importModule('chat/dm.js');
  // Same realm workarounds as tests/groups/group-forward.test.mjs:
  // renderDm reaches app code that constructs DOM Events and calls
  // openDmConversation by bare name.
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
          .find((el) => el.textContent.includes('dm needle delta')));
  assert.ok(bubble, 'bob never rendered the forwarded DM');

  // The header button opens the bar over #dm-messages.
  const doc = bob.actor.window.document;
  const searchBtn = doc.querySelector('[data-action="dm-search"]');
  assert.ok(searchBtn, 'no search action in the DM header');
  searchBtn.click();

  const bar = await S.waitFor(bob, (d) => d.getElementById('thread-search-bar'));
  assert.ok(bar, 'the DM search bar did not open');

  const input = bar.querySelector('#thread-search-input');
  input.value = 'needle delta';
  input.dispatchEvent(new bob.actor.window.Event('input', { bubbles: true }));

  const hit = await S.waitFor(bob, (d) => d.querySelector('#dm-messages mark.search-hit'));
  assert.ok(hit, 'no highlight appeared in the DM');
  assert.equal(hit.closest('.chat-msg')?.dataset.msgId, bubble.dataset.msgId);

  // And the marker word is not content: the label div is outside the
  // searchable bodies, and the stripped text carries no marker.
  input.value = 'forwarded';
  input.dispatchEvent(new bob.actor.window.Event('input', { bubbles: true }));
  const noMatches = await S.waitFor(bob, (d) =>
      d.getElementById('thread-search-count')?.textContent === 'No messages', 3000);
  assert.ok(noMatches !== null, 'the forwarded label or marker got indexed as content');
});

test('a forwarded copy is indexed by the text it shows, not by its marker', async () => {
  const { alice, bob } = S.users;

  await S.mount(alice);
  const g = await S.createGroup(alice, 'search-e2e-forward');
  await S.open(alice, g.id);

  // Same ordering as the test above: bob online before he joins, so
  // his KDM lands immediately and his first open decrypts on load.
  await S.mount(bob);
  assert.ok(S.addMember(alice, g.id, bob), 'adding bob to the group failed');
  await new Promise((r) => setTimeout(r, 400));

  assert.equal(await S.send(alice, 'second needle bravo'), true);

  // Tests in this file share one scenario process, and the DM test above
  // navigates #content-area to the DM view — a page with no
  // #group-active-panel, where openGroup() bails out early. Restore the
  // group page the way the app's router does, then open.
  await bob.group.showGroups();
  await S.open(bob, g.id);

  await S.waitFor(bob, (d) =>
      groupRows(d).some((el) => el.textContent.includes('second needle bravo')));

  // ---------- alice forwards her own message back to the group ----------
  alice.actor.use();
  const adoc = alice.actor.window.document;
  const srcRow = groupRows(adoc).find((el) => el.textContent.includes('second needle bravo'));
  assert.ok(srcRow, 'the source message never rendered for alice');

  const fwdBtn = srcRow.querySelector('[data-action="thread-forward"]');
  assert.ok(fwdBtn, 'the source row has no forward button');
  fwdBtn.click();

  const modal = await S.waitFor(alice, (d) => d.getElementById('forward-picker-modal'));
  assert.ok(modal, 'the picker did not open');

  const groupRow = await S.waitFor(alice, (d) =>
      modal.querySelector(`.forward-picker-row[data-kind="group"][data-id="${g.id}"]`));
  assert.ok(groupRow, 'the group is missing from the picker');
  groupRow.click();

  const sendBtn = modal.querySelector('#forward-send-btn');
  assert.equal(sendBtn.disabled, false);
  sendBtn.click();

  const pickerGone = await S.waitFor(alice, (d) => !d.getElementById('forward-picker-modal'), 8000);
  assert.ok(pickerGone !== null, 'the picker never closed after sending');
  const toast = adoc.querySelector('.toast');
  if (toast) {
    assert.ok(toast.classList.contains('success'), `forward failed: ${toast.textContent}`);
  }

  // The forwarded copy renders in alice's group thread: labelled,
  // marker stripped, exactly like R3.3 promises.
  const fwdRow = await S.waitFor(alice, (d) =>
      groupRows(d).find((el) => el.querySelector('.chat-msg-forwarded')
          && el.textContent.includes('second needle bravo')));
  assert.ok(fwdRow, 'the forwarded copy never rendered');
  assert.ok(!fwdRow.textContent.includes('\u27E6'), 'the marker leaked into alice\'s render');

  // ---------- bob's cache indexes the stripped text ----------
  bob.actor.use();
  await S.waitFor(bob, (d) =>
      groupRows(d).some((el) => el.querySelector('.chat-msg-forwarded')
          && el.textContent.includes('second needle bravo')));

  const gsearchBtn = bob.actor.window.document.querySelector('[data-action="group-search"]');
  assert.ok(gsearchBtn, 'the group header has no search action after bob received the forward');
  gsearchBtn.click();
  const bar = await S.waitFor(bob, (d) => d.getElementById('thread-search-bar'));
  assert.ok(bar, 'the search bar did not open for bob');

  const input = bar.querySelector('#thread-search-input');

  // The TEXT matches — the original and the forwarded copy both hit.
  input.value = 'second needle';
  input.dispatchEvent(new bob.actor.window.Event('input', { bubbles: true }));
  await S.waitFor(bob, (d) => d.querySelectorAll('#group-messages mark.search-hit').length >= 2);

  // The LABEL/marker never enters the cache: searching for the word
  // "forwarded" finds nothing (the label div is not message body, and
  // the marker was stripped before indexing).
  input.value = 'forwarded';
  input.dispatchEvent(new bob.actor.window.Event('input', { bubbles: true }));
  const noMatches = await S.waitFor(bob, (d) =>
      d.getElementById('thread-search-count')?.textContent === 'No messages', 3000);
  assert.ok(noMatches !== null, 'the forwarded label or marker got indexed as content');
});