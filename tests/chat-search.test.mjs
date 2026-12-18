// tests/chat-search.test.mjs
//
// Roadmap R3.4: chat/search.js — the in-conversation search bar, its
// match list, the text-node highlighting and the "Search older"
// paging. The module's whole import graph is core/utils.js (escapeHtml)
// and icons.js, so it is imported for real over a jsdom DOM with only
// those two mocked; the provider objects are hand-built fakes shaped
// exactly like the ones dm.js/group.js register.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { JSDOM } from 'jsdom';

// R5.3 wave 4c: search.js resolves its UI wording through t();
// seed the English catalog so rendered-string assertions match.
import { seedEnglish } from './_i18n-seed.mjs';
seedEnglish();

const js = (rel) => new URL(`../public/js/${rel}`, import.meta.url).href;

const dom = new JSDOM('<!doctype html><html><body></body></html>');
globalThis.window = dom.window;
globalThis.document = dom.window.document;
// search.js walks text nodes with document.createTreeWalker, which is
// configured with the NodeFilter global. Browsers have it natively;
// the Node test realm does not, so the harness exposes jsdom's copy
// (same pattern as window/document above).
globalThis.NodeFilter = dom.window.NodeFilter;

mock.module(js('core/utils.js'), {
  namedExports: {
    escapeHtml: (s) =>
      String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;'),
  },
});
mock.module(js('icons.js'), {
  namedExports: {
    ICONS: new Proxy({}, { get: (_t, key) => `<svg data-icon="${String(key)}"></svg>` }),
  },
});

const { registerThreadSearch, unregisterThreadSearch, openThreadSearch } =
  await import(js('chat/search.js'));

// ---------- Fake thread ----------

function buildThread(messages = []) {
  document.body.innerHTML = '';
  const panel = document.createElement('div');
  panel.className = 'dm-thread';
  panel.innerHTML = `
    <div class="chat-top-bar"></div>
    <div class="chat-messages" id="messages"></div>
  `;
  document.body.appendChild(panel);

  const container = panel.querySelector('#messages');
  for (const m of messages) addRow(container, m.id, m.text);
  return { panel, container };
}

function addRow(container, id, text) {
  const row = document.createElement('div');
  row.className = 'chat-msg';
  row.dataset.msgId = String(id);
  row.innerHTML = `<div class="chat-msg-content"><div class="chat-bubble">${text}</div></div>`;
  container.appendChild(row);
  return row;
}

/**
 * A provider shaped exactly like the ones dm.js/group.js register.
 * `rows` is the searchable message list (same array objects the
 * "server" hands out); loadMore appends `pageRows.length` fresh rows.
 */
function makeProvider(panel, rows, { pageRows = [], hasMore = true, progress = true } = {}) {
  let calls = 0;
  return {
    scope: 'dm:9',
    title: 'Test Peer',
    barMountEl: panel,
    containerEl: panel.querySelector('#messages'),
    keyScopeEl: panel,
    getMessages: () => rows,
    hasMore: () => hasMore,
    loadMore: async () => {
      calls += 1;
      if (progress) {
        pageRows.forEach((text, i) => rows.push({ id: rows.length + 1 + i, text }));
      }
    },
    _loadCalls: () => calls,
  };
}

function openSearch(query) {
  openThreadSearch();
  const input = document.getElementById('thread-search-input');
  assert.ok(input, 'the search bar did not open');
  if (query !== undefined) {
    input.value = query;
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  }
  return input;
}

function type(input, query) {
  input.value = query;
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
}

function key(el, keyName, extra = {}) {
  el.dispatchEvent(new window.KeyboardEvent('keydown', { key: keyName, bubbles: true, ...extra }));
}

function closeSearch() {
  const input = document.getElementById('thread-search-input');
  assert.ok(input, 'no open search bar to close');
  key(input, 'Escape');
}

function marks(container, msgId) {
  const sel = msgId === undefined
    ? 'mark.search-hit'
    : `mark.search-hit[data-msg-id="${msgId}"]`;
  return [...container.querySelectorAll(sel)];
}

function countText() {
  return document.getElementById('thread-search-count')?.textContent ?? '';
}

beforeEach(() => {
  unregisterThreadSearch();
  document.body.innerHTML = '';
});

// ---------- Registration / Ctrl+F ----------

test('Ctrl/Cmd+F on the thread opens the search bar and focuses it', () => {
  const { panel } = buildThread();
  registerThreadSearch(makeProvider(panel, [{ id: 1, text: 'hello' }]));

  panel.dispatchEvent(
    new window.KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true })
  );

  assert.ok(document.getElementById('thread-search-bar'), 'the bar never opened');
  assert.equal(document.activeElement?.id, 'thread-search-input', 'the input was not focused');

  unregisterThreadSearch();
  assert.equal(document.getElementById('thread-search-bar'), null, 'unregister left the bar in the DOM');

  // After unregister, Ctrl+F is dead (no listener, no provider).
  panel.dispatchEvent(
    new window.KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true })
  );
  assert.equal(document.getElementById('thread-search-bar'), null, 'Ctrl+F fired after unregister');
});

