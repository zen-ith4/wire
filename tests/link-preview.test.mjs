// tests/link-preview.test.mjs
//
// R6.6: client half of link previews — the plaintext marker, the
// send-time attach (never blocks the send), and the card renderer.
// The server proxy half lives in tests/previews/preview.service.test.mjs.

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
};

const js = (rel) => new URL(`../public/js/${rel}`, import.meta.url).href;

// The module imports core/api.js only to POST /api/previews when no
// fetchImpl is injected; stub it so the import graph stays light.
mock.module(js('core/api.js'), {
    namedExports: { api: async () => { throw new Error('api stub: inject fetchImpl'); } },
});

const {
    PREVIEW_MARKER,
    firstUrlIn,
    attachPreviewMarker,
    splitPreviewMarker,
    previewCardHtml,
    getLinkPreviewsEnabled,
    setLinkPreviewsEnabled,
} = await import(js('chat/link-preview.js'));

test('firstUrlIn: first http(s) URL wins, none returns null', () => {
    assert.equal(firstUrlIn('see https://example.com/a and https://github.com/b'), 'https://example.com/a');
    assert.equal(firstUrlIn('no links here'), null);
    assert.equal(firstUrlIn('www.example.com'), null, 'bare www. is not fetchable');
});

test('splitPreviewMarker: round-trip with a matching marker URL', () => {
    const text = 'check https://example.com/a' + PREVIEW_MARKER + JSON.stringify({ u: 'https://example.com/a', t: 'Title', d: 'Desc' });
    const { text: body, preview } = splitPreviewMarker(text);
    assert.equal(body, 'check https://example.com/a');
    assert.deepEqual(preview, { url: 'https://example.com/a', title: 'Title', description: 'Desc' });
});

test('splitPreviewMarker: marker for a different URL is stripped, no card', () => {
    const text = 'check https://example.com/a' + PREVIEW_MARKER + JSON.stringify({ u: 'https://evil.example/x', t: 'X', d: null });
    const { text: body, preview } = splitPreviewMarker(text);
    assert.equal(body, 'check https://example.com/a');
    assert.equal(preview, null);
});

test('splitPreviewMarker: malformed markers are stripped silently', () => {
    assert.deepEqual(splitPreviewMarker('hello' + PREVIEW_MARKER + '{not json'), { text: 'hello', preview: null });
    assert.deepEqual(splitPreviewMarker('hello' + PREVIEW_MARKER + JSON.stringify({ u: 5 })), { text: 'hello', preview: null });
    assert.deepEqual(splitPreviewMarker('no marker here'), { text: 'no marker here', preview: null });
});

test('attachPreviewMarker: setting off means no fetch, content untouched', async () => {
    setLinkPreviewsEnabled(false);
    let called = false;
    const out = await attachPreviewMarker('see https://example.com/a', async () => { called = true; return { title: 'T' }; });
    assert.equal(out, 'see https://example.com/a');
    assert.equal(called, false);
});

test('attachPreviewMarker: success appends a marker bound to the typed URL', async () => {
    setLinkPreviewsEnabled(true);
    const out = await attachPreviewMarker('see https://example.com/a', async (url) => ({
        url: 'https://en.example.com/final', // proxy followed a redirect
        title: 'Final',
        description: 'Desc',
    }));
    const { text, preview } = splitPreviewMarker(out);
    assert.equal(text, 'see https://example.com/a');
    assert.deepEqual(preview, { url: 'https://example.com/a', title: 'Final', description: 'Desc' });
});

test('attachPreviewMarker: proxy failure leaves the send untouched', async () => {
    setLinkPreviewsEnabled(true);
    // Distinct URL: the cache is module-level and the success test
    // above memoised https://example.com/a.
    const out = await attachPreviewMarker('see https://github.com/x', async () => { throw new Error('boom'); });
    assert.equal(out, 'see https://github.com/x');
});

test('previewCardHtml: escapes hostile fields and refuses non-http(s) hrefs', () => {
    const html = previewCardHtml({ url: 'https://example.com/a', title: '<img onerror=x>', description: '<script>bad()</script>' });
    assert.ok(!html.includes('<img'), 'no raw img');
    assert.ok(!html.includes('<script'), 'no raw script');
    assert.ok(html.includes('&lt;img'), 'title escaped');
    assert.equal(previewCardHtml({ url: 'javascript:alert(1)', title: 'x' }), '');
    assert.equal(previewCardHtml(null), '');
});

test('setting defaults off and round-trips through localStorage', () => {
    store.clear();
    assert.equal(getLinkPreviewsEnabled(), false);
    assert.equal(setLinkPreviewsEnabled(true), true);
    assert.equal(getLinkPreviewsEnabled(), true);
    assert.equal(setLinkPreviewsEnabled(false), false);
    assert.equal(getLinkPreviewsEnabled(), false);
});
