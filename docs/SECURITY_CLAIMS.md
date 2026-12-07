# Wire Security Claims

Additional security claims beyond the archive security document
(`docs/archive/SECURITY_CLAIMS.md`). Every sentence cites file:line or a test,
and each citation below was re-verified with `sed -n` against the current tree
(2026-12-03).

## DM text and attachments: relabelling and reply re-pointing

The archive security document (`docs/archive/SECURITY_CLAIMS.md`, "DM text, v2"
and "DM attachments") claims that the server cannot relabel `senderId` /
`recipientId` or re-point `reply_to_id` without detection. That claim is also
exercised end to end by these browser tests:

- `tests/dm-v2-wire-browser-paths.test.mjs` + `e3. a stored row with recipientId rewritten is not readable`
- `tests/dm-v2-wire-browser-paths.test.mjs` + `e4. changing the row reply_to_id breaks the AAD binding, so the row is not readable`
- `tests/dm-v2-attachments-browser.test.mjs` + `e3. tamper: meta recipientId rewritten -> "Attachment unavailable" only`
- `tests/dm-v2-attachments-browser.test.mjs` + `e4. tamper: row reply_to_id changed -> the WHOLE row renders "Unable to decrypt" (reply_to_id is in BOTH the meta and the caption AAD)`

## Public domain mode: ipRestrict cannot protect the server

In production, `ALLOWED_SUBNET === '0.0.0.0/0'` (or `'::/0'`) is a fatal
startup error (`config/constants.js:277-282`: `if (wildcardSubnet) { … process.exit(1) }`).
A public-facing server therefore cannot use ipRestrict as an allow-all subnet
gate: the production check refuses it. The effective gate for a publicly
reachable server is **session-token** authentication — `verifySessionToken()`
on every authenticated request (`middleware/authenticate.js:36`, with the
`token_version` comparison at `middleware/authenticate.js:62`) — plus rate
limiting (`middleware/rateLimiter.js`). `ipRestrict` still applies to clients
whose address falls outside `ALLOWED_SUBNET`, but it cannot be the *sole* gate
for a public domain mode deployment.

## Socket.IO CORS allows the bundled origin in addition to CLIENT_URL (CORS, not authentication)

Socket.IO CORS is `origin: allowedSocketOrigins(process.env.CLIENT_URL)`
(`config/socket.js:46`). `allowedSocketOrigins()` (`config/socket.js:32`) always
includes the exact bundled origin `wire-bundled://app` (`BUNDLED_APP_ORIGIN`,
`config/socket.js:19`) and adds `CLIENT_URL` only when it is a non-empty string
that is not already the bundled origin. This is a **CORS** allowance, **not an
authentication** bypass: the socket handshake still requires a valid session
token (`config/socket.js`, `io.use` → `verifySessionToken`). It is deliberately
**not** `origin: true` (which would reflect any origin): hostile origins get no
`Access-Control-Allow-Origin`. **Tests (named):** `tests/socket-cors-bundled.test.mjs`
T1 (CLIENT_URL unset → bundled origin gets ACAO), T2 (CLIENT_URL set → both
allowed), T3 (hostile origins → no ACAO), T4 (authenticated polling-only connects
with a valid session token; a bad token is refused), T5 (a `.env` `CLIENT_URL`
does not leak through `CLIENT_URL=''`), T6 (explicit `CLIENT_URL` wins over
`.env`); plus the bundled E2E `bundled-unset:*` checks in
`electron-client/e2e/run-e2e-test.js`.

## credentialMigration does not bump token_version

`credentialMigration` (legacy auth key → scheme 2 migration,
`services/credentialMigration.service.js`) never touches `users.token_version`
(`grep -n token_version services/credentialMigration.service.js` → no match).
The token version is bumped only by `changeCredentialsV2`
(`services/user.service.js:723`, `token_version = token_version + 1`) and by
`updatePassword` (`services/user.service.js:654`, same statement; see the dead-code
note below). A credential migration therefore does not revoke existing sessions;
the migrated account's existing session JWTs remain valid until a password change
or other token_version bump occurs.

### updatePassword is exported but never called (dead code, alias resolved)

`updatePassword` is **exported** from `services/user.service.js`
(`module.exports`, `services/user.service.js:1078`) and **imported through an
alias** `updatePassword: updateUserPassword` in `controllers/me.controller.js:18`.
The function starts at `services/user.service.js:646` and its `token_version`
bump is at `services/user.service.js:654`. It is **never called**: the alias
`updateUserPassword` is not used in `controllers/me.controller.js`, is not
re-exported by that controller, and no route in `routes/me.routes.js` imports
`updatePassword`. So in practice the only reachable token_version bump is
`changeCredentialsV2`; the `updatePassword` half of the claim above is recorded
for completeness, not as a live revocation path.

## Claims A and B (two servers, one install) — with their limits

**Claim A (isolation).** Two servers A and B loaded in the bundled client use
different session partitions (`persist:wire-server:<sha256(origin)>`,
`electron-client/server-session.js:22-25`; the window's `webPreferences.partition`
is set from it at `electron-client/main.js:402-406`). Per partition: the protocol
handler is registered once (`electron-client/server-session.js:56`,
`ses.protocol.handle('wire-bundled', …)`); the permission handlers are per
partition (`electron-client/server-session.js:59` request, `:65` check); and the
CSP is per partition (`electron-client/server-session.js:51-52` buildCsp/cspFn,
delivered in the protocol handler's response headers at `:56`). So localStorage
and IndexedDB are isolated: after logging in on A and switching to B, B sees none
of A's `token::` records or IndexedDB, and returning to A shows A's data
unchanged. **Tests (named, `electron-client/e2e/run-e2e-test.js` session F):**
`partitionF:A-token-exists`, `partitionF:A-indexedDB-exists`,
`partitionF:A-marker-value`, `partitionF:B-no-A-token`,
`partitionF:B-no-A-indexedDB`, `partitionF:B-own-token-present`,
`partitionF:B-own-marker-present`, `partitionF:return-to-A`,
`partitionF:A-token-still-there`, `partitionF:A-marker-still-there`,
`partitionF:A-indexedDB-still-there`, `partitionF:A-no-B-token`,
`partitionF:A-no-B-marker`, plus the per-partition CSP fetch checks
`partitionF:A-csp-own-origin-loads`, `partitionF:A-csp-fetch-B-blocked`,
`partitionF:B-csp-own-origin-loads`, `partitionF:B-csp-fetch-A-blocked`.
The per-partition permission handlers (`electron-client/server-session.js:59` request,
`:65` check) are covered by `partitionF:A-mic-allowed`, `partitionF:A-camera-denied`,
`partitionF:B-mic-allowed` and `partitionF:B-camera-denied`
(`electron-client/e2e/run-e2e-test.js:1305-1306` and `:1338-1339`): in each partition
the microphone is granted and the camera is denied.
**Limit:** this claim covers localStorage and IndexedDB only. **Cookies were
not investigated** and are not part of this claim.

**Claim B (forget is not a wipe).** `server:forget` only calls `clearConfig()`
(`electron-client/main.js:114-116`), which removes `server-config.json`. It
does **not** clear the per-server partitions (`persist:wire-server:*`) or
`identity-unlock-keys.json`; A's storage survives a forget and is still there
if A's address is retyped. **Limit:** this is a deliberate design gap (needs
owner approval), not a claim that forget erases data.