# TLS pinning design (roadmap 10.1 - 10.4)

Status: roadmap 10.1 (stable key + admin fingerprints) and 10.2 (Electron
SPKI pinning, bundled mode only) are in the tree. 10.3 (connection
string / server identity screen) and 10.4 (claims pass) are not. Sections
marked **NOT YET BUILT** are design intent, not shipped behaviour.

## Current state (verified, not assumed)

Two deployment modes exist and they are not equivalent:

- **Domain mode**: Caddy obtains a certificate for a real hostname from a
  public CA (Let's Encrypt) automatically. Browsers and the Electron client
  validate it normally. Nothing in this document changes domain mode.
- **WireGuard-only mode**: no public CA can issue a certificate for a
  private IP, so the setup wizard issues a self-signed certificate. Browser
  users click through the one-time "not private" warning; Web Crypto
  (`crypto.subtle`) works because the page is still `https:`.

The Electron client has two modes:

- **Default (server-loaded) mode**: no certificate pinning. It installs no
  verify proc on `session.defaultSession`, has no `certificate-error`
  handler and no `--ignore-certificate-errors` switch, and ignores any
  stored pin. Self-signed servers are rejected by normal CA validation
  (`electron-client/tests/main-pinning-wiring.test.mjs`, "bundled: correct
  pin connects, is persisted, and pins only the server session" asserts the
  proc never lands on the default session; the live suite's control pair
  shows the refusal).
- **Bundled mode** (`--wire-bundled-client`): the client code is packaged
  out-of-band and the app talks to one server origin over a per-server
  session. Roadmap 10.2 adds SPKI pinning there, and only there. The pin is
  the SHA-256 of the DER SubjectPublicKeyInfo, so it survives certificate
  renewal for the same key. `electron-client/spike/test-q2-options.js` is an
  unshipped experiment that pinned a SHA-256 of the whole certificate DER;
  that breaks on every renewal, which is why the shipped design pins the
  SPKI instead.

Before 10.1, each `generateSelfSignedCert()` call created a **new RSA key
pair**, so re-running setup silently changed the server identity. Any pin -
the 10.2 pin, or an operator's manual fingerprint record - would break after
a re-run, a certificate renewal, or an IP change.

## Decision

1. **Pin the SPKI in the Electron client, only for self-signed servers**
   (roadmap 10.2). The pinned value is SHA-256 of the DER
   SubjectPublicKeyInfo. It stays identical when a certificate is renewed
   for the same key. The admin-facing forms are
   `sha256/<base64>` (pin string) and the grouped uppercase hex form.
2. **Domain mode gets no pin.** It keeps normal CA validation: the
   certificate is issued and renewed by Caddy/Let's Encrypt, and pinning it
   would turn an ordinary renewal into an outage requiring every client to
   be updated. Pin only the mode that has no CA.
3. **No private CA in this roadmap.** Running our own CA would require
   distributing and protecting a CA key (which can sign certificates for
   *any* hostname named in those certificates), installing the CA root into
   every device's trust store, and a revocation story. The single-server
   self-signed + pin design avoids all of that for the deployment mode that
   currently has no better option. This can be revisited if the project ever
   needs many servers.
4. **The pin is bound to the server origin the client connected to.** One
   pin belongs to one server identity (`scheme://host:port`). 10.2 does NOT
   have a trust-on-first-use screen: the fingerprint is supplied out-of-band
   by the admin and pasted into the connect screen. A pasted pin is only
   saved if it equals the SPKI the server actually presents. A changed SPKI
   is a blocking refusal, and the only way forward is pasting the new
   fingerprint the admin provided (10.3 adds a richer comparison screen).
5. **Never rotate the key automatically, anywhere.** Rotation is an explicit
   admin action (`npm run admin -- tls rotate --yes`), because it
   deliberately breaks every existing pin.

## Threat model (what a pin can and cannot do)

- **Default Electron client (server-loaded)**: the renderer loads the web
  client *from the server*. A malicious server (or MITM that the client
  accepts) can therefore serve different JavaScript, including code that
  exfiltrates keys it should never have - the same threat-model boundary as
  the browser client (`docs/SECURITY_CLAIMS.md`, "Threat-model boundary: a
  malicious server supplies the web client"). A certificate pin does **not**
  fix that: if the pinned server itself is malicious, it can still serve
  malicious code. What pinning fixes is the *unpinned MITM*: an attacker
  cannot present a different certificate/key for the same address without
  the client noticing, so the attacker cannot serve its own client code in
  place of the pinned one.
- **Bundled Electron client** (10.2 pinning exists; the remaining bundled
  parity work is roadmap 10.3/10.4): client code arrives out-of-band, so a
  malicious server cannot inject code. The remaining server-facing surface is
  the token, metadata and the login-credential material (including
  `authKey`, which is itself a login credential). A pin stops an attacker
  from impersonating the server to obtain those; it does not make a
  malicious server harmless, and it does not replace end-to-end encryption
  (E2EE protects message content from the server, a pin protects the client
  from a substituted server).
- Pinning does not protect a client whose own machine is compromised, and it
  does not protect against an attacker who has the server's private key
  (that is the same server identity).

## What roadmap 10.1 delivers (in this tree)

- **Stable key**: `generateSelfSignedCert()` reuses an existing readable
  `tls/key.pem` and never regenerates it implicitly. A current certificate
  whose SANs cover the requested IP, `127.0.0.1` and `localhost` and that
  was issued for that key is kept byte-for-byte untouched (running setup
  twice leaves both files identical). A missing/expired/SAN-mismatched
  certificate is re-issued for the **same key**, so the SPKI pin does not
  change. Signing uses the existing `selfsigned` dependency (v5.5.0,
  `keyPair` option) - no new dependency and no openssl shell-out in
  production code.
- **Loud failure, no silent regeneration**: an unreadable or invalid key, a
  key that does not match the certificate, or a missing key next to an
  existing certificate makes setup refuse with a recovery message and
  changes no file. The only way past a missing key is the explicit
  "start over" path (`tls rotate --yes`, which archives first).
- **Clock safety**: a certificate is not minted when the raw wall clock is
  earlier than `2026-01-01T00:00:00.000Z` (`TLS_CLOCK_FLOOR_ISO`), because
  that is an unset RTC, not a date. The operator is told to set the OS clock
  first; an explicit `--allow-bad-clock` (wizard: `TLS_ALLOW_BAD_CLOCK=1`)
  override exists for the rare deliberate case. `notBefore` is
  `TLS_CERT_NOT_BEFORE_MARGIN_DAYS` = 1 day in the past so a slightly-behind
  client clock does not see "not yet valid"; validity stays
  `TLS_CERT_VALIDITY_YEARS` = 10 years (browsers check dates; pins do not).
- **Two clearly labelled fingerprints** from `tlsSetup.spkiFingerprint()`
  and `tlsSetup.certFingerprint()`: the SPKI pin (stable, the 10.2 pin) and
  the certificate SHA-256 (what a browser dialog shows, changes on renewal).
- **Admin commands that need no server and no database**:
  `npm run admin -- tls fingerprint [--json]`,
  `npm run admin -- tls backup --to <dir> [--yes]`,
  `npm run admin -- tls rotate --yes [--ip <ip>] [--allow-bad-clock]`. Rotation archives the old
  key + certificate under `tls/archive/<timestamp>/` (key 0600, directory
  0700), mints a new key pair, prints both pins and warns that every pinned
  client must pin again and Caddy must be reloaded. Nothing is restarted
  automatically.
- **Setup wizard**: prints both fingerprints and a one-line explanation of
  which is which after generating or reusing a certificate. Domain mode
  prints nothing new and behaves exactly as before.
- There is **no general backup command for `tls/`** anywhere else:
  `database/backup.js` covers the database only. `tls backup` is the only
  TLS material backup path.

## What roadmap 10.2 delivers (in this tree)

### Scope: bundled mode only

- Pinning is active only in bundled mode (`--wire-bundled-client`).
- The default (server-loaded) client keeps strict, normal CA validation. It
  installs **no** certificate verify proc on `session.defaultSession`,
  ignores any stored pin, and shows no fingerprint field
  (`electron-client/tests/main-pinning-wiring.test.mjs`, "bundled: correct
  pin connects, is persisted, and pins only the server session"; live
  control pair in `electron-client/e2e/run-spki-pinning-test.js`).
- A self-signed server therefore works **only** in bundled mode with a pin.
  In default mode the connect screen explains that the standard client
  requires a public CA.

### Pin format and storage

- Pin string: `sha256/<44 base64 characters>` (`SPKI_PIN_PREFIX` in
  `electron-client/pin-decision.js`). This is exactly what
  `npm run admin -- tls fingerprint` prints.
- Store: `pins.json` (`PINS_FILE_NAME` in `electron-client/pin-store.js`) in
  the Electron `userData` directory, keyed by normalized server origin
  `scheme://host:port`, value
  `{ "spki": "sha256/...", "pinnedAt": "<ISO>", "source": "manual" }`.
- Writes are atomic (temp file + rename, mode `0644`). The file is strictly
  validated: invalid entries are dropped, and a corrupt or unreadable file
  means **no pins** (fail closed to normal verification), never "accept
  anything".
- Pins are **public data**, not secrets: they are a hash of a public key and
  are meant to be read out by the admin and pasted by users.
- Forgetting a saved server (`server:forget`) removes its pin as well.

### Enforcement

- Each bundled per-server session gets
  `ses.setCertificateVerifyProc(...)` (`electron-client/server-session.js`,
  `installCertificatePinning`). The decision itself is the pure, separately
  unit-tested `decidePin()` in `electron-client/pin-decision.js`:
  - hosted pin matches the presented leaf certificate's SPKI -> `0`
    (accept), even if Chromium flagged the certificate as expired,
    not-yet-valid, hostname-mismatched or unknown-issuer;
  - hosted pin differs -> `-2` (hard reject, no CA fallback);
  - no pin for the origin, or a different host on that session -> `-3`
    (Chromium's own verification result);
  - a malformed pin or unparseable certificate can never be accepted.
- Pins are enforced on everything the bundled window talks to the server:
  the window's `fetch`/XHR, socket.io over `wss`, media/voice requests
  (they all go through the window's per-server session), and the
  main-process probes (`testServerReachable` and the `/api/version` check)
  which pass the same session to `net.request`. The live suite asserts HTTP
  `200` **and** a socket.io namespace opening over `wss`, not just a loaded
  page.
- A pinned origin is enforced per **host** within its per-origin session:
  Electron's verification request exposes `hostname` but no port, so the
  port binding comes from the per-origin partition itself. Requests to a
  *different* host on the same session (e.g. an external media CDN or a
  second server) get Chromium's normal verification; they are never
  silently accepted. The live suite covers this with a second origin on
  `127.0.0.2`, which fails with `net::ERR_CERT_AUTHORITY_INVALID`.
- There is no `certificate-error` handler, no `--ignore-certificate-errors`
  switch, and no allow-all option anywhere in `electron-client/`
  (`electron-client/tests/no-certificate-bypass.test.mjs`, "no certificate
  bypass: electron-client source is clean" scans the package source).

### First pin, mismatch and re-pin (10.2 minimal UX)

- The connect screen has an optional **"Server fingerprint (SPKI pin, from
  the admin)"** field. If supplied and it matches the presented key, it is
  saved and the app connects.
- If the certificate fails normal validation and no pin is stored/supplied,
  the client refuses with a clear message telling the user to ask the admin
  for the server fingerprint. The error may show the presented fingerprint,
  but there is **no accept/continue button** of any kind.
- If a stored pin no longer matches (server re-keyed / rotated), the connect
  screen shows a blocking state titled "Server identity changed — do not
  enter your password", with the saved and presented fingerprints. The only
  way forward is pasting the new fingerprint from the admin; the client only
  saves it if it equals what the server actually presents.
- Getting the pin: on the server, run
  `npm run admin -- tls fingerprint` (or `--json`); give the SPKI value to
  the user.

### Certificate-verification cache and re-pin safety

Chromium's network service caches certificate verification results, and
Electron exposes no API to clear that cache (`ses.clearCache()` is the HTTP
cache; `ses.closeAllConnections()` only closes sockets). 10.2 therefore binds
each per-server session (partition) to the SPKI pin in force
(`partitionForOrigin()` in `electron-client/server-session.js`):

- no pin -> the stable per-server partition;
- pin A -> `<partition>:p<hash(A)>`; pin B -> a different partition.

After a re-pin or a forget, the next connection uses a fresh session with an
empty verification cache, so a cached accept or reject for the old key can
never leak into the new trust state. The old partition's sockets are also
closed by `resetCertificateTrustForSession()`. The live acceptance suite
proves this end to end: a server is restarted with a new key on the same
origin, the old key is rejected (startup shows the blocking screen with both
pins), forgetting removes the pin, and only the pasted new pin connects.

### Acceptance tests (not part of `npm test`)

`electron-client/e2e/run-spki-pinning-test.js` runs real Electron under
`xvfb-run -a` against local HTTPS + socket.io servers with generated
certificates (same key for valid/expired/not-yet-valid/wrong-IP, a second
key for the mismatch case), and covers:

- correct key accepted: HTTP `200` and socket.io namespace open over `wss`;
- correct key with an expired, not-yet-valid or wrong-IP certificate
  accepted (the pin decides, not the dates/name);
- different key: blocking state with both pins, no accept control, re-pin by
  pasting the presented pin;
- self-signed with no pin: refused, nothing saved;
- control pair: the same server connects in bundled mode with the pin and is
  refused in default mode even with the pin file present
  (`net::ERR_CERT_AUTHORITY_INVALID`);
- an unpinned second origin on the pinned session's session gets normal
  Chromium verification;
- restart/cache proof after a server key change, including forget removing
  the pin.

Run: `cd electron-client && npm run test:e2e:pinning`. Last run: 2026-12-14
on Electron 45.4.1 (real Electron under xvfb), 43/43 checks passed. This is
an acceptance suite, not a deterministic unit test: it is cited as
acceptance evidence only, with the Electron version and date above.

## Roadmap after 10.2

- **10.3 Connection string / server identity** - **NOT YET BUILT**. Planned:
  share a server connection string and add a richer fingerprint comparison
  screen on top of the 10.2 blocking state.
- **10.4 Claims and documentation for the pinned client** - **NOT YET
  BUILT**. `docs/SECURITY_CLAIMS.md` gets the bundled-mode pinning claims in
  10.4; the 10.2 evidence above is acceptance-test evidence with the
  caveats stated.

## Open items (to be verified, not assumed)

- Whether Caddy rotates the key on certificate renewal in **domain mode**
  (this matters only if domain mode is ever pinned; it is not pinned now).
  Verify against Caddy's documented storage layout before relying on it.
- iOS certificate lifetime limits (Apple's maximum accepted certificate
  validity for publicly trusted certificates, and how it interacts with the
  self-signed certificate users click through in mobile browsers). Verify
  against current Apple documentation before any mobile guidance is
  written; no claim is made here.

## Related

- `utils/tlsSetup.js` - implementation and exact constants.
- `docs/CLOCK_MODEL.md` - how the certificate clock floor ties into the
  server clock model.
- `electron-client/pin-decision.js` - pure pin format/decision logic.
- `electron-client/pin-store.js` - `pins.json` store (atomic, validated).
- `electron-client/server-session.js` - per-server sessions, verify proc
  installation, pin-bound partitions.
- `GUIDE.md` - what browser and bundled desktop users see.
