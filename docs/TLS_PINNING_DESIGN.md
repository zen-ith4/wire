# TLS pinning design (roadmap 10.1 - 10.4)

Status: this document describes the pinning plan and exactly what roadmap
10.1 built. Only 10.1 is in the tree. Sections marked **NOT YET BUILT** are
design intent, not shipped behaviour.

## Current state (verified, not assumed)

Two deployment modes exist and they are not equivalent:

- **Domain mode**: Caddy obtains a certificate for a real hostname from a
  public CA (Let's Encrypt) automatically. Browsers and the Electron client
  validate it normally. Nothing in this document changes domain mode.
- **WireGuard-only mode**: no public CA can issue a certificate for a
  private IP, so the setup wizard issues a self-signed certificate. Browser
  users click through the one-time "not private" warning; Web Crypto
  (`crypto.subtle`) works because the page is still `https:`.

The Electron client currently has **no certificate pinning and no
`certificate-error` override**: there is no `certificate-error` handler and
no `setCertificateVerifyProc` in `electron-client/`, so a self-signed server
is simply rejected today. `electron-client/spike/test-q2-options.js` is an
experiment (not shipped code) that pins a SHA-256 hash of the whole
certificate DER via `setCertificateVerifyProc`. That experiment is why the
shipped design below pins the **SPKI** instead: a certificate-DER pin breaks
on every certificate renewal even when the key is unchanged.

Before 10.1, each `generateSelfSignedCert()` call created a **new RSA key
pair**, so re-running setup silently changed the server identity. Any pin -
the one 10.2 will add, or an operator's manual fingerprint record - would
break after a re-run, a certificate renewal, or an IP change.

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
4. **The pin is bound to the server address the client connected to.** One
   pin belongs to one server identity; the Electron client learns it on
   first connect (trust-on-first-use) and refuses a changed SPKI (10.2).
5. **Never rotate the key automatically, anywhere.** Rotation is an explicit
   admin action (`npm run admin -- tls rotate --yes`), because it
   deliberately breaks every existing pin.

## Threat model (what a pin can and cannot do)

- **Default Electron client (not yet changed)**: the renderer loads the web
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
- **Bundled Electron client (roadmap 10.3/10.4)**: client code arrives
  out-of-band, so a malicious server cannot inject code. The remaining
  server-facing surface is the token, metadata and the login-credential
  material (including `authKey`, which is itself a login credential). A pin
  stops an attacker from impersonating the server to obtain those; it does
  not make a malicious server harmless, and it does not replace end-to-end
  encryption (E2EE protects message content from the server, a pin protects
  the client from a substituted server).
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

## Roadmap after 10.1

- **10.2 Electron SPKI pinning** - **NOT YET BUILT**. Planned: pin the
  SPKI value 10.1 prints, learned on first connect and stored per server,
  with an explicit "fingerprint changed" refusal and an operator-approved
  re-pin path.
- **10.3 Connection string / server identity** - **NOT YET BUILT**.
- **10.4 Claims and documentation for the pinned client** - **NOT YET
  BUILT**. `docs/SECURITY_CLAIMS.md` gets the pinning claims only when the
  pinning code and its tests exist.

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
- `GUIDE.md` - what browser and desktop users see (unchanged by 10.1).
