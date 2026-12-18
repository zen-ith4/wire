// public/js/chat/search.js
//
// Roadmap R3.4: in-conversation search over the LOADED messages.
//
// Scope (v1, per the roadmap): search this thread's in-memory
// decrypted cache — no server search endpoint, no persistent index
// (global search and persistence are deferred to R6.4 / decision D1).
// Providers (dm.js, group.js) hand over the open thread's decrypted
// text, its "has more" flag and its loadOlder pager; this module owns
// the bar, the match list, the highlights and the navigation.
//
// Search text is DECRYPTED PLAINTEXT only: held rows (never rendered)
// and undecryptable/placeholder rows (raw ciphertext must never be
// matched or leaked into a match count) are filtered out by the
// providers before the text ever reaches here. Highlights are applied
// to TEXT NODES of the message bodies — never by rewriting message
// HTML — so linkified URLs, reply quotes and long-message cards stay
// structurally intact, and closing the bar restores the DOM exactly
// (the marks carry no characters of their own).
//
// Known v1 limits (documented, not bugs):
// - a match spanning two text nodes (e.g. across a linkified URL's
//   boundary) is skipped;
// - quoted-reply text is not searched (message bodies only);
// - messages arriving while the bar is open are not highlighted until
//   the next query change.

import { t } from '../core/i18n.js';
import { escapeHtml } from '../core/utils.js';
import { ICONS } from '../icons.js';

// How deep "Search older messages" pages back: at most this many
// SEARCHABLE messages are kept in the cache for a search session
// (the providers load in pages of 50).
const SEARCH_MESSAGE_CAP = 500;

// Text-node walk starts at these, never at the whole row: sender
// names, timestamps, forwarded labels, action buttons and reply
// quotes are not message content, and quoting is out of v1 scope.
const BODY_SELECTOR = '.chat-bubble, .chat-text-card-body';

let provider = null;
let keyHandler = null;
let bar = null;
let searchInput = null;

const state = {
  query: '',
  // [{msgId, occ}] in message order, then occurrence order within a
  // message. occ is per-message (0-based), matching the marks'
  // data-occ so navigation can find any match by identity.
  matches: [],
  active: -1,
  loadingOlder: false,
};

// ---------- Provider registration ----------

/**
 * Point the search session at an open thread. Replacing a live
 * provider tears the old one down first (only one thread is ever
 * mounted at a time).
 *
 * @param {object} p
 * @param {string} p.scope        'dm:<peer>' / 'group:<id>' — logging only
 * @param {string} p.title        conversation name (ESCAPED into the aria-label)
 * @param {Element} p.barMountEl  the bar is inserted right after its .chat-top-bar
 * @param {Element} p.containerEl element holding the .chat-msg rows
 * @param {Element} [p.keyScopeEl] Ctrl/Cmd+F listens here while the thread is open
 * @returns {() => Array<{id: number|string, text: string}>} p.getMessages
 *   searchable rows, render order, decrypted text only (marker stripped)
 * @returns {() => boolean} p.hasMore — more older rows on the server
 * @returns {() => Promise<unknown>} p.loadMore — fetch ONE older page
 */
export function registerThreadSearch(p) {
  if (provider && provider !== p) unregisterThreadSearch();
  provider = p;

  keyHandler = (e) => {
    if (!(e.ctrlKey || e.metaKey) || String(e.key || '').toLowerCase() !== 'f') return;
    e.preventDefault();
    openThreadSearch();
  };
  p.keyScopeEl?.addEventListener('keydown', keyHandler);
}

export function unregisterThreadSearch() {
  if (keyHandler && provider?.keyScopeEl) {
    provider.keyScopeEl.removeEventListener('keydown', keyHandler);
  }
  keyHandler = null;
  closeSearchUi();
  provider = null;
  state.query = '';
  state.matches = [];
  state.active = -1;
  state.loadingOlder = false;
}

export function openThreadSearch() {
  if (!provider) return;

  // Stale provider: the thread it belongs to was rebuilt or torn down
  // while the bar was away (view switch, membership change). Forget it
  // instead of binding to detached DOM.
  if (!provider.barMountEl?.isConnected) {
    unregisterThreadSearch();
    return;
  }

  if (!bar) buildBar();
  bar.hidden = false;
  searchInput?.focus();
  rerunSearch();
}

// ---------- The bar ----------

