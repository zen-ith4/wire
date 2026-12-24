# Dependency security audit — 2026-12 (roadmap 06f)

Scope: the `npm audit --omit=dev` findings on `main` at `f7100bec` (after PR #17),
fixed without a semver-major bump of any direct dependency. Node 22.23.2
(`.node-version`), npm 10.9.8, registry `https://registry.npmjs.org/`.

Commands used:

```
npm ci
npm audit --omit=dev
npm audit                    # including dev, for the leftovers section
npm audit fix --omit=dev     # no --force
npm ls <package> --omit=dev
npm audit signatures --omit=dev
npm view <package>@<version> time dist scripts --json
```

Before: 6 vulnerabilities in the production tree — 1 moderate, 4 high, 1
critical. After: `npm audit --omit=dev` reports `found 0 vulnerabilities`;
`npm ci` from the new lockfile installs 609 packages with no missing/invalid
nodes (`npm ls --omit=dev` prints no problems).

## Reachability table

"Reachable" means: can a party other than the server operator deliver the input
the advisory describes? The Wire server's only network listeners are Express and
the Socket.IO endpoint in `config/socket.js`; outbound Firebase/GCS clients are
not listeners.

| Advisory | Package | Chain (`npm ls --omit=dev`) | From untrusted input? | Reasoning |
|---|---|---|---|---|
| GHSA-v775-f652-7rv6, GHSA-c8pq-854x-25q2 (high) | `engine.io` <=6.6.12 | `socket.io@4.8.3` → `engine.io` | **Yes** | The Engine.IO handshake and WebSocket upgrade parsing happen before Socket.IO authentication: `allowRequest` (subnet check) gates the handshake, but `io.use` in `config/socket.js` runs only after the transport is established. Any host inside `ALLOWED_SUBNET` (default `10.10.0.0/24`; production refuses `0.0.0.0/0`) can reach this parsing, unauthenticated. |
| GHSA-37g9-w4hg-h9qr (high) | `ws` 8.0.0–8.22.2 | `engine.io` → `ws`; `socket.io-adapter` → `ws`; `engine.io-client` → `ws` | **Yes, server-side** | The server-side `ws` instance is the WebSocket listener; the advisory's automatic-pong path runs while handling frames, i.e. after the upgrade completes but before Socket.IO auth. Same subnet caveat as above. The client-side `ws` copies run only in Node tests (`socket.io-client` is a test dependency of the socket tests) and in no browser bundle. |
| (propagated from `ws`) (high) | `engine.io-client` 6.0.0–6.6.8 | `socket.io-client@4.8.3` → `engine.io-client` | **No** | The advisory entry exists only because this version range depends on the vulnerable `ws`. In this repo `engine.io-client` runs inside Node test clients; the browser app imports a checked-in bundle in `public/js/vendor/socket.io-client.js`, and browser bundles never contain `ws`. Fixed anyway: it keeps the test client on the same patched line the audit expects. |
| (propagated from `ws`) (high) | `socket.io-adapter` 2.5.2–2.5.8 | `socket.io@4.8.3` → `socket.io-adapter` | **No** | Same propagation: the adapter's `ws` dependency is not the network listener for the default in-memory adapter. Fixed for a clean audit and because the bump is a patch within the range `socket.io` already declares. |
| GHSA-c4gv-fww2-jp3r, GHSA-v36f-rjg3-3v46, GHSA-9g4r-f5gq-qjrr, GHSA-7487-9gcw-9w8w, GHSA-v674-7268-hvqh, GHSA-j7r2-xppq-m353, GHSA-mxfr-rg9v-vp3c, GHSA-pgmr-8h6h-x8vv (critical) | `websocket-driver` <=0.8.2 | `firebase-admin@14.4.0` → `@firebase/database-compat` → `@firebase/database` → `faye-websocket@0.11.4` → `websocket-driver` | **No** | All eight advisories are server-side frame/handshake handling by `websocket-driver`. In Wire the only Firebase entry point is `services/push.service.js`, which imports `firebase-admin/app` and `firebase-admin/messaging` only. Requiring exactly those two modules in a clean process loads none of `websocket-driver`, `faye-websocket`, `@firebase/database` or `@google-cloud/storage` (checked with `require.cache`). `faye-websocket`, if ever loaded, would use the *client* driver to talk to Google's Realtime Database — it never accepts inbound frames from Wire clients. Fixed anyway because `npm audit fix` can do it within `faye-websocket`'s `>=0.5.1` range with no downside. |
| GHSA-7cfw-w2rf-f3jc (moderate) | `fast-xml-parser` <=5.12.0 | `firebase-admin@14.4.0` → `@google-cloud/storage@8.2.0` → `fast-xml-parser` | **No** | No code path imports `@google-cloud/storage`; Firebase here is FCM push only (`getMessaging`). Even if storage were used, the parser consumes XML responses from Google's HTTPS endpoint, not user-supplied XML. Fixed for a clean audit (patch within the range `@google-cloud/storage` declares). |

What is really exposed: the two server-side `engine.io` advisories and the
server-side `ws` advisory on the Socket.IO endpoint, pre-auth, for anyone inside
`ALLOWED_SUBNET`. That is the practical risk this PR removes; the
`websocket-driver` critical and `fast-xml-parser` moderate advisories are not
reachable on this server and are fixed for audit hygiene (no owner here runs
Firebase RTDB or Cloud Storage).

## Version moves

Every moved package was checked against the registry for publish date,
integrity, provenance attestation and install-lifecycle scripts.

| Package | Old → new | Published | Provenance / signature | Install scripts |
|---|---|---|---|---|
| `engine.io` | 6.6.10 → 6.6.13 | 2026-11-23 | SLSA provenance v1 + registry signature | none (`prepack` only) |
| `engine.io-client` | 6.6.6 → 6.6.9 | 2026-12-11 (**2 days old — flagged**) | SLSA provenance v1 + registry signature | none |
| `socket.io-adapter` | 2.5.8 → 2.5.9 | 2026-11-23 | SLSA provenance v1 + registry signature | none (`prepack` only) |
| `ws` | 8.21.3 → 8.23.1 | 2026-11-27 (16 days) | registry signature; **no provenance attestation** | none |
| `websocket-driver` | 0.7.5 → 0.8.3 | 2026-12-01 (**12 days old — flagged**, no older safe release exists) | registry signature; **no provenance attestation** | none |
| `websocket-extensions` | 0.1.4 → 0.3.0 | 2026-11-25 | registry signature; **no provenance attestation** | none |
| `fast-xml-parser` | 5.12.0 → 5.12.1 | 2026-11-13 | SLSA provenance v1 + registry signature | none |
| `fast-xml-builder` | 1.3.1 → 1.3.2 | 2026-11-13 | SLSA provenance v1 + registry signature | none |
| `xml-naming` | 0.3.0 → 0.3.1 | 2026-11-27 | registry signature; **no provenance attestation** | none |

No package was added to or removed from the tree: the `package-lock.json` diff is
exactly these nine version changes (0 added, 0 removed). `websocket-extensions`
moves because `websocket-driver` 0.8.x requires `>=0.2.0`; `fast-xml-builder` and
`xml-naming` move because of `fast-xml-parser`'s own ranges. No moved version has
`preinstall`, `install` or `postinstall`.

`npm audit signatures --omit=dev` output:

```
audited 359 packages in 7s

359 packages have verified registry signatures

41 packages have verified attestations
```

and its JSON form is `{"invalid": [], "missing": []}`. Per-package check:
`engine.io@6.6.13`, `engine.io-client@6.6.9`, `socket.io-adapter@2.5.9`,
`fast-xml-parser@5.12.1` and `fast-xml-builder@1.3.2` carry an SLSA provenance
attestation (`https://slsa.dev/provenance/v1`); `ws@8.23.1`,
`websocket-driver@0.8.3`, `websocket-extensions@0.3.0` and `xml-naming@0.3.1`
carry a registry signature but the maintainers did not publish a provenance
attestation. Every installed integrity matches the lockfile.

Note: `npm audit signatures` **without** `--omit=dev` fails in this environment
with `E404 ... /-/npm/v1/attestations/whatwg-url@17.1.1` — a dev-only transitive
(`jsdom`) whose registry attestation endpoint is missing from the mirror the
sandbox uses. The production scoped run above is clean.

## `overrides.ws` pin and removal reminder

At the time of this audit, `package.json` pinned:

```json
"overrides": {
  "ws": "8.23.1"
}
```

Why a pin instead of npm's resolution: `npm audit fix` would pick `ws@8.23.2`,
published 2026-12-09 — 4 days before this audit. `8.23.1` (2026-11-27, 16 days)
carries the same `GHSA-37g9-w4hg-h9qr` fix and is inside the `^8.23.0` range
that the bumped `engine.io`, `engine.io-client` and `socket.io-adapter` declare.
`npm ls ws` marks the node `overridden` because that is how npm renders any
override, even when the pinned version satisfies the parent's range.

**REMOVAL REMINDER: remove the `overrides.ws` pin and re-run `npm audit fix`
after 2026-12-23 (8.23.2 passes 14 days).** An exact `ws` pin is a maintenance
trap: left in place it would silently block every future `ws` security release.

**Removal (2026-12-24):** removed the `overrides.ws` block in a separate cleanup
PR. `npm install` left `package-lock.json` unchanged and `ws` stayed at
`8.23.1` (published 2026-11-27, 27 days old and inside the parents'
`^8.23.0` range); no newer `ws` (`8.23.2`, `8.23.3` or `8.23.4`) was pulled in.
`npm ls ws` before the change marked the node `overridden`; after removal it
resolves normally. Re-running `npm audit fix` without a scope would have moved
unrelated dev/build packages, including releases younger than the 14-day gate,
so the fix was scoped to production (`npm audit fix --omit=dev`, never
`--force`): only production `semver` moved `7.8.5 -> 7.8.6` (published
2026-11-02) for `GHSA-rfgr-cjwv-66j6` (moderate). Production `npm audit
--omit=dev` went from 1 moderate vulnerability to 0. Full `npm audit` went from
21 vulnerabilities (10 moderate, 9 high, 2 critical; dev debt had grown from the
18 recorded above) to 20 (9 moderate, 9 high, 2 critical); the remaining
dev-only findings are accepted debt and were left unchanged by this cleanup.

Still flagged after the move, because no older safe version exists:
`engine.io-client@6.6.9` is 2 days old and `websocket-driver@0.8.3` is 12 days
old. Both were accepted deliberately (the user chose the `ws` pin variant of the
fix); `websocket-driver` has no safe release at or below 0.8.2, so the choice for
it is "12-day-old patch" or "stay critical".

## Browser vendor bundle (`public/js/vendor/socket.io-client.js`)

The browser app imports this checked-in esbuild bundle, not `node_modules`.
`THIRD_PARTY_NOTICES.md` documents its contents: `socket.io-client` 4.8.3,
`engine.io-client` 6.6.6, `engine.io-parser` 5.2.3, `socket.io-parser` 4.2.7,
`@socket.io/component-emitter` 3.1.2. There is no script in `scripts/` that
rebuilds it — it is a reviewed artifact.

No advisory in this audit applies to the bundle: the `ws` advisory is Node-only
and browser builds do not include `ws`; the `engine.io-client` audit entry is
only the propagated `ws` dependency (which the bundle does not contain); the
`websocket-driver` and `fast-xml-parser` advisories are not in the bundle at all.
The server's Engine.IO protocol version is 4 in both the old and the bumped
6.6.x line, so the vendored client 6.6.6 stays compatible with the updated
server; the live socket tests below exercise exactly that pair. It was **not**
re-vendored in this PR because no advisory requires it. If the bundle is ever
rebuilt from `node_modules`, it would pick up `engine.io-client` 6.6.9
automatically.

## Leftovers: `npm audit` including dev

`npm audit --omit=dev` is clean. The full tree still reports **18
vulnerabilities (10 moderate, 6 high, 2 critical)**, all in development/build
tooling that is not shipped in the server runtime or the browser bundles:

| Package(s) | Severity | Pulled by | Why it stays |
|---|---|---|---|
| `cross-spawn` (2 advisories), `tar` | critical | build/test tooling | Dev-only; fixing means moving the dev tree, out of the `--omit=dev` scope of this PR. |
| `@capacitor/assets` (+ `sharp`, `css-select`, `css-what`, `node-html-parser` through it) | high/moderate | `devDependencies` | The fix is `@capacitor/assets@4.0.0`, a semver-major of a direct dev dependency — exactly the class this PR must not force. |
| `@capacitor/cli` | high | `devDependencies` | Semver-major (9.x) to fix; not runtime. |
| `brace-expansion`, `source-map-js`, `undici`, `glob`, `rimraf`, `uuid` | high/moderate | build/test tooling | Dev-only; `npm audit fix` would move unrelated dev packages and grow this PR's lockfile diff. |
| `minimatch`, `nodemon`, `xcode`, `@trapezedev/project` | moderate | `devDependencies` | `minimatch`/`nodemon` fixes need `nodemon@3.1.11` (semver-major downgrade per audit); `xcode`/`@trapezedev/project` are Capacitor asset tooling. |

Recommended follow-up: a separate roadmap item for the dev-toolchain majors
(`@capacitor/assets` 4, `@capacitor/cli` 9) so the production lockfile diff here
stays reviewable. This PR deliberately does not hide or "fix" them out of scope.

## Verification (2026-12-13, branch `roadmap/06f-dependency-security`)

- `npm ci` from the new lockfile: `added 609 packages, and audited 610 packages
  in 13s`, no errors. `npm ls --omit=dev` prints no missing/invalid/extraneous
  nodes; the better-sqlite3 native binary runs (`select 1`).
- `npm audit --omit=dev`: `found 0 vulnerabilities`.
- Smoke test (throwaway dirs, no repo `.env` or database touched): a fresh
  `.env` was written by `utils/setupWizard.js` `updateEnvFile` — four fresh
  64-hex secrets (`JWT_SECRET`, `EMAIL_VERIFICATION_SECRET`,
  `KDF_FAKE_SALT_SECRET`, `TOTP_ENC_KEY`) plus `SETUP_COMPLETED=true` — then
  `server.js` ran on loopback with `ALLOWED_SUBNET=127.0.0.0/8`. Two registered
  users connected two Socket.IO clients (transports `websocket`, i.e. engine.io
  protocol 4 through the updated `ws`/`engine.io`), `dm:typing` arrived as
  `{sender_id: 1, sender_username: "smoke_alice"}` and `dm:stop-typing`
  followed, both clients disconnected cleanly (`client namespace disconnect` in
  the server log) and the server exited 0 on SIGTERM. This is exactly the
  server-socket path that the reachable advisories cover.
- Realtime socket/DM tests (socket reconnect, CORS, subnet, disconnect order,
  token-version socket disconnect, presence, DM notification, DM v2 wire /
  server / fail-closed, DM text e2ee server): 92 tests, 92 pass.
- Credentials/TOTP/clock/invite tests (`tests/credentials/*`, TOTP, clock,
  clock-admin, invites CLI, current-user, token-version flows): 152 tests,
  146 pass, 6 skipped, 0 fail.
- Browser realtime/auth batch (`f12-browser-login`, `invites-ui-browser`,
  `totp-ui-browser`, `dm-live-nested-reply-browser`, `dm-v2-wire-browser`,
  `dm-v2-wire-browser-paths`, `dm-double-send-browser`,
  `dm-own-messages-tab-switch-browser`, `group-e2e-browser` (group lifecycle),
  `group-multidevice`): 33 tests, 33 pass. These drive the vendored
  `socket.io-client` bundle against the updated server, which is the
  compatibility check for the un-revendored client.
- Guards and service-worker manifest: `xss-sink-guard`, `clock-guard`,
  `sw-manifest` — 14 tests, 14 pass. `node scripts/build-sw-manifest.mjs
  --check` says `sw-manifest.js is current (version 5210f6d8824c, 187 files)`;
  no file under `public/` changed, so the manifest must not move.
- `npm run test:docs`: 3 tests, 3 pass. `npm run test:blackout`: 3 tests, 3
  pass.
- Push: `firebase-admin` is untouched at 14.4.0. `services/push.service.js`
  loads cleanly and logs its FCM-disabled path
  (`GOOGLE_APPLICATION_CREDENTIALS is not set ... DMs still deliver normally
  over Socket.IO`), observed while the real-server tests boot. There is no
  dedicated push unit test in `tests/`; the disabled path is the one every
  real-server test exercises.
- Full suite `npm test` (one run, `--test-concurrency=1`): 1602 tests,
  1583 pass, 1 fail, 4 skipped, 14 todo. The single failure was the browser
  subtest "i. three rows (good, tampered, good): 2 good bubbles + 1 placeholder
  in order" in `tests/dm-v2-wire-browser-paths.test.mjs` with
  `the app shell did not render after reload` (empty body over a 10 s render
  wait). It is a harness flake, not a dependency regression: the same file
  passed in the targeted browser batch above (33/33) and an isolated rerun went
  11/11. Everything else, including all engine.io/ws/socket.io paths and the
  vendored-client browser flows, is green.
