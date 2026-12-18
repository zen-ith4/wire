// tests/peer-key-status.test.mjs
//
// Roadmap R0.2 (F-001): the DM thread must be able to tell "this peer
// has no identity key yet (server answered 404)" apart from "the
// network hiccupped" and "never looked up". Only the definitive 404 is
// cached; transient failures leave the lookup open so the next open
// retries. Also pins the banner rendering: the peer name lands in its
// own <bdi dir="auto"> node (R5.4 bidi isolation) and never as markup.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.location = dom.window.location;

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
  clear: () => store.clear(),
};

// Seed the real English catalog so banner copy is the real sentence.
const { seedCatalog } = await import('../public/js/core/i18n.js');
seedCatalog(
  'en',
  JSON.parse(
    fs.readFileSync(
      path.join(ROOT, 'public', 'js', 'i18n', 'en.json'),
      'utf8'
    )
  )
);
document.documentElement.lang = 'en';

// ---------- fetch double: one recorded response per test ----------

let fetchCalls = 0;
let respond = null;

globalThis.fetch = (url) => {
  fetchCalls++;
  return respond ? respond(String(url)) : Promise.reject(new Error('unconfigured'));
};

const okResponse = (publicKey) => ({
  ok: true,
  status: 200,
  text: () => Promise.resolve(JSON.stringify({ publicKey })),
});

const notFoundResponse = () => ({
  ok: false,
  status: 404,
  text: () => Promise.resolve(JSON.stringify({ error: 'Identity key not found' })),
});

const serverErrorResponse = (status, error) => ({
  ok: false,
  status,
  text: () => Promise.resolve(JSON.stringify({ error })),
});

const {
  ensurePeerKeyKnown,
  resetPeerKeyStatusCache,
  renderNoKeyBanner,
  clearNoKeyBanner,
} = await import('../public/js/chat/peer-key-status.js');

beforeEach(() => {
  fetchCalls = 0;
  respond = null;
  resetPeerKeyStatusCache();
});

test('a served key is cached as ok and never re-fetched within the session', async () => {
  respond = () => Promise.resolve(okResponse('Zm9yZ2V4c2VyZXVy'));
  assert.equal(await ensurePeerKeyKnown(7), 'ok');
  assert.equal(await ensurePeerKeyKnown(7), 'ok');
  assert.equal(fetchCalls, 1, 'the cached answer must not re-fetch');
});

test('a definitive 404 is cached as no-key and never re-fetched within the session', async () => {
  respond = () => Promise.resolve(notFoundResponse());
  assert.equal(await ensurePeerKeyKnown(9), 'no-key');
  assert.equal(await ensurePeerKeyKnown(9), 'no-key');
  assert.equal(fetchCalls, 1, 'the definitive 404 must not re-fetch');
});

test('a 500 is NOT evidence of a missing key: not cached, next open retries', async () => {
  respond = () => Promise.resolve(serverErrorResponse(500, 'Internal server error'));
  assert.equal(await ensurePeerKeyKnown(3), 'unknown');
  assert.equal(fetchCalls, 1);

  respond = () => Promise.resolve(okResponse('Zm9yZ2V4c2VyZXVy'));
  assert.equal(await ensurePeerKeyKnown(3), 'ok');
  assert.equal(fetchCalls, 2, 'the retry after a 500 must actually fetch');
});

test('a network failure is NOT evidence of a missing key: not cached', async () => {
  respond = () => Promise.reject(new TypeError('Failed to fetch'));
  assert.equal(await ensurePeerKeyKnown(4), 'unknown');
  assert.equal(fetchCalls, 1);

  respond = () => Promise.resolve(okResponse('Zm9yZ2V4c2VyZXVy'));
  assert.equal(await ensurePeerKeyKnown(4), 'ok');
  assert.equal(fetchCalls, 2);
});

test('a concurrent lookup returns checking while the first is in flight', async () => {
  let release = null;
  const gate = new Promise((resolve) => { release = resolve; });
  respond = () => gate;

  const first = ensurePeerKeyKnown(5);
  const second = await ensurePeerKeyKnown(5);
  assert.equal(second, 'checking');

  release(okResponse('Zm9yZ2V4c2VyZXVy'));
  assert.equal(await first, 'ok');
  assert.equal(fetchCalls, 1, 'the second caller must not start a second request');
});

test('an invalid peer id never reaches the network', async () => {
  respond = () => Promise.resolve(okResponse('Zm9yZ2V4c2VyZXVy'));
  assert.equal(await ensurePeerKeyKnown(0), 'unknown');
  assert.equal(await ensurePeerKeyKnown('abc'), 'unknown');
  assert.equal(fetchCalls, 0);
});

test('the banner puts the peer name in its own dir=auto node, never as markup', () => {
  const host = document.createElement('div');
  renderNoKeyBanner(host, 'bob');

  const bdi = host.querySelector('bdi');
  assert.ok(bdi, 'the username must be isolated in a <bdi> (R5.4)');
  assert.equal(bdi.getAttribute('dir'), 'auto');
  assert.equal(bdi.textContent, 'bob');

  // The sentence splits around the name: both halves are text nodes.
  // Which half carries the phrase depends on language word order (the
  // English sentence opens with the name), so assert on the union.
  const before = bdi.previousSibling;
  const after = bdi.nextSibling;
  assert.ok(before && before.nodeType === 3, 'sentence prefix must be a text node');
  assert.ok(after && after.nodeType === 3, 'sentence suffix must be a text node');
  assert.match(
    host.textContent,
    /hasn't signed in on any device yet/,
    'the rendered banner must be the real catalog sentence'
  );
  assert.equal(host.hidden, false);

  // Hostile input stays inert: no markup is ever produced from it.
  host.textContent = '';
  renderNoKeyBanner(host, '<img src=x onerror=alert(1)>');
  assert.equal(host.querySelector('img'), null, 'no markup may be built from the name');
  assert.equal(host.querySelector('bdi').textContent, '<img src=x onerror=alert(1)>');
});

test('clearNoKeyBanner empties and hides the slot', () => {
  const host = document.createElement('div');
  renderNoKeyBanner(host, 'bob');
  clearNoKeyBanner(host);
  assert.equal(host.hidden, true);
  assert.equal(host.textContent, '');
});