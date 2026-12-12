// tests/escape-html.test.mjs
//
// The ONE HTML escaper (public/js/core/utils.js escapeHtml, roadmap 09):
// escapes & < > " ' and backtick, safe in element text and in single- or
// double-quoted attribute values. This replaces the former escapeHtml
// (textContent round-trip, no quotes), escapeAttr (for JS strings inside
// inline onclick attributes — no such sinks remain in the app),
// escapeHtmlAttr, files/html.js esc(), and the local copies in auth.js /
// group-attachments.js. The hostile corpus is carried over from the old
// escape-attr-js-string tests, retargeted at the contexts that exist now:
// element text and double-quoted data-*/title attributes read back via
// dataset/getAttribute.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const jsPath = (rel) => new URL(`../public/js/${rel}`, import.meta.url).href;

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://wireapp.test/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.Node = dom.window.Node;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Event = dom.window.Event;
globalThis.localStorage = dom.window.localStorage;
globalThis.sessionStorage = dom.window.sessionStorage;
globalThis.navigator ??= dom.window.navigator;
for (const k of ['MutationObserver', 'CustomEvent', 'getComputedStyle', 'requestAnimationFrame', 'Element', 'DOMParser']) {
    if (!(k in globalThis) && dom.window[k]) globalThis[k] = dom.window[k];
}
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
window.__pwned = false;

const { escapeHtml, emptyState } = await import(jsPath('core/utils.js'));

const HOSTILE = [
    '"><img src=x onerror=__pwned=1>',
    "' onfocus='__pwned=1' autofocus='",
    'x&#39;);__pwned=1;(&#39;',
    'x&apos;);__pwned=1;(&apos;',
    'x&quot; onmouseover=&quot;__pwned=1',
    'a"b\'c\\d&e<f>g',
    'back`tick`name.txt',
    '<svg onload=__pwned=1>.txt',
    '&#10;);__pwned=1;(&#10;',
    'line1\nline2',
    '&amp;already-escaped?',
    '`"><script>__pwned=1</script>',
];
const BENIGN = ['report.pdf', 'Tom and Jerry.pdf', "O'Brien notes.txt", 'a "quoted" name.txt', 'back\\slash.txt', 'résumé 2026 (final).docx', '日本語のファイル.txt', 'a<b>.txt', 'x=1;y=2.txt', '', 'plain text'];

test('escapeHtml escapes &, <, >, ", \' and backtick (exact output)', () => {
    assert.equal(escapeHtml(`&<>"'\``), '&amp;&lt;&gt;&quot;&#39;&#96;');
    assert.equal(escapeHtml('a & b'), 'a &amp; b');
    assert.equal(escapeHtml(null), '');
    assert.equal(escapeHtml(undefined), '');
    assert.equal(escapeHtml(42), '42');
});

test('escapeHtml: hostile corpus round-trips in text context and creates no elements/handlers', () => {
    for (const v of [...HOSTILE, ...BENIGN]) {
        const host = document.createElement('div');
        host.innerHTML = `<span>${escapeHtml(v)}</span>`;
        const span = host.querySelector('span');
        assert.equal(span.childElementCount, 0, `no element injected by ${JSON.stringify(v)}`);
        assert.equal(span.textContent, v, `text round-trips exactly for ${JSON.stringify(v)}`);
        assert.equal(host.querySelectorAll('[onerror],[onload],[onmouseover],[onfocus]').length, 0);
    }
    assert.equal(window.__pwned, false);
});

test('escapeHtml: hostile corpus round-trips in a double-quoted attribute with no extra attributes', () => {
    for (const v of [...HOSTILE, ...BENIGN]) {
        const host = document.createElement('div');
        host.innerHTML = `<span title="${escapeHtml(v)}" data-name="${escapeHtml(v)}">x</span>`;
        const span = host.querySelector('span');
        assert.equal(span.getAttribute('title'), v, `title round-trips for ${JSON.stringify(v)}`);
        assert.equal(span.dataset.name, v, `dataset round-trips for ${JSON.stringify(v)}`);
        assert.deepEqual([...span.attributes].map((a) => a.name), ['title', 'data-name'],
            `no injected attributes for ${JSON.stringify(v)}`);
        assert.equal(host.querySelectorAll('img,script,svg').length, 0, `no injected elements for ${JSON.stringify(v)}`);
    }
    assert.equal(window.__pwned, false);
});

test('emptyState: a hostile message in title/subtitle renders as inert text', () => {
    const hostile = '<img src=x onerror=__pwned=1>';
    const host = document.createElement('div');
    host.innerHTML = emptyState('<span class="ic"></span>', hostile, hostile);
    assert.equal(host.querySelectorAll('img').length, 0, 'no element may be injected');
    assert.equal(host.querySelectorAll('[onerror]').length, 0, 'no handler may be injected');
    assert.ok(host.textContent.includes(hostile), 'the hostile text is shown as text');
    assert.equal(window.__pwned, false);
});

test('the Electron connect renderer carries the byte-identical escaper map', () => {
    const connectSrc = fs.readFileSync(path.join(ROOT, 'electron-client/renderer/connect.js'), 'utf8');
    for (const fragment of ["'&': '&amp;'", "'<': '&lt;'", "'>': '&gt;'", `'\"': '&quot;'`, `"'": '&#39;'`, "'`': '&#96;'"]) {
        assert.ok(connectSrc.includes(fragment), `connect.js map missing ${fragment}`);
    }
    assert.match(connectSrc, /replace\(\/\[&<>"'`\]\/g/);
});
