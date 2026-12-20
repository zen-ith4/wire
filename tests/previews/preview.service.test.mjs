// tests/previews/preview.service.test.mjs
//
// R6.6: the hardened fetch proxy behind POST /api/previews. The
// resolver and transport are injected, so these tests never touch the
// network: allowlist shape, SSRF private-address refusal (including the
// any-bad-record rule), per-hop redirect re-validation, content-type
// and size gates, and meta parsing.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '../..');
const svc = require(path.join(ROOT, 'services/preview.service.js'));

const ALLOW = ['wikipedia.org', 'github.com'];

// A resolver returning one public address for everything, unless told
// otherwise by `addressesByHost`.
function resolverFor(addressesByHost = {}) {
  return async (hostname) => addressesByHost[hostname] || [{ address: '93.184.216.34', family: 4 }];
}

// A transport that answers from a map keyed by URL, or a 404.
function transportFor(responses = {}) {
  return async (urlObj) => {
    const hit = responses[urlObj.toString()];
    if (!hit) return { status: 404, headers: {}, body: Buffer.from('') };
    return hit;
  };
}

const HTML = (body) => ({
  status: 200,
  headers: { 'content-type': 'text/html; charset=utf-8' },
  body: Buffer.from(body),
});

test('allowlist: exact host and subdomains match; lookalikes do not', () => {
  assert.equal(svc.isAllowlisted('wikipedia.org', ALLOW), true);
  assert.equal(svc.isAllowlisted('en.wikipedia.org', ALLOW), true);
  assert.equal(svc.isAllowlisted('notwikipedia.org', ALLOW), false);
  assert.equal(svc.isAllowlisted('wikipedia.org.evil.com', ALLOW), false);
  assert.equal(svc.isAllowlisted('github.com', ALLOW), true);
  assert.equal(svc.isAllowlisted('example.com', ALLOW), false);
  assert.equal(svc.isAllowlisted('', ALLOW), false);
});

test('private addresses: v4 private/loopback/link-local/CGNAT refused', () => {
  for (const ip of ['10.0.0.1', '127.0.0.1', '192.168.1.1', '172.16.0.5', '169.254.1.1', '100.64.0.1', '0.0.0.0', '192.0.0.1', '198.51.100.1']) {
    assert.equal(svc.isPrivateAddress(ip, 4), true, ip);
  }
  for (const ip of ['93.184.216.34', '8.8.8.8', '172.32.0.1', '100.128.0.1']) {
    assert.equal(svc.isPrivateAddress(ip, 4), false, ip);
  }
});

test('private addresses: v6 loopback/link-local/unique-local/documentation/mapped', () => {
  for (const ip of ['::1', '::', 'fe80::1', 'fd00::1', 'fc00::1', '2001:db8::1', 'ff02::1', '::ffff:127.0.0.1']) {
    assert.equal(svc.isPrivateAddress(ip, 6), true, ip);
  }
  assert.equal(svc.isPrivateAddress('2606:4700:4700::1111', 6), false);
});

test('fetchPreview: non-allowlisted and non-http URLs are refused before any fetch', async () => {
  let called = false;
  const transport = async () => { called = true; return HTML('x'); };
  await assert.rejects(
    () => svc.fetchPreview('https://evil.example/x', { allowlist: ALLOW, resolveImpl: resolverFor(), transport }),
    (e) => e instanceof svc.PreviewError && e.code === 'not-allowlisted'
  );
  await assert.rejects(
    () => svc.fetchPreview('ftp://wikipedia.org/x', { allowlist: ALLOW, resolveImpl: resolverFor(), transport }),
    (e) => e instanceof svc.PreviewError && e.code === 'bad-scheme'
  );
  assert.equal(called, false, 'no fetch may happen for refused URLs');
});

test('fetchPreview: a host resolving to ANY private address is refused', async () => {
  const resolveImpl = resolverFor({
    'en.wikipedia.org': [
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.9', family: 4 },
    ],
  });
  await assert.rejects(
    () => svc.fetchPreview('https://en.wikipedia.org/wiki/X', { allowlist: ALLOW, resolveImpl, transport: transportFor() }),
    (e) => e instanceof svc.PreviewError && e.code === 'private-address'
  );
});

test('fetchPreview: redirects are followed and re-validated per hop', async () => {
  const transport = transportFor({
    'https://wikipedia.org/': { status: 302, headers: { location: 'https://en.wikipedia.org/wiki/X' }, body: Buffer.from('') },
    'https://en.wikipedia.org/wiki/X': HTML('<title>X</title>'),
  });
  const out = await svc.fetchPreview('https://wikipedia.org/', { allowlist: ALLOW, resolveImpl: resolverFor(), transport });
  assert.equal(out.title, 'X');
  assert.equal(out.url, 'https://en.wikipedia.org/wiki/X');

  const evilTransport = transportFor({
    'https://wikipedia.org/': { status: 302, headers: { location: 'https://evil.example/x' }, body: Buffer.from('') },
  });
  await assert.rejects(
    () => svc.fetchPreview('https://wikipedia.org/', { allowlist: ALLOW, resolveImpl: resolverFor(), transport: evilTransport }),
    (e) => e instanceof svc.PreviewError && e.code === 'not-allowlisted'
  );
});

test('fetchPreview: content-type and upstream status gates', async () => {
  const jsonTransport = transportFor({ 'https://wikipedia.org/x': { status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{}') } });
  await assert.rejects(
    () => svc.fetchPreview('https://wikipedia.org/x', { allowlist: ALLOW, resolveImpl: resolverFor(), transport: jsonTransport }),
    (e) => e instanceof svc.PreviewError && e.code === 'bad-content-type'
  );
  const errTransport = transportFor({ 'https://wikipedia.org/x': { status: 500, headers: {}, body: Buffer.from('') } });
  await assert.rejects(
    () => svc.fetchPreview('https://wikipedia.org/x', { allowlist: ALLOW, resolveImpl: resolverFor(), transport: errTransport }),
    (e) => e instanceof svc.PreviewError && e.code === 'fetch-failed'
  );
});

test('extractMetadata: og:title/description preferred, <title> and meta fallbacks', () => {
  const og = svc.extractMetadata(
    '<html><head><meta property="og:title" content="OG &amp; Title"><meta property="og:description" content="OG desc"></head></html>'
  );
  assert.deepEqual(og, { title: 'OG & Title', description: 'OG desc' });

  const fallback = svc.extractMetadata(
    '<html><head><title>Plain Title</title><meta name="description" content="Plain desc"></head></html>'
  );
  assert.deepEqual(fallback, { title: 'Plain Title', description: 'Plain desc' });

  const none = svc.extractMetadata('<html><head></head></html>');
  assert.deepEqual(none, { title: null, description: null });
});

test('extractMetadata: caps lengths and strips tags/entities', () => {
  const long = 'x'.repeat(400);
  const meta = svc.extractMetadata(`<meta property="og:title" content="${long}"><meta property="og:description" content="<b>${long}</b>">`);
  assert.equal(meta.title.length, 200);
  assert.equal(meta.description.length, 300);
});
