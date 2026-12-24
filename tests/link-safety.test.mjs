// tests/link-safety.test.mjs
//
// Roadmap R6.5: hostname chips beside linkified URLs and the
// confirmation for suspicious hosts (punycode / near-misses of
// known domains). Three layers:
//
//   1. classifyHostname — the detection policy itself;
//   2. linkifyHtml options — chip rendering + the delegated
//      confirmation attributes (core/utils.js stays generic);
//   3. the click flow — preventDefault, the confirm prompt text,
//      and open-on-confirm only.

import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { seedEnglish } from './_i18n-seed.mjs';

seedEnglish();

const jsPath = (rel) => new URL(`../public/js/${rel}`, import.meta.url).href;

// ---------- DOM + spies ----------

const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>', {
    url: 'https://wireapp.test/',
});
globalThis.window = dom.window;
globalThis.document = dom.window.document;
// actions.js's delegated listener checks `e.target instanceof Element`
// against the GLOBAL Element — expose it before any module import so
// the listener can actually run in this test environment.
globalThis.Element = dom.window.Element;

const openCalls = [];
globalThis.window.open = (url, target, features) => {
    openCalls.push({ url, target, features });
    return null;
};

// showConfirm is mocked BEFORE link-safety.js loads so the confirm
// prompt is observable instead of reaching for a real modal. The
// returned promise stays PENDING until a test resolves it, so the
// "nothing opens before the answer" assertion is meaningful.
let confirmCalls = [];
let confirmResolve = null;
mock.module(jsPath('ui/confirm.js'), {
    namedExports: {
        showConfirm: (message, opts) => {
            confirmCalls.push({ message, opts });
            return new Promise((resolve) => { confirmResolve = resolve; });
        },
    },
});

const { classifyHostname, resetLinkSafetyCache } = await import(jsPath('chat/link-safety.js'));
// The click-time glue is a separate module: it statically imports
// ui/confirm.js, which needs `window` — hence the mock above must be
// installed BEFORE this import (it is; see line 40).
const { initLinkSafety } = await import(jsPath('chat/link-safety-actions.js'));
const { linkifyHtml } = await import(jsPath('core/utils.js'));

beforeEach(() => {
    confirmCalls = [];
    openCalls.length = 0;
    confirmResolve = null;
    resetLinkSafetyCache();
});

// ---------- 1. classification policy ----------

test('classifyHostname flags punycode hosts', () => {
    const result = classifyHostname('xn--80ak6aa92e.com');
    assert.equal(result?.reason, 'punycode');
});

test('classifyHostname flags near-misses of known domains', () => {
    assert.deepEqual(classifyHostname('paypa1.com'), { reason: 'lookalike', known: 'paypal.com' });
    assert.deepEqual(classifyHostname('youtub3.com'), { reason: 'lookalike', known: 'youtube.com' });
    assert.deepEqual(classifyHostname('gooogle.com'), { reason: 'lookalike', known: 'google.com' });
});

test('classifyHostname leaves real domains, subdomains and far hosts alone', () => {
    // A listed domain itself is never suspicious — distance 0 is
    // within the cap, so the module must exclude exact matches.
    assert.equal(classifyHostname('google.com'), null);
    // Subdomains of listed domains are legitimate too.
    assert.equal(classifyHostname('mail.google.com'), null);
    assert.equal(classifyHostname('drive.google.com'), null);
    assert.equal(classifyHostname('example.org'), null);
    assert.equal(classifyHostname(''), null);
    assert.equal(classifyHostname(null), null);
    // Two edits away is NOT flagged on purpose: distance 2 catches
    // legitimate dotted domains too (google.co.uk is two edits from
    // google.com), and a confirm prompt on a real link is worse
    // noise than a missed squat. Famous squats like arnazon.com are
    // two edits away as well and slip through — accepted trade-off,
    // documented in the module header.
    assert.equal(classifyHostname('google.co.uk'), null);
    assert.equal(classifyHostname('go0g1e.com'), null);
    assert.equal(classifyHostname('arnazon.com'), null);
    assert.equal(classifyHostname('rnicrosoft.com'), null);
});

test('classifyHostname caches per hostname', () => {
    resetLinkSafetyCache();
    classifyHostname('paypa1.com');
    classifyHostname('paypa1.com');
    // No assertion on internals beyond stability: a cached hit must
    // return the identical object (reference equality is cheap and
    // proves no recompute happened).
    const a = classifyHostname('paypa1.com');
    const b = classifyHostname('paypa1.com');
    assert.strictEqual(a, b);
});

// ---------- 2. linkifyHtml options ----------