test('a stale provider (thread rebuilt while the bar was away) is forgotten', () => {
  const { panel } = buildThread();
  registerThreadSearch(makeProvider(panel, [{ id: 1, text: 'hello' }]));

  panel.remove(); // the view switched; the mount point is detached
  openThreadSearch();
  assert.equal(document.getElementById('thread-search-bar'), null, 'a detached provider still opened the bar');

  // And it is fully gone: another open does nothing either.
  openThreadSearch();
  assert.equal(document.getElementById('thread-search-bar'), null, 'a stale provider resurrected');
});

// ---------- Matching & highlighting ----------

test('searching counts and highlights every occurrence, case-insensitively', () => {
  const { panel, container } = buildThread([
    { id: 1, text: 'hello world' },
    { id: 2, text: 'HELLO again HELLO' },
    { id: 3, text: 'nothing here' },
  ]);
  registerThreadSearch(makeProvider(panel, [
    { id: 1, text: 'hello world' },
    { id: 2, text: 'HELLO again HELLO' },
    { id: 3, text: 'nothing here' },
  ]));

  openSearch('hello');

  assert.equal(marks(container, 1).length, 1, 'row 1 should carry one highlight');
  assert.equal(marks(container, 1)[0].textContent, 'hello');

  assert.equal(marks(container, 2).length, 2, 'row 2 should carry both highlights');
  // The original casing survives (marks wrap, they never rewrite).
  assert.equal(marks(container, 2)[0].textContent, 'HELLO');
  assert.equal(marks(container, 2)[1].textContent, 'HELLO');

  assert.equal(marks(container, 3).length, 0, 'row 3 must not be touched');
  // The bar opens on the newest match, so the count names the LAST
  // position first ("3 of 3"), not the first.
  assert.equal(countText(), '3 of 3', 'the count should open on the newest match');

  // The active mark is the last (newest) one.
  const active = container.querySelectorAll('mark.search-hit-active');
  assert.equal(active.length, 1, 'exactly one active highlight');
  assert.equal(active[0].dataset.msgId, '2');
  assert.equal(active[0].dataset.occ, '1');
});

test('a query with no match says so and disables navigation', () => {
  const { panel, container } = buildThread([{ id: 1, text: 'hello' }]);
  registerThreadSearch(makeProvider(panel, [{ id: 1, text: 'hello' }]));

  openSearch('zzz');

  assert.equal(marks(container).length, 0);
  assert.equal(countText(), 'No messages');
  assert.equal(document.getElementById('thread-search-prev').disabled, true);
  assert.equal(document.getElementById('thread-search-next').disabled, true);

  // Typing a real query again recovers the highlights.
  type(document.getElementById('thread-search-input'), 'hello');
  assert.equal(marks(container, 1).length, 1);
  assert.equal(countText(), '1 of 1');
});

test('empty query unwinds every highlight and restores the text', () => {
  const { panel, container } = buildThread([{ id: 1, text: 'hello world' }]);
  const original = container.textContent;
  registerThreadSearch(makeProvider(panel, [{ id: 1, text: 'hello world' }]));

  openSearch('hello');
  assert.equal(marks(container).length, 1);

  type(document.getElementById('thread-search-input'), '');
  assert.equal(marks(container).length, 0, 'marks survived clearing the query');
  assert.equal(container.textContent, original, 'unhighlighting changed the rendered text');
  assert.equal(countText(), '');
});

test('re-running the same query never double-wraps', () => {
  const { panel, container } = buildThread([{ id: 1, text: 'hello' }]);
  registerThreadSearch(makeProvider(panel, [{ id: 1, text: 'hello' }]));

  const input = openSearch('hello');
  type(input, 'hello');
  type(input, 'hello');

  assert.equal(marks(container, 1).length, 1, 'the mark count drifted across reruns');
  assert.equal(container.textContent.includes('hello'), true);
});

// ---------- Navigation ----------

test('Enter/Arrow keys walk matches and clamp at the ends', () => {
  const { panel, container } = buildThread([
    { id: 1, text: 'cat' },
    { id: 2, text: 'cat cat' },
  ]);
  registerThreadSearch(makeProvider(panel, [
    { id: 1, text: 'cat' },
    { id: 2, text: 'cat cat' },
  ]));

  const input = openSearch('cat');
  // Three matches: (1,0), (2,0), (2,1). The bar starts on the newest.
  assert.equal(countText(), '3 of 3');

  const activeId = () => container.querySelector('mark.search-hit-active')?.closest('.chat-msg')?.dataset.msgId;

  key(input, 'ArrowUp'); // -> (2,0)
  assert.equal(countText(), '2 of 3');
  assert.equal(activeId(), '2');

  key(input, 'ArrowUp'); // -> (1,0)
  assert.equal(countText(), '1 of 3');
  assert.equal(activeId(), '1');

  key(input, 'ArrowUp'); // clamped at the oldest
  assert.equal(countText(), '1 of 3');

  key(input, 'Enter'); // -> (2,0)
  assert.equal(countText(), '2 of 3');

  key(input, 'Enter', { shiftKey: true }); // Shift+Enter walks back
  assert.equal(countText(), '1 of 3');

  key(input, 'Enter', { shiftKey: true }); // clamped at the oldest
  assert.equal(countText(), '1 of 3');
});

