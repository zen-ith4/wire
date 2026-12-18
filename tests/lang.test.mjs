// tests/lang.test.mjs
//
// Roadmap R5.2: the interface language is a per-device choice applied
// to <html lang/dir> before any other module runs. These tests drive
// the real public/js/core/lang.js over a jsdom DOM — the same harness
// style as client-report-dialog.test.mjs.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

// A real origin: jsdom's opaque about:blank origin has no localStorage.
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
// lang.js uses the bare global (project convention, as in theme.js and
// sidebar-resize.js); Node has no global localStorage, so bridge it.
globalThis.localStorage = dom.window.localStorage;

const {
  LANGS,
  DEFAULT_LANG,
  STORAGE_KEY,
  getLang,
  setLang,
  applyLang,
} = await import('../public/js/core/lang.js');

beforeEach(() => {
  document.documentElement.removeAttribute('lang');
  document.documentElement.removeAttribute('dir');
  dom.window.localStorage.removeItem(STORAGE_KEY);
});

// ---------- defaults ----------

test('with no stored choice the language is English and the document is LTR', () => {
  assert.equal(getLang(), DEFAULT_LANG);
  assert.equal(DEFAULT_LANG, 'en');

  assert.equal(applyLang(), 'en');
  assert.equal(document.documentElement.lang, 'en');
  assert.equal(document.documentElement.dir, 'ltr');
});

// ---------- switching ----------

test('choosing Persian sets dir=rtl and persists it for the device', () => {
  assert.equal(setLang('fa'), true);

  assert.equal(document.documentElement.lang, 'fa');
  assert.equal(document.documentElement.dir, 'rtl');

  // A fresh page load must see the same choice.
  assert.equal(dom.window.localStorage.getItem(STORAGE_KEY), 'fa');
  assert.equal(getLang(), 'fa');
});

test('choosing English back restores LTR', () => {
  setLang('fa');
  setLang('en');

  assert.equal(document.documentElement.dir, 'ltr');
  assert.equal(document.documentElement.lang, 'en');
  assert.equal(dom.window.localStorage.getItem(STORAGE_KEY), 'en');
});

test('an unknown language is refused and leaves the document untouched', () => {
  setLang('fa');

  assert.equal(setLang('kl'), false);
  assert.equal(document.documentElement.dir, 'rtl', 'a refused choice must not flip direction');

  assert.equal(dom.window.localStorage.getItem(STORAGE_KEY), 'fa', 'a refused choice must not be persisted');
});

// ---------- robustness ----------

test('a corrupt stored value falls back to the default without throwing', () => {
  dom.window.localStorage.setItem(STORAGE_KEY, 'not-a-language');

  assert.equal(getLang(), DEFAULT_LANG);
  assert.equal(applyLang(), DEFAULT_LANG);
  assert.equal(document.documentElement.dir, 'ltr');
});

test('every catalogued language has a dir and a native name', () => {
  for (const [id, lang] of Object.entries(LANGS)) {
    assert.ok(lang.dir === 'ltr' || lang.dir === 'rtl', `${id} has a dir`);
    assert.ok(lang.native, `${id} has a native name`);
  }
});