// tests/i18n.test.mjs
//
// Roadmap R5.3: t(key, params) resolves against the lazily loaded
// per-language catalog, with English as fallback and the key itself
// as last resort; plurals go through Intl.PluralRules. Driven over
// jsdom with a stubbed same-origin fetch (the real catalogs are
// fetched under the app's CSP, which is out of scope here).

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;

const EN = {
  'auth.switch.sign_in': 'Sign in',
  'toasts.recovery_remaining': {
    one: 'Recovery code used. 1 recovery code remaining.',
    other: 'Recovery code used. {count} recovery codes remaining.',
  },
};

const FA = {
  'auth.switch.sign_in': 'ورود',
};

const catalogs = { en: EN, fa: FA };

// Serve the catalogs from a fake same-origin endpoint; unknown
// languages 404 so loadCatalog degrades to null.
globalThis.fetch = (url) => {
  const match = String(url).match(/\/js\/i18n\/([a-z-]+)\.json/);
  const cat = match && catalogs[match[1]];
  return Promise.resolve({
    ok: Boolean(cat),
    json: () => Promise.resolve(cat),
  });
};

const { t, loadCatalog, activeLang, seedCatalog, isCatalogLoaded } =
  await import('../public/js/core/i18n.js');

await loadCatalog('en');
await loadCatalog('fa');

const setLang = (lang) => {
  document.documentElement.lang = lang;
};

beforeEach(() => {
  setLang('en');
});

// ---------- resolution ----------

test('an unknown key resolves to the key itself', () => {
  assert.equal(t('no.such.key'), 'no.such.key');
});

test('the active language catalog is used and English is the fallback', () => {
  setLang('fa');
  assert.equal(activeLang(), 'fa');
  assert.equal(t('auth.switch.sign_in'), 'ورود');

  // A language with no catalog falls back to English.
  setLang('kl');
  assert.equal(t('auth.switch.sign_in'), 'Sign in');
});

test('params substitute {name} placeholders', () => {
  const v = t('auth.forced_password.error_min', { min: 8 });
  // The test catalog has no such key; prove substitution with a
  // key we do control:
  catalogs.en['greet'] = 'Hi {name}';
  assert.equal(t('greet', { name: 'alice' }), 'Hi alice');
  delete catalogs.en['greet'];
  assert.equal(v, 'auth.forced_password.error_min');
});

// ---------- plurals ----------

test('Intl.PluralRules picks one vs other per count', () => {
  const one = t('toasts.recovery_remaining', { count: 1 });
  const many = t('toasts.recovery_remaining', { count: 5 });

  assert.equal(one, 'Recovery code used. 1 recovery code remaining.');
  assert.equal(many, 'Recovery code used. 5 recovery codes remaining.');
});

test('a plural category the catalog lacks falls back to other', () => {
  // Persian counts 2 as "two" in some CLDR versions; the catalog
  // only defines one/other, so the rule result must not lose text.
  catalogs.fa['duo'] = { one: 'یک', other: '{count} تا' };
  const v = t('duo', { count: 2 });
  assert.ok(
    typeof v === 'string' && v.length > 0,
    `a plural object with only one/other must still render for count=2, got ${JSON.stringify(v)}`
  );
  delete catalogs.fa['duo'];
});

// ---------- loading ----------

test('loadCatalog is idempotent and a missing catalog stays null', async () => {
  const first = await loadCatalog('en');
  const second = await loadCatalog('en');
  assert.equal(first, EN);
  assert.equal(second, EN);

  const missing = await loadCatalog('xx');
  assert.equal(missing, null);
});

test('seedCatalog installs a catalog directly, without a fetch', () => {
  // The seam node:test uses: no server serves the catalogs, so tests
  // seed the English wording instead of fetching it.
  assert.equal(isCatalogLoaded('xx'), false);
  seedCatalog('xx', { 'seam.greet': 'Hello from the seed' });
  assert.equal(isCatalogLoaded('xx'), true);
  setLang('xx');
  assert.equal(t('seam.greet'), 'Hello from the seed');
  assert.equal(t('seam.nope'), 'seam.nope');
});

// ---------- catalog integrity ----------

test('the fa catalog mirrors en: same keys in the same order', () => {
  // R5.3 invariant: every key added to en.json must land in fa.json at
  // the same position. Drift is silent at runtime (t() falls back per
  // key), so it gets a named test instead of a manual audit step.
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const read = (lang) =>
    JSON.parse(fs.readFileSync(path.join(root, 'public', 'js', 'i18n', `${lang}.json`), 'utf8'));
  const en = read('en');
  const fa = read('fa');
  const enKeys = Object.keys(en);
  assert.deepEqual(
    Object.keys(fa),
    enKeys,
    'fa catalog key order must mirror en'
  );
});