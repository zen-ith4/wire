# TLS pinning design (roadmap 10.1 - 10.4)

Status by stage (all implemented; roadmap 10.4 changed no behaviour):

- **10.1 implemented** — stable self-signed key, two labelled fingerprints,
  `tls fingerprint` / `tls backup` / `tls rotate` admin commands, clock
  floor. See "What roadmap 10.1 delivers".
- **10.2 implemented** — SPKI pinning in the bundled Electron client only,
  throwaway-session probe, stable per-origin partition, one restart per pin
  change. See "What roadmap 10.2 delivers".
- **10.3 implemented** — connection string (address + pin + optional invite),
  readable fingerprints, TOFU fallback bound to the displayed key,
  `PIN_NOT_NEEDED` for CA-valid servers, forget vs forget-and-erase,
  AppImage-safe relaunch. See "What roadmap 10.3 delivers".
- **10.4 implemented (docs only)** — this document states behaviour as
  shipped, `docs/SECURITY_CLAIMS.md` carries the named-test claims, and
  `GUIDE.md` describes the warning per deployment mode/client. No behaviour,
  wire-format, crypto or schema change.

Anything below that reads as a future plan is labelled as such where it
survives; the code is authoritative where the two ever disagree.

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
   fingerprint the admin provided. 10.3 adds a readable comparison form and a
   first-contact fallback that is bound to the displayed key (see below).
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
- **Bundled Electron client** (SPKI pinning implemented in 10.2, connection
  strings/TOFU/erase added in 10.3): client code arrives out-of-band, so a
  malicious server cannot inject code. The remaining server-facing surface is
  the token, metadata and the login-credential material (including
  `authKey`, which is itself a login credential). A pin stops an attacker
  from impersonating the server to obtain those; it does not make a
  malicious server harmless, and it does not replace end-to-end encryption
  (E2EE protects DM content, and group ciphertext at rest, from the server;
  for groups, membership is decided by the server and group confidentiality
  against an active server is not guaranteed — `docs/SECURITY_CLAIMS.md`; a
  pin protects the client from a substituted server).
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
  pin connects (after one restart), is persisted, and probes on a
  throwaway session" and "default: a stored pin is ignored (strict CA
  validation)"; live control pair in
  `electron-client/e2e/run-spki-pinning-test.js`).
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
- Each server origin has exactly ONE stable per-origin partition
  (`partitionNameForServer()` in `electron-client/server-session.js`),
  independent of its pin. A pin change never selects a different partition,
  so the origin's localStorage, IndexedDB (peer-trust pins, account KDF
  parameters, group sender keys, device keys, message history) and cookies
  stay in place.
- Forgetting a saved server (`server:forget`) removes its pin and saved
  server URL, and restarts once so no cached certificate decision outlives
  the removed pin. The origin's partition storage is deliberately **kept,
  never wiped and never orphaned**: re-adding the same origin reuses the
  same stable partition. This is covered live by
  `electron-client/e2e/run-spki-pinning-test.js` ("forget: stored data is
  kept in its stable partition (not orphaned)" and "forget: re-adding the
  same origin reuses the kept data").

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

### First pin, mismatch and re-pin (10.2 UX, superseded by 10.3)

> The separate "Server fingerprint" field described here was replaced in
> 10.3 by the single connection-string input (see "Electron connect screen"
> under 10.3). The mechanics below — probe before storing, blocking mismatch
> state, one restart — are unchanged; only the input surface moved.

- The connect screen has an optional **"Server fingerprint (SPKI pin, from
  the admin)"** field. A supplied pin is first checked on a throwaway
  non-persistent session; only if that session actually sees the same SPKI
  is the pin saved. Saving a first/changed/removed pin restarts the app once
  to apply it (see below), and the UI says so in one line.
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
cache; `ses.closeAllConnections()` only closes sockets). Two mechanisms make
a pin change safe without ever moving per-origin storage
(`electron-client/server-session.js`):

1. **Probe on a throwaway session.** A supplied/changed pin is never applied
   directly to the real per-server session. Instead a fresh, non-persistent
   session (random `wire-pin-probe:` name, no `persist:` prefix, so it has no
   storage of its own) is created for the attempt, the candidate pin is
   installed on it, and the server is probed through it. The pin is stored
   only if that probe sees the candidate SPKI (`createPinProbeSession()` and
   the `server:connect` probe in `electron-client/main.js`). A wrong pasted
   pin therefore cannot touch the stored pin, the saved server URL, the real
   session's cache or the origin's data; the throwaway session is reverted,
   its connections closed and its storage cleared.
