// services/preview.service.js
//
// Link-preview fetch proxy (roadmap R6.6, decision D3,
// docs/LINK_PREVIEWS_DESIGN.md). The sender's client asks the server
// for title/description of an allowlisted URL so the recipient never
// fetches anything itself. Everything here is defense in depth:
//
//   - scheme + allowlist gate (exact host or dot-boundary subdomain)
//   - SSRF: every resolved address is checked for private/reserved
//     ranges and the HTTP client is pinned to a validated address
//     through a custom lookup, so a check-then-fetch race cannot reach
//     an internal address
//   - redirects are followed manually, re-validated per hop
//   - 5s timeout, 512 KB body cap, text/html content-type gate
//
// Text-only metadata: no image extraction (a recipient-rendered image
// would make the recipient contact the site). All validation failures
// throw PreviewError with a stable `code`; the route maps every failure
// to the same generic 400 so probing learns nothing.

const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns').promises;

const MAX_REDIRECTS = 3;
const MAX_BYTES = 512 * 1024;
const TIMEOUT_MS = 5000;
const MAX_TITLE = 200;
const MAX_DESCRIPTION = 300;

class PreviewError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// Starter allowlist (operator-overridable via PREVIEW_ALLOWLIST,
// comma-separated hostnames). Dot-boundary matching: 'en.wikipedia.org'
// matches 'wikipedia.org'; 'notwikipedia.org' does not.
const DEFAULT_ALLOWLIST = ['wikipedia.org', 'github.com', 'youtube.com', 'example.com'];

function getAllowlist() {
  const raw = process.env.PREVIEW_ALLOWLIST;
  if (raw && raw.trim()) {
    return raw.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  }
  return [...DEFAULT_ALLOWLIST];
}

function isAllowlisted(hostname, allowlist) {
  const host = String(hostname || '').toLowerCase();
  if (!host) return false;
  return allowlist.some((entry) => host === entry || host.endsWith(`.${entry}`));
}

/** IPv4 ranges that must never be fetched: private, loopback, link-local,
 *  CGNAT, multicast, documentation and unspecified. */
function isPrivateIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return true;
  const [a, b] = parts;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 192 && b === 0 && parts[2] === 0) return true; // IANA special registry
  if (a === 192 && b === 88) return true; // benchmarking
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && parts[2] === 100) return true; // documentation
  if (a === 203 && b === 0 && parts[2] === 113) return true; // documentation
  if (a === 224 || a === 240) return true; // multicast / reserved
  if (a === 255) return true;
  return false;
}

/** IPv6: loopback, unspecified, link-local (fe80::/10), unique-local,
 *  documentation, multicast, and IPv4-mapped addresses judged as v4. */
function isPrivateIpv6(ip) {
  const lower = ip.toLowerCase();
  if (lower === '::1' || lower === '::') return true;
  const firstGroup = parseInt(lower.split(':')[0] || '0', 16);
  if (firstGroup >= 0xfe80 && firstGroup <= 0xfebf) return true; // link-local
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // unique-local
  if (lower.startsWith('2001:db8')) return true; // documentation
  if (lower.startsWith('ff')) return true; // multicast
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (mapped) return isPrivateIpv4(mapped[1]);
  return false;
}

function isPrivateAddress(address, family) {
  if (family === 6 || address.includes(':')) return isPrivateIpv6(address);
  return isPrivateIpv4(address);
}

/**
 * The custom `lookup` handed to http/https: resolves every address and
 * refuses the host when ANY address is private/reserved. The caller
 * connects to exactly the validated first address (pinning), so the
 * check cannot be raced by a rebinding DNS answer.
 */
async function resolveHost(hostname, resolveImpl) {
  let addresses;
  try {
    addresses = await resolveImpl(hostname);
  } catch {
    throw new PreviewError('unresolvable', 'Host did not resolve');
  }
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new PreviewError('unresolvable', 'Host did not resolve');
  }
  for (const { address, family } of addresses) {
    if (isPrivateAddress(address, family)) {
      throw new PreviewError('private-address', 'Host resolves to a private address');
    }
  }
  return addresses;
}

function makeLookup(resolveImpl) {
  return (hostname, _options, callback) => {
    resolveHost(hostname, resolveImpl)
      .then((addresses) => {
        const first = addresses[0];
        callback(null, first.address, first.family || (first.address.includes(':') ? 6 : 4));
      })
      .catch((err) => callback(err instanceof PreviewError ? err : new PreviewError('unresolvable', 'Host did not resolve')));
  };
}

/**
 * One HTTP(S) request with a pinned lookup. Returns
 * { status, headers, body: Buffer } or throws PreviewError. Follows no
 * redirects (the service loop re-validates each hop).
 */