function searchBarHtml(p) {
  return `
    <div class="thread-search-row">
      <span class="thread-search-icon" aria-hidden="true">${ICONS.search}</span>
      <input type="search" id="thread-search-input" class="thread-search-input"
             placeholder="${t('chat.search.placeholder')}" autocomplete="off"
             aria-label="${t('chat.search.scope', { where: escapeHtml(p.title) })}">
      <span class="thread-search-count" id="thread-search-count" aria-live="polite"></span>
      <button type="button" class="icon-btn thread-search-prev" id="thread-search-prev"
              title="${t('chat.search.prev')}" aria-label="${t('chat.search.prev')}">${ICONS.arrowUp}</button>
      <button type="button" class="icon-btn thread-search-next" id="thread-search-next"
              title="${t('chat.search.next')}" aria-label="${t('chat.search.next')}">${ICONS.arrowDown}</button>
      <button type="button" class="btn btn-ghost thread-search-older" id="thread-search-older"
              title="${t('chat.search.older_title')}">${ICONS.arrowUp}<span class="thread-search-older-text">${t('chat.search.older')}</span></button>
      <button type="button" class="icon-btn thread-search-close" id="thread-search-close"
              title="${t('chat.search.close')}" aria-label="${t('chat.search.close')}">${ICONS.close}</button>
    </div>`;
}

function buildBar() {
  bar = document.createElement('div');
  bar.className = 'thread-search-bar';
  bar.id = 'thread-search-bar';
  bar.setAttribute('role', 'search');
  bar.setAttribute('aria-label', t('chat.search.scope', { where: provider?.title || t('chat.search.this_conversation') }));
  bar.innerHTML = searchBarHtml(provider);

  searchInput = bar.querySelector('#thread-search-input');
  searchInput?.addEventListener('input', () => {
    state.query = searchInput.value;
    rerunSearch();
  });
  searchInput?.addEventListener('keydown', onSearchInputKeydown);

  // Escape also works while focus sits on a nav button.
  bar.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeSearchUi();
    }
  });

  bar.querySelector('#thread-search-prev')?.addEventListener('click', () => goMatch(-1));
  bar.querySelector('#thread-search-next')?.addEventListener('click', () => goMatch(1));
  bar.querySelector('#thread-search-older')?.addEventListener('click', () => void searchOlder());
  bar.querySelector('#thread-search-close')?.addEventListener('click', () => closeSearchUi());

  const mount = provider.barMountEl;
  const top = mount?.querySelector('.chat-top-bar');
  if (top) top.insertAdjacentElement('afterend', bar);
  else if (mount) mount.insertBefore(bar, mount.firstChild);
}

function onSearchInputKeydown(e) {
  if (e.key === 'Escape') {
    e.preventDefault();
    closeSearchUi();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    goMatch(e.shiftKey ? -1 : 1);
  } else if (e.key === 'ArrowDown') {
    e.preventDefault();
    goMatch(1);
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    goMatch(-1);
  }
}

function closeSearchUi() {
  if (bar) {
    if (provider?.containerEl) unwrapHighlights(provider.containerEl);
    bar.remove();
    bar = null;
    searchInput = null;
  }
  state.query = '';
  state.matches = [];
  state.active = -1;
}

// ---------- Matching ----------

function rerunSearch({ preserveActive = false } = {}) {
  if (!provider) return;
  const container = provider.containerEl;
  if (!container) return;

  const prevMatch = preserveActive && state.active >= 0 ? state.matches[state.active] : null;

  unwrapHighlights(container);

  const q = state.query.trim().toLowerCase();
  state.matches = [];

  if (q) {
    for (const m of provider.getMessages()) {
      const lower = String(m.text ?? '').toLowerCase();
      let i = lower.indexOf(q);
      let occ = 0;
      while (i !== -1) {
        state.matches.push({ msgId: Number(m.id), occ });
        occ += 1;
        i = lower.indexOf(q, i + q.length);
      }
    }
    highlightRows(q);
  }

  let index = -1;
  if (prevMatch) {
    // The same message, ideally the same occurrence; older pages may
    // have shifted things around, so fall back to any match in that
    // message, then to the newest match.
    index = state.matches.findIndex(
      (x) => x.msgId === prevMatch.msgId && x.occ === prevMatch.occ
    );
    if (index === -1) {
      index = state.matches.findIndex((x) => x.msgId === prevMatch.msgId);
    }
  }
  if (index === -1 && state.matches.length > 0) index = state.matches.length - 1;

  setActive(index);
  updateChrome();
}

// ---------- Highlighting ----------