test('linkifyHtml without options keeps the historical output exactly', () => {
    const html = linkifyHtml('see https://example.com/p. now');
    assert.equal(html.includes('chat-link-host'), false, 'no chip without the option');
    assert.equal(html.includes('data-action'), false, 'no confirmation attributes without the predicate');
    assert.match(html, /<a href="https:\/\/example\.com\/p" target="_blank" rel="noopener noreferrer" class="chat-link">https:\/\/example\.com\/p<\/a>\./);
});

test('linkifyHtml with hostChip emits the resolved hostname as a chip', () => {
    const html = linkifyHtml('https://example.com/deep/path', { hostChip: true });
    assert.match(html, /<span class="chat-link-host" dir="ltr">example\.com<\/span>/);
    // Chip carries no markup even if the URL looked weird (the
    // hostname comes from the parsed URL, escaped regardless).
    assert.equal(html.match(/chat-link-host/g).length, 1);
});

test('linkifyHtml flags suspicious hosts with the delegated confirmation attributes', () => {
    const html = linkifyHtml('https://paypa1.com/login', {
        hostChip: true,
        suspiciousHosts: (h) => classifyHostname(h) !== null,
    });
    assert.match(html, /data-action="chat-link-confirm"/);
    assert.match(html, /data-href="https:\/\/paypa1\.com\/login"/);
    assert.match(html, /data-host="paypa1\.com"/);
    assert.match(html, /class="chat-link chat-link-suspicious"/);
    // The plain link attributes stay — target/_blank semantics are
    // preserved for the confirmed-open path and for JS-disabled.
    assert.match(html, /target="_blank" rel="noopener noreferrer"/);
});

test('linkifyHtml chips the RESOLVED hostname, not the typed text', () => {
    // 'www.example.com' carries no scheme; resolveLinkHref completes
    // it to https:// — the chip must show what the browser will
    // actually visit.
    const html = linkifyHtml('www.example.com', { hostChip: true });
    // URL normalization appends the trailing slash.
    assert.match(html, /href="https:\/\/www\.example\.com\/"/);
    assert.match(html, /<span class="chat-link-host" dir="ltr">www\.example\.com<\/span>/);
});

// ---------- 3. the click flow ----------

function renderSuspicious(url, hostDiv = document.createElement('div')) {
    hostDiv.innerHTML = linkifyHtml(url, {
        hostChip: true,
        suspiciousHosts: (h) => classifyHostname(h) !== null,
    });
    document.body.appendChild(hostDiv);
    return hostDiv;
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test('a suspicious link click asks for confirmation and opens only on confirm', async () => {
    initLinkSafety();

    const host = renderSuspicious('https://paypa1.com/login');
    const link = host.querySelector('a.chat-link-suspicious');
    assert.ok(link);

    const event = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true });
    link.dispatchEvent(event);

    assert.equal(event.defaultPrevented, true, 'the click must not navigate before the answer');
    await tick();

    assert.equal(confirmCalls.length, 1, 'exactly one prompt');
    assert.match(confirmCalls[0].message, /similar to paypal\.com/);
    assert.match(confirmCalls[0].message, /https:\/\/paypa1\.com\/login/);
    assert.equal(confirmCalls[0].opts.title, 'Open external link?');
    assert.equal(openCalls.length, 0, 'nothing opens before the answer');

    // Answering with "open" releases exactly one isolated window.
    confirmResolve(true);
    await tick();
    assert.equal(openCalls.length, 1);
});

test('a cancelled prompt opens nothing', async () => {
    initLinkSafety();

    const host = renderSuspicious('https://paypa1.com/login');
    host.querySelector('a.chat-link-suspicious')
        .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await tick();

    assert.equal(confirmCalls.length, 1);
    confirmResolve(false);
    await tick();

    assert.equal(openCalls.length, 0, 'cancelling must not open the link');
});

test('a confirmed prompt opens in a new isolated tab', async () => {
    initLinkSafety();

    const host = renderSuspicious('https://paypa1.com/login');
    host.querySelector('a.chat-link-suspicious')
        .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    await tick();

    confirmResolve(true);
    await tick();

    assert.equal(openCalls.length, 1);
    assert.equal(openCalls[0].url, 'https://paypa1.com/login');
    assert.equal(openCalls[0].target, '_blank');
    assert.match(openCalls[0].features || '', /noopener/);
});

test('initLinkSafety is idempotent', () => {
    initLinkSafety();
    initLinkSafety();
    // No error and no duplicate registration: a second dispatch of
    // the same click must not prompt twice.
    const host = renderSuspicious('https://paypa1.com');
    host.querySelector('a.chat-link-suspicious')
        .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    assert.equal(confirmCalls.length, 1, 'the handler must run exactly once per click');
});