function nodeHttpTransport(urlObj, lookup, { maxBytes = MAX_BYTES, timeoutMs = TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const lib = urlObj.protocol === 'https:' ? https : http;
    const req = lib.request({
      protocol: urlObj.protocol,
      hostname: urlObj.hostname,
      port: urlObj.port || (urlObj.protocol === 'https:' ? 443 : 80),
      path: `${urlObj.pathname}${urlObj.search}`,
      method: 'GET',
      lookup,
      headers: {
        'User-Agent': 'WireBot/1.0 (link preview)',
        Accept: 'text/html, application/xhtml+xml',
      },
    }, (res) => {
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          req.destroy();
          reject(new PreviewError('too-large', 'Response exceeded the size cap'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    const timer = setTimeout(() => {
      req.destroy();
      reject(new PreviewError('timeout', 'Fetch timed out'));
    }, timeoutMs);
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err instanceof PreviewError ? err : new PreviewError('fetch-failed', 'Fetch failed'));
    });
    req.on('close', () => clearTimeout(timer));
    req.end();
  });
}

function decodeEntities(text) {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

function cleanField(value, max) {
  const text = decodeEntities(String(value || ''))
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text ? text.slice(0, max) : null;
}

function metaContent(html, attr) {
  const esc = attr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // name/property first, content after
  const re = new RegExp(
    `<meta[^>]+(?:property|name)=["']${esc}["'][^>]*content=["']([^"']*)`,
    'i'
  );
  const m = re.exec(html);
  if (m) return m[1];
  // content before name/property
  const re2 = new RegExp(
    `<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${esc}["']`,
    'i'
  );
  return re2.exec(html)?.[1] || null;
}

/** Extracts { title, description } from an HTML document, or nulls. */
function extractMetadata(html) {
  const title =
    cleanField(metaContent(html, 'og:title') || html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1], MAX_TITLE);
  const description =
    cleanField(metaContent(html, 'og:description') || metaContent(html, 'description'), MAX_DESCRIPTION);
  return { title, description };
}

/**
 * Fetches preview metadata for `rawUrl`. Throws PreviewError on every
 * refusal; never returns partial data.
 *
 * @param {string} rawUrl
 * @param {object} [deps] injected for tests: allowlist, resolveImpl
 *   (hostname => Promise<[{address, family}]>), transport
 *   ((urlObj, lookup) => Promise<{status, headers, body}>)
 */
async function fetchPreview(rawUrl, deps = {}) {
  const allowlist = deps.allowlist || getAllowlist();
  const resolveImpl = deps.resolveImpl || ((hostname) => dns.lookup(hostname, { all: true, verbatim: true }));
  const transport = deps.transport || nodeHttpTransport;

  let current = null;
  try {
    current = new URL(String(rawUrl || ''));
  } catch {
    throw new PreviewError('bad-url', 'Invalid URL');
  }

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (current.protocol !== 'http:' && current.protocol !== 'https:') {
      throw new PreviewError('bad-scheme', 'Only http(s) URLs are previewed');
    }
    if (!isAllowlisted(current.hostname, allowlist)) {
      throw new PreviewError('not-allowlisted', 'Host is not on the preview allowlist');
    }

    // SSRF gate (per hop): refuse before any connection when any
    // resolved address is private/reserved. The transport additionally
    // pins the connection to a validated address via makeLookup.
    await resolveHost(current.hostname, resolveImpl);

    const lookup = makeLookup(resolveImpl);
    let res;
    try {
      res = await transport(current, lookup);
    } catch (e) {
      if (e instanceof PreviewError) throw e;
      throw new PreviewError('fetch-failed', 'Fetch failed');
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.location;
      if (!location) throw new PreviewError('fetch-failed', 'Redirect without location');
      try {
        current = new URL(location, current);
      } catch {
        throw new PreviewError('bad-url', 'Invalid redirect target');
      }
      continue;
    }
    if (res.status < 200 || res.status >= 300) {
      throw new PreviewError('fetch-failed', `Upstream status ${res.status}`);
    }
    const contentType = String(res.headers?.['content-type'] || '');
    if (contentType && !/^text\/html\b/i.test(contentType)) {
      throw new PreviewError('bad-content-type', 'Response is not HTML');
    }

    const meta = extractMetadata(res.body.toString('utf8'));
    return { url: current.toString(), title: meta.title, description: meta.description };
  }
  throw new PreviewError('too-many-redirects', 'Too many redirects');
}

module.exports = {
  PreviewError,
  getAllowlist,
  isAllowlisted,
  isPrivateAddress,
  extractMetadata,
  fetchPreview,
  DEFAULT_ALLOWLIST,
  MAX_BYTES,
  TIMEOUT_MS,
};