function rowTextNodes(rowEl) {
  const nodes = [];
  for (const body of rowEl.querySelectorAll(BODY_SELECTOR)) {
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => {
        const parent = n.parentElement;
        // Idempotent: never walk into marks from a previous run.
        if (!parent || parent.closest('mark.search-hit')) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let node;
    while ((node = walker.nextNode())) nodes.push(node);
  }
  return nodes;
}

function highlightRow(rowEl, q, msgId) {
  const nodes = rowTextNodes(rowEl);
  if (nodes.length === 0) return;

  let full = '';
  const spans = [];
  for (const node of nodes) {
    spans.push({ node, start: full.length });
    full += node.textContent;
  }

  // Every occurrence in the row, with its per-message index. Matching
  // runs against the lowercased text (the same fold rerunSearch uses
  // for the match list) while the marks wrap the ORIGINAL characters.
  // Offsets stay valid because case folding preserves length for the
  // scripts this app sees; a match that crosses a text-node boundary
  // (linkified URLs split their text across nodes) is skipped —
  // documented v1 limit.
  const lower = full.toLowerCase();
  const occs = [];
  let i = lower.indexOf(q);
  while (i !== -1) {
    occs.push(i);
    i = lower.indexOf(q, i + q.length);
  }

  const perNode = new Map();
  for (let occ = 0; occ < occs.length; occ += 1) {
    const start = occs[occ];
    const nodeIndex = spans.findIndex(
      (s) => start >= s.start && start < s.start + s.node.textContent.length
    );
    if (nodeIndex === -1) continue;
    const span = spans[nodeIndex];
    const end = start + q.length - span.start;
    if (end > span.node.textContent.length) continue;
    if (!perNode.has(nodeIndex)) perNode.set(nodeIndex, []);
    perNode.get(nodeIndex).push({ start: start - span.start, end, occ });
  }

  for (const [nodeIndex, ranges] of perNode) {
    const span = spans[nodeIndex];
    const text = span.node.textContent;
    const frag = document.createDocumentFragment();
    let pos = 0;
    for (const r of ranges) {
      if (r.start > pos) frag.appendChild(document.createTextNode(text.slice(pos, r.start)));
      const mark = document.createElement('mark');
      mark.className = 'search-hit';
      mark.dataset.msgId = String(msgId);
      mark.dataset.occ = String(r.occ);
      mark.textContent = text.slice(r.start, r.end);
      frag.appendChild(mark);
      pos = r.end;
    }
    if (pos < text.length) frag.appendChild(document.createTextNode(text.slice(pos)));
    span.node.replaceWith(frag);
  }
}

function highlightRows(q) {
  const container = provider?.containerEl;
  if (!container) return;
  const msgIds = new Set(state.matches.map((m) => m.msgId));
  for (const msgId of msgIds) {
    const row = container.querySelector(`.chat-msg[data-msg-id="${msgId}"]`);
    if (row) highlightRow(row, q, msgId);
  }
}

function unwrapHighlights(root) {
  root.querySelectorAll('mark.search-hit').forEach((mark) => {
    mark.replaceWith(document.createTextNode(mark.textContent));
  });
  root.normalize();
}

// ---------- Navigation ----------

function setActive(index) {
  state.active = index;

  provider?.containerEl
    ?.querySelectorAll('mark.search-hit-active')
    .forEach((m) => m.classList.remove('search-hit-active'));

  const match = state.matches[index];
  if (!match) return;

  const mark = provider.containerEl.querySelector(
    `mark.search-hit[data-msg-id="${match.msgId}"][data-occ="${match.occ}"]`
  );
  if (mark) {
    mark.classList.add('search-hit-active');
    // jsdom has no scrollIntoView; optional call keeps the unit tests
    // honest about the DOM without mocking scrolling.
    mark.closest('.chat-msg')?.scrollIntoView?.({ block: 'center' });
  }
}

function goMatch(delta) {
  const n = state.matches.length;
  if (n === 0) return;
  setActive(Math.min(Math.max(state.active + delta, 0), n - 1));
  updateChrome();
}

// ---------- Search older messages ----------

async function searchOlder() {
  if (!provider || state.loadingOlder) return;

  state.loadingOlder = true;
  updateChrome();

  try {
    // Pages of 50 at a time, capped at SEARCH_MESSAGE_CAP searchable
    // messages. The pager implementations toast their own failures, so
    // a throw here just stops the loop.
    let guard = 0;
    while (guard < 60) {
      guard += 1;
      if (!provider.hasMore()) break;
      if (provider.getMessages().length >= SEARCH_MESSAGE_CAP) break;
      const before = provider.getMessages().length;
      await provider.loadMore();
      if (provider.getMessages().length === before) break; // no new searchable rows
    }
  } catch {
    /* the pager reports its own failures */
  }

  state.loadingOlder = false;
  rerunSearch({ preserveActive: true });
}

// ---------- Bar chrome ----------

function updateChrome() {
  if (!bar) return;

  const count = bar.querySelector('#thread-search-count');
  const prev = bar.querySelector('#thread-search-prev');
  const next = bar.querySelector('#thread-search-next');
  const older = bar.querySelector('#thread-search-older');
  const n = state.matches.length;

  if (count) {
    count.textContent = !state.query.trim()
      ? ''
      : n === 0
        ? t('chat.search.no_messages')
        : `${state.active + 1} of ${n}`;
  }
  if (prev) prev.disabled = n === 0 || state.active <= 0;
  if (next) next.disabled = n === 0 || state.active >= n - 1;
  if (older) {
    const text = older.querySelector('.thread-search-older-text');
    if (text) text.textContent = state.loadingOlder ? 'Loading\u2026' : t('chat.search.load_older');
    older.disabled = state.loadingOlder || !provider?.hasMore?.();
  }
}