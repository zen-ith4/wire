// tests/pending-send.test.mjs
//
// Roadmap R0.2: a failed optimistic send must not always say "Send
// failed — Retry". classifySendFailure() maps the failure to a reason
// (peer-no-key / network / unknown) and setPendingSendState() renders
// the matching surface:
//
//   peer-no-key  an explanation, NO Retry button (retrying cannot help
//                until the peer signs in);
//   network      "Connection problem" + Retry;
//   unknown      the historical "Send failed" + Retry.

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

const {
  buildPendingSendRow,
  setPendingSendState,
  classifySendFailure,
} = await import('../public/js/chat/pending-send.js');

const currentUser = { id: 42, username: 'alice' };

function makeRow() {
  const row = buildPendingSendRow({
    key: 'test-key',
    preview: { kind: 'text', text: 'hello' },
    scope: 'dm',
    currentUser,
  });
  document.body.appendChild(row);
  return row;
}

beforeEach(() => {
  document.body.innerHTML = '';
});

// ---------- classifySendFailure ----------

test('classifySendFailure: a 404-wrapped peer-key refusal is peer-no-key', () => {
  const error = Object.assign(new Error('Cannot verify this contact\'s identity key'), {
    code: 'PEER_KEY_UNAVAILABLE',
    cause: Object.assign(new Error('Identity key not found'), { status: 404 }),
  });
  assert.equal(classifySendFailure(error), 'peer-no-key');
});

test('classifySendFailure: a peer-key refusal WITHOUT a 404 cause is unknown', () => {
  // A 5xx or a network blip on the key endpoint must not claim the
  // peer is missing — only a definitive 404 may.
  const error = Object.assign(new Error('Cannot verify this contact\'s identity key'), {
    code: 'PEER_KEY_UNAVAILABLE',
    cause: Object.assign(new Error('Server error (500): oops'), { status: 500 }),
  });
  assert.equal(classifySendFailure(error), 'unknown');
});

test('classifySendFailure: a fetch failure is network', () => {
  assert.equal(classifySendFailure(new TypeError('Failed to fetch')), 'network');
  assert.equal(classifySendFailure(new TypeError('NetworkError when attempting to fetch resource')), 'network');
});

test('classifySendFailure: everything else (and nothing) is unknown', () => {
  assert.equal(classifySendFailure(new Error('Too long')), 'unknown');
  assert.equal(classifySendFailure(null), 'unknown');
  assert.equal(classifySendFailure(undefined), 'unknown');
  // A TypeError that is not a fetch failure stays unknown.
  assert.equal(classifySendFailure(new TypeError('x is not a function')), 'unknown');
});

// ---------- setPendingSendState surfaces ----------

test('peer-no-key renders an explanation and NO retry button', () => {
  const row = makeRow();
  setPendingSendState(row, 'failed', { reason: 'peer-no-key' });

  assert.ok(row.classList.contains('is-failed'), 'the row still marks itself failed');
  const label = row.querySelector('.pending-fail-label');
  assert.ok(label, 'an explanation label must be rendered');
  assert.match(
    label.textContent,
    /hasn't signed in on any device yet/,
    'the explanation must say why the message cannot go'
  );
  assert.equal(
    row.querySelector('.pending-retry-btn'),
    null,
    'no Retry affordance: retrying cannot help until the peer signs in'
  );
});

test('network renders the connection label with a working Retry', async () => {
  const row = makeRow();
  let retries = 0;
  setPendingSendState(row, 'failed', {
    reason: 'network',
    onRetry: () => { retries++; },
  });

  const label = row.querySelector('.pending-fail-label');
  assert.match(label.textContent, /Connection problem/);

  const btn = row.querySelector('.pending-retry-btn');
  assert.ok(btn, 'a transient failure keeps the Retry affordance');
  btn.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(retries, 1, 'the retry handler must be wired to the button');
});

test('unknown (the default) keeps the historical failure surface', async () => {
  const row = makeRow();
  let retries = 0;
  setPendingSendState(row, 'failed', { onRetry: () => { retries++; } });

  assert.match(row.querySelector('.pending-fail-label').textContent, /Send failed/);
  const btn = row.querySelector('.pending-retry-btn');
  assert.ok(btn);
  btn.click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(retries, 1);
});

test('the reason default is unknown when none is given', () => {
  const row = makeRow();
  setPendingSendState(row, 'failed', {});
  assert.match(row.querySelector('.pending-fail-label').textContent, /Send failed/);
});

test('flipping back to sending clears the failure surface', () => {
  const row = makeRow();
  setPendingSendState(row, 'failed', { reason: 'peer-no-key' });
  setPendingSendState(row, 'sending');
  assert.ok(!row.classList.contains('is-failed'));
  assert.match(row.querySelector('.pending-send-label').textContent, /Sending/);
  assert.equal(row.querySelector('.pending-retry-btn'), null);
});