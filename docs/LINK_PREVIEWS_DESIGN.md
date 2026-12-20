# Link previews (R6.6, decision D3)

Roadmap item R6.6 (P3, L, F-020): opt-in link previews for URLs in DM and
group messages. Decision D3 is decided and binding: **trusted-domain
allowlist only, generated server-side through a hardened fetch proxy,
never arbitrary URL fetching, never recipient-side requests, opt-in per
user, and no compromise to E2EE or private data.** This document is the
design of record for the item; test references are named (file + test
title), and `tests/docs-claims.test.mjs` checks every citation still
resolves.

## 1. The constraint that shapes everything: the recipient must never fetch

A preview card is only safe if the recipient renders data the sender
already embedded — a recipient-side fetch would make every reader's
browser contact arbitrary third-party sites (tracking, fingerprinting,
and a privacy leak on every view). So the preview is built by the
*sender's* client, through the server's fetch proxy, and travels inside
the encrypted message. The server learns that a URL was fetched (metadata,
§6); the recipient learns nothing new and contacts nothing.

## 2. Where the preview lives: a plaintext marker, like the forward label

The preview rides as a **suffix marker inside the encrypted plaintext**,
following the forward-label precedent (`public/js/chat/forward-marker.js`):

- Marker: `⟦preview⟧` followed by a JSON object
  `{"u": "<url>", "t": "<title>", "d": "<description>"}` appended to the
  message text at send time.
- It adds no envelope field and no wire-format change. DM v3's flags byte
  is locked at 0 (`buildDmV3Payload` throws on non-zero flags), and group
  envelopes stay as they are; the marker is presentation data, not
  provenance — anyone can type it, and it asserts nothing about
  authenticity (the same honesty note the forward marker carries).
- Renderers strip the marker before display, search and copy, exactly
  like `splitForwardedText`. A malformed marker (unparseable JSON, wrong
  shape, or a `u` that is not the first URL in the text) is stripped
  silently and renders no card — never raw marker text, never a card for a
  URL the reader did not see.
- The card's `href` is the URL from the text itself, re-validated as
  http(s) at render time; the marker's `u` must match it verbatim. A
  crafted marker therefore cannot point the card at a different URL.

## 3. The server proxy (`POST /api/previews`)

Authenticated, rate-limited, body `{ url }`. Returns
`{ title, description, url }` or an error; the client treats every
non-2xx as "no preview" and sends the message unchanged.

Hardening (all enforced server-side, in `services/preview.service.js`):

- **Scheme**: `http:` / `https:` only.
- **Allowlist**: the hostname must match an entry of the operator
  allowlist (`PREVIEW_ALLOWLIST` env, comma-separated hostnames; default
  starter set in code: `wikipedia.org`, `github.com`, `youtube.com`,
  `en.wikipedia.org`-style subdomains included). Matching is on a dot
  boundary: `en.wikipedia.org` matches `wikipedia.org`, `notwikipedia.org`
  does not. Non-allowlisted hosts are refused before any fetch.
- **SSRF**: every hostname is resolved (all A/AAAA records); if *any*
  resolved address is private or reserved (RFC1918, loopback,
  link-local, CGNAT `100.64.0.0/10`, multicast, documentation, unspecified)
  the request is refused before fetching. The fetch is pinned to the
  validated resolution by the HTTP client, so DNS rebinding between
  check and fetch is not exploitable.
- **Redirects**: at most 3, and every hop is re-validated (scheme,
  allowlist, IP check) — a hop to a non-allowlisted or private host is
  refused.
- **Fetch bounds**: 5s timeout, 512 KB response cap, `Content-Type`
  must be `text/html` (or absent); anything else is refused.
- **Parsing**: `og:title`, then `<title>`; `og:description`, then
  `meta[name=description]`. HTML entities are decoded; tags are stripped;
  title capped at 200 chars, description at 300. **No image extraction**:
  `og:image` is deliberately ignored — a recipient-rendered image would
  make the recipient contact the site.
- No server-side cache: each request fetches fresh. The client caches
  per URL in memory only (session-scoped, D1).

## 4. Client behaviour

- Setting `wire-link-previews`, default **off** (opt-in). Getter/setter in
  `public/js/chat/link-preview.js`; a switch in the notifications
  settings section (same pattern as the notification toggles).
- On send (both composers' `buildTextBody`), when the setting is on:
  take the first URL in the text, ask the proxy, and append the marker
  on success. **Any failure — setting off, no URL, non-allowlisted host,
  proxy error, timeout — leaves the text untouched.** The send is never
  blocked or failed by preview fetching.
- Rendering: `splitPreviewMarker` alongside `splitForwardedText` in
  thread.js and dm.js; the card renders below the bubble (a title link,
  description, hostname). All fields escaped; `href` re-validated.
- Search indexes and copy use the marker-stripped text (as with the
  forward marker).

## 5. What deliberately does NOT change

- The DM and group envelopes, key material, AAD, signatures and the
  server's message storage: untouched. The marker is ciphertext to the
  server.
- No recipient-side requests of any kind, and no server-side cache.
- No image previews (deferred; §1).

## 6. Honest limits

- The server learns the sender fetched a preview for a URL (it never
  sees the message text, but the fetch itself is metadata).
- Title/description are whatever the target site declares; a hostile
  site can lie in its meta tags. The card is presentation, not a trust
  signal.
- Previews only appear for allowlisted domains; everything else renders
  as a plain link (R6.5's hostname chip still applies).
- A message sent with previews off never gains a preview retroactively.

## 7. Test plan

### Server (`tests/previews/preview.service.test.mjs`, injected resolver + fetch)

- allowlist: exact host, subdomain match, non-dot-boundary refusal,
  scheme refusal;
- SSRF: private/loopback/link-local/CGNAT resolution refused (any bad
  record refuses the whole host);
- redirects: hop to a non-allowlisted or private host refused;
- bounds: non-`text/html` content-type refused, oversize body refused,
  timeout surfaced as an error;
- parsing: `og:title` / `og:description` preferred, `<title>` /
  `meta description` fallbacks, entity decoding, length caps.

### Client (`tests/link-preview.test.mjs`)

- marker round-trip and split validation (marker `u` must match the
  first URL in the text; malformed markers stripped silently);
- `attachPreviewMarker` with a stubbed fetch: setting off ⇒ no fetch;
  failure ⇒ content unchanged; success ⇒ marker appended;
- card HTML: hostile title/description escaped, non-http(s) href dropped.

### Acceptance (`tests/ui/link-previews.playwright.mjs`)

- `/api/previews` intercepted with canned metadata: sending a message with
  an allowlisted URL renders the card on both clients; setting off ⇒
  plain text only; a marker whose `u` does not match the text renders no
  card.
- 390px phone viewport: the card does not overflow.

### Docs

- `docs/SECURITY_CLAIMS.md` paragraph + citations; checklist section;
  sw-manifest regen for the new module.

## 8. Phasing

1. **Server** — preview service + route + unit tests (no client change).
2. **Client** — marker module, `buildTextBody` wiring, rendering in
   thread.js/dm.js, setting + toggle, i18n, XSS inventory rows.
3. **Acceptance** — Playwright test, checklist, claims, full sweep.