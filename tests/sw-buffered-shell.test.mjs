// tests/sw-buffered-shell.test.mjs
//
// Roadmap 14.5: public/sw.js fromShell() answers a shell cache hit with a
// buffered, newly constructed Response instead of returning the cached
// Response object directly. That avoids the streaming-response path that can
// end as net::ERR_ABORTED under Chromium bug 587018903 (see
// docs/KNOWN_ISSUES.md and docs/TEST_BASELINE_2026-12.md).
//
// What is checked (builtins only; no node_modules, no browser):
//   1. navigation and manifest-file cache hits keep the exact body bytes, status
//      and headers (Content-Type, CSP and the rest);
//   2. a cache hit consumes the matched cached Response and returns a different
//      Response object, so reverting to `return cached` fails;
//   3. a cache miss still calls fetch(request), and query-string or non-shell
//      URLs are still left to the network.
//
// The real public/sw.js is executed in a node:vm with cache, fetch and event
// stubs, like tests/sw-manifest.test.mjs. The browser-side abort itself is
// reproduced with a forced service-worker GC in the roadmap 14.5 evidence
// recorded in docs/TEST_BASELINE_2026-12.md; this file pins the worker's half
// of the contract.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const ORIGIN = 'https://wire.test';
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:";

function readShellManifest() {
    const ctx = {};
    ctx.self = ctx;
    vm.runInNewContext(fs.readFileSync(path.join(PUBLIC, 'sw-manifest.js'), 'utf8'), ctx);
    return JSON.parse(JSON.stringify(ctx.WIRE_SHELL));
}

const MANIFEST = readShellManifest();
const SHELL_CACHE = `wire-shell-${MANIFEST.version}`;

/** A plain GET request object; Node's Request rejects mode: 'navigate'. */
function requestFor(url, mode = 'cors') {
    return { url, method: 'GET', mode, headers: new Headers() };
}

function headerMap(headers) {
    return Object.fromEntries([...headers.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

/**
 * Evaluate the REAL public/sw.js fetch handler in a VM. The fake CacheStorage
 * holds Response objects in a plain Map; cache.match() returns the seeded object
 * itself so a test can see whether fromShell() consumed it.
 */
function createSwFetchHarness() {
    const cacheStore = new Map();
    const listeners = {};
    const fetched = [];
    let networkResponseBody = 'from-network';
    let networkResponseHeaders = { 'Content-Type': 'text/plain' };

    const caches = {
        open: async (name) => {
            if (!cacheStore.has(name)) cacheStore.set(name, new Map());
            const entries = cacheStore.get(name);
            return {
                match: async (url) => entries.get(url),
                put: async (url, response) => { entries.set(url, response); },
            };
        },
        keys: async () => [...cacheStore.keys()],
        delete: async (name) => cacheStore.delete(name),
    };

    const fetch = async (request) => {
        fetched.push(request);
        return new Response(networkResponseBody, { status: 200, headers: networkResponseHeaders });
    };

    const sandbox = {
        console: { log() {}, warn() {}, error() {} },
        crypto: globalThis.crypto,
        URL,
        URLSearchParams,
        Request,
        Response,
        Headers,
        ReadableStream,
        TextEncoder,
        TextDecoder,
        atob: globalThis.atob,
        btoa: globalThis.btoa,
        setTimeout,
        clearTimeout,
        caches,
        fetch,
        importScripts: (p) => {
            vm.runInContext(fs.readFileSync(path.join(PUBLIC, p), 'utf8'), sandbox, { filename: p });
        },
        addEventListener: (type, fn) => { listeners[type] = fn; },
        skipWaiting: async () => {},
        clients: { claim: async () => {} },
        location: { origin: ORIGIN, href: `${ORIGIN}/sw.js` },
    };
    sandbox.self = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(PUBLIC, 'sw.js'), 'utf8'), sandbox, { filename: 'sw.js' });

    return {
        fetched,
        cacheStore,
        listeners,
        seed(url, response) {
            if (!cacheStore.has(SHELL_CACHE)) cacheStore.set(SHELL_CACHE, new Map());
            cacheStore.get(SHELL_CACHE).set(url, response);
        },
        setNetworkResponse(body, headers = {}) {
            networkResponseBody = body;
            networkResponseHeaders = headers;
        },
        dispatch(request) {
            let responded = false;
            let responsePromise = null;
            listeners.fetch({
                request,
                respondWith(promise) {
                    responded = true;
                    responsePromise = Promise.resolve(promise);
                },
            });
            return { responded, responsePromise };
        },
    };
}

function seedCached(harness, url, bytes, headers, { status = 200, statusText = 'OK' } = {}) {
    const cached = new Response(bytes, { status, statusText, headers });
    harness.seed(url, cached);
    return cached;
}

// ---------------------------------------------------------------------------------------- 1
test('SW-B1: cached shell navigation and shell-file responses keep body bytes, status and headers', async () => {
    const cases = [
        {
            label: 'navigation /',
            cacheUrl: '/index.html',
            request: requestFor(`${ORIGIN}/`, 'navigate'),
            file: 'index.html',
            contentType: 'text/html; charset=utf-8',
        },
        {
            label: 'manifest shell file',
            cacheUrl: '/js/core/app.js',
            request: requestFor(`${ORIGIN}/js/core/app.js`),
            file: 'js/core/app.js',
            contentType: 'text/javascript; charset=utf-8',
        },
    ];

    for (const c of cases) {
        const harness = createSwFetchHarness();
        const bytes = fs.readFileSync(path.join(PUBLIC, c.file));
        const headers = {
            'Content-Type': c.contentType,
            'Content-Security-Policy': CSP,
            'Cache-Control': 'no-cache',
            'X-Content-Type-Options': 'nosniff',
        };
        const cached = seedCached(harness, c.cacheUrl, bytes, headers);

        const { responded, responsePromise } = harness.dispatch(c.request);
        assert.equal(responded, true, `${c.label}: should be answered by the service worker`);
        const response = await responsePromise;

        assert.equal(response.status, 200, `${c.label}: status`);
        assert.equal(response.statusText, 'OK', `${c.label}: statusText`);
        assert.equal(response.headers.get('content-type'), c.contentType, `${c.label}: Content-Type`);
        assert.equal(response.headers.get('content-security-policy'), CSP, `${c.label}: CSP`);
        assert.deepEqual(headerMap(response.headers), headerMap(new Headers(headers)), `${c.label}: all headers`);

        assert.notEqual(response, cached, `${c.label}: must not hand back the cached Response object`);
        assert.equal(cached.bodyUsed, true, `${c.label}: cached body must be read into a buffer`);
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes, `${c.label}: body bytes`);
        assert.equal(harness.fetched.length, 0, `${c.label}: a cache hit must not touch the network`);
    }
});