2. **Restart after the pin actually changes.** Saving a first pin,
   re-pinning, or forgetting a server schedules one `app.relaunch()` with the
   identical command line (the same bundled-mode/user-data/remote-debugging
   arguments) followed by `app.exit(0)`. A new Electron process has a new
   network service and therefore an empty certificate-verification cache;
   the relaunched app auto-connects with the saved pin. The UI states that
   the app restarts once.

Observed on Electron 45.4.1 (live acceptance run 2026-12-14): Chromium's
certificate-verification cache does **not** survive the process restart. A
key that was accepted by the previous process is refused after a restart once
the saved pin changed ("cache: the OLD key is rejected after re-pinning to the
new key (cache flush proven)"), while the same process could not be relied on
to forget it — which is exactly why the restart is the guarantee rather than
`ses.closeAllConnections()`. The partition is never chosen by the pin, so a
pin change cannot abandon the origin's data. The live acceptance suite proves
the whole loop with real Electron: a server is restarted with a new key on
the same origin, the old key is rejected on the blocking screen, pasting the
new pin restarts and connects, localStorage + IndexedDB markers survive, and
the partition directory name is unchanged. It also proves the reverse direction (a
previously rejected certificate is accepted after pasting its pin), that the
old key is rejected again after being re-keyed back, that a wrong pasted pin
causes no restart and no data change, and that "forget server" keeps the
origin's data in its stable partition.

### Acceptance tests (not part of `npm test`)

`electron-client/e2e/run-spki-pinning-test.js` re-executes itself under ONE
`xvfb-run -a` (so the throwaway X server outlives the Electron process across
`app.relaunch()`; the real display is never used) and runs real Electron
against local HTTPS + socket.io servers with generated certificates (same key
for valid/expired/not-yet-valid/wrong-IP, a second key for the mismatch case,
plus a throwaway CA trusted via a temporary NSS database for the
previously-unpinned case), and covers:

- correct key accepted: HTTP `200` and socket.io namespace open over `wss`;
- correct key with an expired, not-yet-valid or wrong-IP certificate
  accepted (the pin decides, not the dates/name);
- different key: blocking state with both pins, no accept control, re-pin by
  pasting the presented pin, then the one-time restart connects;
- previously rejected certificate accepted after pasting its correct pin;
- self-signed with no pin: the first-contact panel is shown with the real
  SPKI, a warning and an explicit checkbox/confirm; nothing is saved until
  the user confirms, and the bound confirmation then stores the key and
  connects;
- control pair: the same server connects in bundled mode with the pin and is
  refused in default mode even with the pin file present
  (`net::ERR_CERT_AUTHORITY_INVALID`);
- an unpinned second origin on the pinned session's session gets normal
  Chromium verification;
- probe isolation: a syntactically valid but wrong pasted pin is refused,
  causes no restart and no new Electron process, leaves `pins.json` and the
  saved URL untouched, and the origin's storage is still intact afterwards;
- data survives a re-pin: localStorage + IndexedDB markers (including the
  peer-trust DB/store shape) are written, the server is re-keyed, the
  blocking screen is passed by pasting the new pin, the app restarts, and
  both markers are still present with the partition directory name unchanged;
- a pin supplied for a CA-trusted origin is refused with `PIN_NOT_NEEDED`
  (nothing stored, no restart, data untouched), because pinning a public-CA
  key would lock the user out on rotation;
- "forget server": pin/config removed and one restart, but the origin's data
  is kept and is reused when the same origin is re-added;
- cache proof both ways: the old key is rejected after re-pinning to the new
  key (and again after re-keying the server back to the old key), while the
  app data keeps working;
- roadmap 10.3: first connection from a connection string (no certificate
  warning, HTTP 200 + `wss`), wrong-pin string refused with nothing stored, a
  string carrying an invite prefills the registration form and the invite
  appears in no userData file, first-contact display/confirmation/re-key race,
  `PIN_NOT_NEEDED`, and forget vs erase (erased origin's markers gone while a
  forgotten origin's markers survive, unlock keys of only that origin removed);
- every Electron process the suite spawns is tracked by its throwaway
  user-data dir; the runner prints "process check: electron pids for this run
  = 0".

Run: `cd electron-client && npm run test:e2e:pinning`. Last full run:
2026-12-15 on Electron 45.4.1 (real Electron under `xvfb-run -a`), 94/94
checks passed, 0 leftover Electron processes. This is an acceptance suite,
not a deterministic unit test: it is cited as acceptance evidence only, with
the Electron version and date above. It needs `openssl` and `certutil` for the
CA-trust scenario.

## What roadmap 10.3 delivers (in this tree)

### Connection string

One string carries the address, the optional SPKI pin and the optional invite:

```
https://<host>[:<port>]/#pin=<percent-encoded sha256/<base64>>[&invite=<code>]
```

- **Everything optional is in the fragment.** The part before `#` is a plain
  HTTPS origin, so the same string is also a working HTTPS link in a browser.
  There is no path, query, username or password.
- **Pin**: `sha256/` followed by the base64 SPKI digest, percent-encoded.
  The encoding is canonical only: the value must be exactly
  `encodeURIComponent(decodeURIComponent(value))`, so a raw `/`, a raw `+`
  and lowercase escapes are rejected rather than silently normalised. The
  base64 body is 44 characters (`PIN_BODY_LENGTH`); the decoded digest
  must be 32 bytes.
- **Invite**: exactly 43 characters (`INVITE_CODE_LENGTH`) from
  `[A-Za-z0-9_-]`.
- **Order and duplication**: `pin` and `invite` may appear in either order;
  the builder emits `pin` first. Unknown keys, duplicate keys, empty values,
  control characters, any internal whitespace and strings longer than 512
  characters (`CONNECTION_STRING_MAX_LENGTH`) are rejected with a precise
  error code (`ERR_UNKNOWN_PARAM`, `ERR_DUPLICATE_PARAM`, ...).
- **Scheme**: a pin requires `https`. A plain user-typed address may omit the
  scheme (default `https`); plain `http` is accepted only for loopback in an
  unpackaged build.
- **Two implementations, one rule set**: `utils/connectionString.js`
  (server/CLI/admin) and `electron-client/connection-string.js` (Electron).
  The Electron client cannot import `utils/` at runtime. Both are exercised
  against the same `tests/fixtures/connection-string-vectors.json`, and
  `tests/connection-string-crosscheck.test.mjs` proves they agree on every
  vector (valid output included), so a divergence fails a test instead of
  producing two incompatible strings.
- **Not secret, except the invite.** The origin and pin are meant to be
  shared (QR code, chat, ticket). The invite is a bearer registration code:
  it is a secret. An attacker who can swap the whole string can also swap the
  pin, so the string must arrive over a channel the user trusts; the readable
  fingerprint exists so it can be compared through a second channel.

### Readable fingerprint

The SPKI pin is shown as uppercase hex in 8 groups of 8 characters on two
lines, e.g. `4D7B...` / `CA91...`, in the admin panel, the CLI and the connect
screen. It is the same 32 bytes as `sha256/<base64>`, only transcription
friendly. Browser users also get the certificate's SHA-256, because a browser
cannot pin. There is no wordlist and no new dependency;
`formatReadableSpkiPin()` is unit-tested and round-trips through
`spkiPinFromReadableHex()`.

### Server surfaces

- `npm run admin -- tls connection-string [--origin <https origin>] [--json]`
  prints the string (never with an invite), the readable SPKI fingerprint and
  the certificate SHA-256. In domain mode the string is the plain origin and
  carries no pin; if the public origin cannot be determined it requires
  `--origin` (or `PUBLIC_BASE_URL`).
- `invite create` includes the pin in the link only in self-signed mode.
  Mode detection (`utils/tlsSetup.js` `detectTlsMode()`) is: no `tls/cert.pem`
  means `domain`; a certificate whose subject equals its issuer **and** whose
  signature verifies against its own public key is `self-signed`; a
  CA-issued certificate is `domain`; an unreadable pair is `unknown` plus a
  warning.
- The admin panel has a read-only "Connect" card for admins: connection
  string, locally generated QR (the `qrcode` package, rendered as a data URL -
  no remote image service), readable fingerprint, certificate SHA-256, and a
  note that the CLI on the server is the source of truth.
- The web client still accepts `#invite=` links, including links that also
  carry `&pin=`; it strips the whole fragment before routing and ignores the
  pin because a browser cannot pin.

### Electron connect screen (bundled mode)

- **One input**: a plain address or the full connection string. Parsing is
  strict and happens in the main process; the renderer only previews the
  parsed address, the readable fingerprint, and a masked "invite attached"
  hint (the code itself is never displayed after the pasted string).
- **Pin supplied**: probe on a throwaway session, store the pin, restart once,
  connect. A correct string therefore connects on first use with **no
  certificate warning**. A wrong pin is a blocking `PIN_MISMATCH` with no
  accept control.
- **Refuse pins for a CA-valid server**: if the certificate validates under
  normal Chromium verification (`net::OK`) and the supplied pin is new or
  different, the client refuses with `PIN_NOT_NEEDED` and stores nothing. It
  explains that pinning a public-CA key would lock the user out when the CA
  rotates it. This is the only case where a syntactically valid pin is
  refused rather than stored.
- **First contact (TOFU) fallback**, only when no pin is supplied and the
  certificate is untrusted: the screen shows the address, the SPKI as
  readable hex, a prominent first-contact warning, and an instruction to
  compare the fingerprint with the admin-given value through a second
  channel. The user must tick an explicit checkbox and press a button. The
  confirmation is **bound to the displayed pin**: the main process re-probes
  with exactly that value, so if the server presents a different key in
  between, the confirmation is refused and the new value is shown. The
  recommended path remains the connection string / pasted pin, and the screen
  says so.
- **Invite secrecy**: the invite is handed across the one-time restart in an
  in-memory environment variable (`WIRE_PENDING_INVITE`), consumed and
  deleted at startup, and used once to load the bundled app with
  `#invite=<code>`. It is never written to `server-config.json`,
  `pins.json`, logs, window titles or error text, and it is never kept after
  the first load.
- **AppImage relaunch**: `scheduleRelaunchToApplyPin()` (and `app:relaunch`)
  pass `execPath: process.env.APPIMAGE` when `APPIMAGE` is set, keeping
  `process.argv.slice(1)` as the argument list. Without this, an AppImage
  relaunch re-executes the extracted binary instead of the AppImage and the
  user loses the packaged entry point. Since roadmap 10.5 the `$APPIMAGE`
  override applies only to a packaged app (`app.isPackaged`): an unpackaged
  dev run that inherits `APPIMAGE` from a parent AppImage session relaunches
  its own Electron binary, never the parent's. A real packaged AppImage
  relaunch is verified manually by the maintainer (see "Manual
  verification" below), not by the mock-tested unit tests.

### Forget vs forget and erase

- **Forget server** removes the pin and the saved server, keeps the origin's
  stable-partition data, and restarts once. Re-adding the same origin reuses
  its data. This is regression-tested.
- **Forget and erase local data** is a separate, explicit action. It lists
  what will be destroyed (device keys, trust pins, group keys, tokens, and
  any local message history - unrecoverable), requires the user to type the
  server host to confirm, then removes the pin and config, clears the stable
  partition's storage data, cache and service workers, deletes that origin's
  entries from the safeStorage unlock-key store (`<origin>::<userId>`
  records), forgets any pending invite, and restarts once. Another origin's
  data is untouched. The live suite proves the erased origin's storage
  markers are gone while a merely forgotten origin's markers survive.

### Tests

- Unit/server: `tests/connection-string.test.mjs`,
  `tests/connection-string-crosscheck.test.mjs`, `tests/tls-mode.test.mjs`,
  `tests/admin-connect.test.mjs`, `tests/tls-connection-string-cli.test.mjs`.
- Electron unit: `electron-client/tests/connection-string-client.test.mjs`
  (single-input parse, pin store + one restart, wrong pin, `PIN_NOT_NEEDED`,
  invite handoff never persisted/logged, TOFU bound confirmation and re-key
  race, plain forget keeps data, erase clears only this origin, AppImage
  `execPath` for both restart paths).
- Browser: `tests/invites-ui-browser.test.mjs` covers `#pin=...&invite=...`
  (fragment stripped, invite prefilled, pin ignored) and the admin Connect
  card (local QR only).
- Live: the acceptance suite below; the real-output table is printed by the
  runner.

## What roadmap 10.4 delivers (docs and claims only)

- **Implemented, no behaviour change.** `docs/SECURITY_CLAIMS.md` states the
  pinning limits explicitly (bundled-only pinning; no web pinning; mobile out
  of scope; channel vs E2EE; `authKey` as a replayable login credential; TOFU
  comparison caveat; malicious-server code serving to web/default clients;
  forget vs erase; 10-year stable-key rotation), each backed by a named test.
- **`GUIDE.md` rewritten per mode**: domain mode needs nothing; a self-signed
  browser warning must be met with an out-of-band Certificate SHA-256
  comparison (`tls fingerprint`), covering only that browser profile; the
  bundled client should use the connection string, with the TOFU screen
  compared against `tls fingerprint`. The previous wording that called the
  non-CA connection "not actually unsafe" is gone.
- The adversary table below and the manual verification checklist at the end
  of this document are new. The live-suite evidence cited here remains
  acceptance evidence with its caveats, not a formal security proof.

## Who can see or do what

One row per actor; every cell is either backed by a claim in
`docs/SECURITY_CLAIMS.md` / the tests it names, or marked **not protected**.

**Group membership caveat.** Group membership is decided by the server;
group confidentiality against an active server is not guaranteed
(`docs/SECURITY_CLAIMS.md`). References below to E2EE content protection cover
DM content and stored group ciphertext, not an active server that controls
membership.

| Actor | Web browser (no pinning possible) | Default Electron (strict CA, no pinning) | Bundled Electron, pin stored | Bundled Electron, TOFU first contact |
|---|---|---|---|---|
| Passive network observer | Sees metadata (endpoints, timing, sizes); content is TLS-encrypted and message content is E2EE. **Not protected:** metadata. | Same as web. **Not protected:** metadata. | Same. The pin and any invite travel in the URL fragment, never on the wire. **Not protected:** metadata. | Same as bundled pinned. **Not protected:** metadata. |
| Active MITM, client has no pin | On a self-signed server the browser warning is click-through: an uncompared proceed lets the MITM present its own certificate, serve its own JavaScript and capture login material including `authKey`. In domain mode CA validation stops substitution. | Normal CA validation: a substituted self-signed certificate is rejected; domain-mode substitution needs a publicly trusted certificate for the name. | n/a — this column is the pinned case below. | Can present its own key on the very first connection. If the user confirms without comparing against `tls fingerprint` out-of-band, the MITM's key is pinned (**not protected** against an uncompared TOFU). With a real comparison, detected. |
| Active MITM vs a pinned client | n/a (browsers cannot pin; see row above). | n/a (no pins in default mode). | Cannot impersonate the server: a different SPKI is a hard reject (`-2`, no CA fallback), and bundled code arrives out-of-band, so no code substitution either. Can still block/DoS the connection. **Not protected:** availability. | After pinning, same as the pinned column. The bound confirmation refuses a key that changed between display and confirm. |
| Malicious server operator | Serves the web client's code: can ship malicious JavaScript that exfiltrates keys. **Not protected.** | Loads the web client from the server (`loadURL(serverUrl)`), so malicious code serving applies here too. **Not protected.** | Cannot inject code (bundled out-of-band), but legitimately holds the pinned key: sees tokens/metadata and the login credential material sent to it, and can refuse service. Cannot read DM content or stored group ciphertext as written code; group membership is server-decided (caveat above). Pinning does not help here. | Same as bundled pinned once connected. |
| Administrator | Issues fingerprints, connection strings and invites; `tls rotate --yes` changes the server identity and breaks every existing pin until clients re-pin. Trusted by design; a malicious admin is the server operator row above. | Same. | Same. The admin Connect card never contains an invite code or private key material. | Same. |

## Manual verification (maintainer checklist, added in 10.4)

Not automated; do these on a real machine before relying on pinning:

- Run the live acceptance suite: `cd electron-client && npm run
  test:e2e:pinning` under `xvfb-run -a` (it spawns its own throwaway
  display). Expect the `94/94` table and `pgrep check: 0`.
- Test a **real AppImage** end to end: first-connect with a connection
  string, confirm the one restart after pin storage actually relaunches the
  AppImage (this is only mock-tested so far), and confirm a wrong pin and a
  re-keyed server are refused.
- Record your server's pin: `npm run admin -- tls fingerprint`, and back up
  the key material with `npm run admin -- tls backup --to <dir>`; store the
  backup somewhere the server itself cannot reach.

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
- `electron-client/server-session.js` - stable per-server partitions,
  verify-proc installation, throwaway probe sessions.
- `GUIDE.md` - what browser and bundled desktop users see.