test('the nav buttons mirror the keyboard and disable at the ends', () => {
  const { panel } = buildThread([{ id: 1, text: 'cat cat cat' }]);
  registerThreadSearch(makeProvider(panel, [{ id: 1, text: 'cat cat cat' }]));

  openSearch('cat');
  const prev = document.getElementById('thread-search-prev');
  const next = document.getElementById('thread-search-next');

  assert.equal(prev.disabled, false, 'a middle match should allow going back');
  assert.equal(next.disabled, true, 'the newest match is the end of the list');

  prev.click();
  assert.equal(countText(), '2 of 3');
  assert.equal(next.disabled, false);

  prev.click();
  assert.equal(countText(), '1 of 3');
  assert.equal(prev.disabled, true, 'the oldest match is the start of the list');
});

// ---------- Search older messages ----------

test('Search older pages until the cap, then stops', async () => {
  const rows = [{ id: 1, text: 'seed one' }, { id: 2, text: 'seed two' }];
  const pageRows = Array.from({ length: 100 }, (_, i) => `page message ${i}`);
  const { panel } = buildThread([{ id: 1, text: 'seed one' }, { id: 2, text: 'seed two' }]);
  const provider = makeProvider(panel, rows, { pageRows, hasMore: true });
  registerThreadSearch(provider);

  openSearch();
  document.getElementById('thread-search-older').click();
  // loadMore is async; let the loop drain.
  await new Promise((r) => setTimeout(r, 50));

  // 2 seeds + 5 pages of 100 = 502; the 6th page would pass the cap,
  // so the loop must have stopped at 502 (cap: 500 searchable rows).
  assert.equal(provider._loadCalls(), 5, 'the older-message loop did not stop at the cap');
  assert.equal(rows.length, 502);
  assert.equal(countText(), '', 'no query means no count');
});

test('Search older stops when the server has nothing more', async () => {
  const rows = [{ id: 1, text: 'seed' }];
  const { panel } = buildThread([{ id: 1, text: 'seed' }]);
  const provider = makeProvider(panel, rows, { hasMore: false });
  registerThreadSearch(provider);

  openSearch();
  document.getElementById('thread-search-older').click();
  await new Promise((r) => setTimeout(r, 50));

  assert.equal(provider._loadCalls(), 0, 'a thread with no older history must not fetch');
  assert.equal(document.getElementById('thread-search-older').disabled, true, 'the button should be disabled when history is exhausted');
});

test('Search older stops after one no-progress page', async () => {
  const rows = [{ id: 1, text: 'seed' }];
  const { panel } = buildThread([{ id: 1, text: 'seed' }]);
  const provider = makeProvider(panel, rows, { hasMore: true, progress: false });
  registerThreadSearch(provider);

  openSearch();
  document.getElementById('thread-search-older').click();
  await new Promise((r) => setTimeout(r, 50));

  assert.equal(provider._loadCalls(), 1, 'a page that added nothing must not loop');
});

test('Search older keeps the user on their match', async () => {
  const rows = [
    { id: 1, text: 'keep me here' },
    { id: 2, text: 'another message' },
  ];
  const { panel } = buildThread([
    { id: 1, text: 'keep me here' },
    { id: 2, text: 'another message' },
  ]);
  const provider = makeProvider(panel, rows, {
    pageRows: ['filler one', 'filler two', 'filler three'],
    hasMore: true,
  });
  registerThreadSearch(provider);

  const input = openSearch('keep me');
  assert.equal(countText(), '1 of 1');

  document.getElementById('thread-search-older').click();
  await new Promise((r) => setTimeout(r, 50));

  // The older pages contain no match, so the single match — and the
  // user's position on it — must survive the rerun.
  assert.equal(countText(), '1 of 1');
  const active = panel.querySelector('mark.search-hit-active');
  assert.ok(active, 'the active highlight was lost while paging older');
  assert.equal(active.dataset.msgId, '1');
  assert.equal(active.dataset.occ, '0');
});

// ---------- Title handling ----------

test('the conversation title only ever lands in an attribute, never as markup', () => {
  const { panel } = buildThread([{ id: 1, text: 'hello' }]);
  const provider = makeProvider(panel, [{ id: 1, text: 'hello' }]);
  provider.title = 'Bad <b>title</b>';
  registerThreadSearch(provider);

  const input = openSearch();
  // Attribute values round-trip the literal text; if the title had
  // reached innerHTML unescaped, these would be real elements.
  assert.equal(input.getAttribute('aria-label'), 'Search messages in Bad <b>title</b>');
  assert.equal(panel.querySelector('b'), null, 'the title leaked into the DOM as markup');
  assert.equal(panel.querySelectorAll('script').length, 0);
});