// ---------------------------------------------------------------------------------------- 2
test('SW-B2: buffered shell responses preserve non-UTF-8 body bytes', async () => {
    const harness = createSwFetchHarness();
    // Bytes that would be changed by a text round-trip, and cover all 256 byte values.
    const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    const headers = {
        'Content-Type': 'application/octet-stream',
        'Content-Security-Policy': CSP,
    };
    const cached = seedCached(harness, '/js/core/app.js', bytes, headers);

    const { responded, responsePromise } = harness.dispatch(requestFor(`${ORIGIN}/js/core/app.js`));
    assert.equal(responded, true);
    const response = await responsePromise;

    assert.notEqual(response, cached);
    assert.equal(cached.bodyUsed, true);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes, 'raw bytes must survive the buffer step');
    assert.equal(response.headers.get('content-type'), 'application/octet-stream');
    assert.equal(response.headers.get('content-security-policy'), CSP);
});

// ---------------------------------------------------------------------------------------- 3
test('SW-B3: cache misses, query-string URLs and non-shell URLs keep their existing behaviour', async () => {
    // Cache miss: navigation falls through to fetch(request) and returns that response.
    const missHarness = createSwFetchHarness();
    missHarness.setNetworkResponse('network shell', { 'Content-Type': 'text/html; charset=utf-8' });
    const missRequest = requestFor(`${ORIGIN}/`, 'navigate');
    const miss = missHarness.dispatch(missRequest);
    assert.equal(miss.responded, true);
    const missResponse = await miss.responsePromise;
    assert.equal(missHarness.fetched.length, 1);
    assert.equal(missHarness.fetched[0], missRequest);
    assert.equal(missResponse.status, 200);
    assert.equal(await missResponse.text(), 'network shell');

    // Query-string URLs are deliberately not shell-cached and not intercepted.
    const queryHarness = createSwFetchHarness();
    seedCached(queryHarness, '/js/core/app.js', Buffer.from('cached'), { 'Content-Type': 'text/javascript' });
    const query = queryHarness.dispatch(requestFor(`${ORIGIN}/js/core/app.js?v=1`));
    assert.equal(query.responded, false, 'query-string URLs must bypass the shell cache');
    assert.equal(queryHarness.fetched.length, 0);

    // Same-origin paths outside the manifest are left to the network.
    const other = queryHarness.dispatch(requestFor(`${ORIGIN}/api/version`));
    assert.equal(other.responded, false, 'non-shell same-origin paths must not be intercepted');
    assert.equal(queryHarness.fetched.length, 0);
});
