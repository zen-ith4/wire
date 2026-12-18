// tests/auth-remember-disclosure.test.mjs
//
// Roadmap R0.6: the remember-me checkbox (login card and unlock screen)
// carries a security disclosure — remember me keeps the unlock key on
// this device, so shared computers should not use it. The disclosure is
// user-facing security copy, so it is pinned here instead of relying on
// a manual check: it must render next to BOTH checkboxes, be linked to
// the checkbox for screen readers (aria-describedby), and exist as a
// non-empty string in both catalogs (the fa-mirrors-en test in
// tests/i18n.test.mjs keeps the two catalogs in lockstep).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const dom = new JSDOM(
  '<!doctype html><html><body><div id="login-wrap"></div></body></html>',
  { url: 'http://localhost/' }
);
globalThis.window = dom.window;
globalThis.document = dom.window.document;
// auth.js and its server.js dependency read location; render-time
// isNativeApp() needs it too. (globalThis.navigator is getter-only in
// Node 22 and already defined — leave it.)
globalThis.location = dom.window.location;

// auth.js reads localStorage at module top level (the persisted token).
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
  clear: () => store.clear(),
};

// loadAuthConfig() tries /api/auth/config and falls back to open-mode
// defaults when the request fails; refuse fast so no socket is attempted.
globalThis.fetch = () => Promise.reject(new Error('no network in tests'));

const { seedCatalog } = await import('../public/js/core/i18n.js');
const readCatalog = (lang) =>
  JSON.parse(
    fs.readFileSync(
      path.join(ROOT, 'public', 'js', 'i18n', `${lang}.json`),
      'utf8'
    )
  );
const EN = readCatalog('en');
const FA = readCatalog('fa');
seedCatalog('en', EN);
seedCatalog('fa', FA);
document.documentElement.lang = 'en';

const { renderLogin, renderUnlock } = await import('../public/js/core/auth.js');

const KEY = 'auth.remember_disclosure';

test('the disclosure key exists and is non-empty in both catalogs', () => {
  assert.ok(
    typeof EN[KEY] === 'string' && EN[KEY].trim().length > 0,
    `en.json must define a non-empty ${KEY}`
  );
  assert.ok(
    typeof FA[KEY] === 'string' && FA[KEY].trim().length > 0,
    `fa.json must define a non-empty ${KEY}`
  );
  assert.equal(FA[KEY], FA[KEY].trim(), 'the fa value must not be blank');
});

const until = async (predicate, what, timeoutMs = 2000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
};

test('the login form renders the disclosure under the remember-me checkbox and links it for screen readers', async () => {
  renderLogin();
  const checkbox = await until(
    () => document.getElementById('auth-remember-me'),
    'the login remember-me checkbox'
  );

  assert.equal(
    checkbox.getAttribute('aria-describedby'),
    'auth-remember-hint',
    'the checkbox must point at its disclosure'
  );
  const hint = document.getElementById('auth-remember-hint');
  assert.ok(hint, 'the disclosure must be rendered');
  assert.ok(
    hint.classList.contains('auth-remember-hint'),
    'the disclosure must carry its styling hook'
  );
  assert.equal(
    hint.textContent.trim(),
    EN[KEY],
    'the disclosure must show the catalog text'
  );
});

test('the unlock screen renders the disclosure under the remember-me checkbox and links it for screen readers', async () => {
  renderUnlock({ id: 1, username: 'alice' });
  const checkbox = document.getElementById('unlock-remember-me');
  assert.ok(checkbox, 'the unlock screen must render the remember-me checkbox');

  assert.equal(
    checkbox.getAttribute('aria-describedby'),
    'unlock-remember-hint',
    'the checkbox must point at its disclosure'
  );
  const hint = document.getElementById('unlock-remember-hint');
  assert.ok(hint, 'the disclosure must be rendered');
  assert.equal(
    hint.textContent.trim(),
    EN[KEY],
    'the disclosure must show the catalog text'
  );
});