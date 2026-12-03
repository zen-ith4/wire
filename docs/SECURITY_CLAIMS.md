# Wire Security Claims

Additional security claims beyond the archive security document
(`docs/archive/SECURITY_CLAIMS.md`). Every sentence cites file:line or a test,
and each citation below was re-verified with `sed -n` against the current tree
(2026-12-03).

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

## credentialMigration does not bump token_version

`credentialMigration` (legacy auth key → scheme 2 migration,
`services/credentialMigration.service.js`) never touches `users.token_version`
(`grep -n token_version services/credentialMigration.service.js` → no match).
The token version is bumped only by `changeCredentialsV2`
(`services/user.service.js:723`, `token_version = token_version + 1`) and by
`updatePassword` (`services/user.service.js:654`, same statement). A credential
migration therefore does not revoke existing sessions; the migrated account's
existing session JWTs remain valid until a password change or other
token_version bump occurs.

### updatePassword is dead code (alias resolved)

`updatePassword` (`services/user.service.js:645`) does bump `token_version`
(`:654`), but it is **unreachable**: its only consumer is the import alias
`updatePassword: updateUserPassword` in `controllers/me.controller.js:18`, and
that alias is never used or re-exported (`controllers/me.controller.js` does not
export `updatePassword`, and no route in `routes/me.routes.js` imports it). So
in practice the only reachable token_version bump is `changeCredentialsV2`; the
`updatePassword` half of the claim above is recorded for completeness, not as a
live revocation path.

## Claims A and B (two servers, one install) — with their limits

**Claim A (isolation).** Two servers A and B loaded in the bundled client use
different session partitions (`persist:wire-server:<sha256(orbit)>`,
`electron-client/server-session.js:22-25`), so localStorage and IndexedDB are
isolated: after logging in on A and switching to B, B sees none of A's
`token::` records or IndexedDB, and returning to A shows A's data unchanged
(`electron-client/e2e/run-e2e-test.js` session F, `partitionF:*`).
**Limit:** this claim covers localStorage and IndexedDB only. **Cookies were
not investigated** and are not part of this claim.

**Claim B (forget is not a wipe).** `server:forget` only calls `clearConfig()`
(`electron-client/main.js:114-116`), which removes `server-config.json`. It
does **not** clear the per-server partitions (`persist:wire-server:*`) or
`identity-unlock-keys.json`; A's storage survives a forget and is still there
if A's address is retyped. **Limit:** this is a deliberate design gap (needs
owner approval), not a claim that forget erases data.