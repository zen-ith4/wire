# Server clock model (roadmap 07.1)

Worst case this design must survive: the server has **no RTC battery and no
NTP** — at boot the wall clock may read 1970, and while running it may jump
backwards or forwards by years. Two clocks are kept strictly separate and
never mixed:

1. **RAW clock** — `Date.now()`. Used only for things that must match an
   *external device's* clock. Nothing in 07.1 uses it for expiry. (TOTP in
   07.2 is the future raw-clock consumer; see "TOTP" below.)
2. **EFFECTIVE clock** — used for **every server-side expiry**: JWTs,
   challenge/2FA codes, migration tickets, share links, rate-limit windows,
   device pruning, and SQL-side cutoffs.

```text
effective_now() = max( raw_now(), anchor + monotonic_elapsed_since_anchor )
```

`anchor` is the persisted `last_seen` loaded at startup;
`monotonic_elapsed_since_anchor` comes from `process.hrtime.bigint()`, never
from `Date.now()`. Consequences, stated plainly:

- **Boot with a stale/1970 clock:** effective time resumes at `last_seen`
  (or the raw clock, if ahead) and keeps advancing via the monotonic
  source. No freeze, no 1970.
- **Clock jumps backwards while running:** effective time does not go
  backwards (a monotonic high-water mark is also kept in-process), so
  nothing expired is revived. Fail-slow in the safe direction: things may
  live a little longer than their nominal TTL, never less.
- **Clock jumps forwards:** effective time follows it. Things expire
  *sooner* (fail-early). Users log in again; the server stays usable.
- **Downtime is not counted when the raw clock is behind.** If the server
  was off for a week and the raw clock comes back behind `last_seen`,
  effective time resumes at `last_seen` — so expiries live longer by up to
  the downtime. This is the price of surviving a dead RTC, and it is
  documented here rather than hidden. (If the raw clock is *ahead* after
  downtime — the normal NTP-corrected case — effective time follows it and
  downtime counts fully.)

### Persistence

Single-row table `server_clock(id = 1, last_seen, updated_at)`, created with
`CREATE TABLE IF NOT EXISTS` like the other additive migrations.
`last_seen` is written: once at startup (right after load, clamped to never
decrease), on a throttled interval (`CLOCK_FLUSH_INTERVAL_MS`, 45000 ms),
and on graceful shutdown (SIGINT/SIGTERM flush). Never per request.
`last_seen` never moves backwards in normal operation — the SQL write is
`MAX(last_seen, excluded.last_seen)` — **except** via the admin CLI reset
below.

### Startup warnings (never refuses to boot for clock reasons alone)

- Raw clock behind `last_seen` by more than `CLOCK_BEHIND_TOLERANCE_MS`
  (300000 ms, 5 minutes — well above the 45 s flush lag and ordinary small
  NTP slews): one loud warning printing both numbers and the difference.
- Raw clock ahead of `last_seen` by more than `CLOCK_AHEAD_WARN_MS`
  (86400000 ms, 24 h): one warning printing both numbers. The server boots
  and follows the raw clock (fail-early), but see the recovery procedure:
  if the OS clock is stuck in the future, effective time is stuck there
  too, and expiries stay compressed until both are fixed.

### Stuck-in-the-future recovery

1. Fix the OS clock on the host (`date` / `timedatectl`, re-enable NTP or
   set the RTC). The server must never set the OS clock itself.
2. Stop the server.
3. `npm run admin -- clock reset-last-seen --to <iso-or-now> --yes`
   (the only way `last_seen` moves backwards; audit-logged).
4. Start the server. Effective time resumes from the reset anchor.

### What a no-RTC reboot looks like

Boot: raw clock reads ~1970 (or the RTC's last value). `<db>` loads
`last_seen` from before shutdown. Effective time starts there and advances
monotonically; a loud behind-warning is logged with the numbers. Sessions,
codes and links minted before shutdown expire on the effective timeline,
extended by the downtime. Logins work immediately. When NTP later
corrects the raw clock past `last_seen`, effective time joins it.

### TLS certificates: raw wall clock, with a no-RTC floor (10.1)

Certificate dates are not expiries the server decides for itself: they are
claims clients verify against **their own** clocks. `utils/tlsSetup.js`
therefore mints certificates from the **raw** wall clock (an allowlisted raw
read), never from the effective clock, and the model above cannot rescue a
bad RTC here. What it can do is refuse the obviously-unset case:

- **Minting refuses when the raw clock is before `2026-01-01T00:00:00.000Z`**
  (`TLS_CLOCK_FLOOR_ISO`). A machine with no working RTC boots at 1970 (or
  the RTC's stale value); a certificate minted from that date is invalid for
  every real client. The admin is told to set the OS clock first
  (`date` / `timedatectl`), then run setup again. `TLS_ALLOW_BAD_CLOCK=1`
  (admin CLI: `--allow-bad-clock`) is the explicit override for the rare
  deliberate case.
- **Reuse needs no sane clock.** An existing current certificate for the
  requested IP is reused byte-for-byte, so a no-RTC reboot with valid files
  still serves HTTPS. Only minting a new key or renewing a certificate
  requires a clock above the floor.
- `notBefore` is set `TLS_CERT_NOT_BEFORE_MARGIN_DAYS` = 1 day in the past so
  a slightly-behind client clock does not see "not yet valid"; validity is
  `TLS_CERT_VALIDITY_YEARS` = 10 years. Browsers check these dates; the SPKI
  pin clients will use (roadmap 10.2) does not depend on them.
- A clock set **far in the future** is treated as real time (only the lower
  floor is enforced). Browsers break the same way for the server's own
  connection, and the OS clock is the thing to fix; the server never sets it.

See `docs/TLS_PINNING_DESIGN.md` for the certificate/key design and
`tests/tls-stable-key.test.mjs` for the named tests.

### TOTP (07.2, not in this PR)

TOTP validation must use the **RAW** clock, because the authenticator app
computes codes from the device clock — there is no way around matching an
external clock. Explicit consequence: **when the server clock is wrong,
TOTP breaks** (codes are rejected as out-of-window), and the ways out are
the recovery codes and an admin fixing the server clock (OS clock +
`clock reset-last-seen`), never a wider acceptance window silently applied
to the effective clock. 07.1 builds no TOTP; it guarantees only that
nothing here quietly consumes the raw clock for expiry.

## Inventory: every time dependency

Jump behaviour is stated for the *pre-07.1* code ("today"), then the
07.1 disposition. "Moves" = moved to the effective clock in this PR.

### Server — expiries (all move)

| Dependency | Today | Clock jumps back 1 year | Clock jumps forward 1 year | 07.1 |
|---|---|---|---|---|
| Session JWT (24 h), password-change JWT (15 min), media JWTs (90 s / 300 s / 6 h) — `utils/jwt.js` sign/verify (all call sites go through it) | `jsonwebtoken` `iat`/`exp` from `Date.now()` | Expired tokens revive; revoked-by-expiry sessions return | All sessions die instantly | **Moves.** Explicit `iat`/`exp` from effective seconds; verify passes `clockTimestamp: effective` |
| Email verification codes (10 min) — `services/emailVerification.service.js` (`expires_at` ms integer, JS compare) | `Date.now()` | Codes live ~1 extra year | Codes die instantly | **Moves** (issue + check) |
| Email 2FA codes (10 min) — `services/email2fa.service.js` | `Date.now()` | Same revival | Same instant death | **Moves** |
| Credential-migration tickets (10 min) — `services/credentialMigration.service.js` (`expires_at` ms, JS compare) | `Date.now()` | Ticket revives | Ticket dies instantly | **Moves**; `scheme_migrated_at`/identity `updated_at` stamps also become bound effective SQL timestamps |
| Share links (1 h–30 d / never) — `services/shareLink.service.js` (`expires_at` ISO string; purge is a bound-parameter DELETE, but the parameter was raw `now`) | `Date.now()` / `new Date(now)` | Expired links revive and stop being purged | All links die and are purged | **Moves** (create, purge bound parameter, and `isExpired` all effective) |
| Rate-limit windows — `middleware/rateLimiter.js` (login attempts, register 5/15 min, general/write/upload) | `Date.now()` windows in memory | Windows stretch ~1 year: lockouts never clear, limits never reset | All windows reset instantly: limits briefly unenforced | **Moves** (effective now everywhere in the limiter) |
| Group device pruning — `services/groupKdm.service.js` `touchDevice`/`pruneStaleDevices` (device TTL) | `Date.now()` default | Stale devices never pruned | All devices pruned at once | **Moves** (`now` defaults to effective; `last_seen_at` stamped effective) |
| Legacy-login closing cutoff — `services/credentialAdmin.service.js` | **SQL-side:** `datetime('now', '-N days')` against `legacy_last_login_at`/`created_at` — SQLite uses the *raw* OS clock, bypassing any JS clock | Cutoff retreats a year: almost nobody is eligible to close | Cutoff jumps a year: accounts closed en masse | **Moves:** cutoff is computed from the effective clock in JS and passed as a bound parameter; `legacy_last_login_at`/`legacy_login_closed_at` stamps become bound effective SQL timestamps |
| Socket.IO handshake | `verifySessionToken` (JWT above) | As JWT | As JWT | Moves with JWT |

No cookie-based sessions exist (no `res.cookie` anywhere); there is no
server-side session store, refresh-token table or `express-rate-limit`
usage — the custom limiter above is the only one.

### Server — recorded timestamps (move to effective ISO/SQL stamps)

Message/group timestamps (`controllers/dm.controller.js`,
`controllers/groups.controller.js`, `services/dm.service.js` seen-at),
push-token `updated_at`, user `last_seen_at`, identity/audit stamps via
`CURRENT_TIMESTAMP` in UPDATEs (`services/auth.service.js`,
`credentialMigration`, `credentialAdmin`, `groups.service.js` role changes,
`settings.service.js`, `services/user.service.js`, `controllers/me.controller.js`):
today raw/SQLite time (display and ordering only, but a backwards jump makes
new rows sort/display before older ones in `created_at`-ordered views).
07.1 stamps these from the effective clock (bound parameters, same formats:
ISO strings in JS, `YYYY-MM-DD HH:MM:SS` in SQL).

### Server — stays raw (allowlisted in the guard test, with reasons)

- `utils/clock.js` itself (the raw + monotonic sources).
- Schema `DEFAULT CURRENT_TIMESTAMP` columns (`database/tables/*`,
  `database/credentialSchema.js`, the `message_reactions` rebuild in
  `database/migrations.js`): recorded/display defaults for inserts that
  don't bind a timestamp. Not used for expiry decisions — with one noted
  caveat: `credentialAdmin`'s cutoff falls back to `users.created_at`, whose
  default stamp remains SQLite-time. The primary compared field
  (`legacy_last_login_at`) is effective-stamped from 07.1 on.
- `utils/tlsSetup.js` certificate `notBefore`/`notAfter`: validity against
  the *real* world clock (browsers verify against their own clock); minting
  also refuses a clock before the no-RTC floor — see "TLS certificates"
  above.
- `controllers/wireguard.controller.js` handshake display: conversion of a
  kernel timestamp (`handshakeSec * 1000`) — external-device time.
- `database/backup.js` backup *filenames* (`new Date()` default arg):
  naming only.
- `middleware/logger.js`: `process.hrtime` durations (already monotonic).
- Admin CLI `clock` commands: `raw`/`--to now` are operator-facing raw
  clock reads by design.

### Client (web + Electron) — reported, deliberately unchanged in 07.1

No client code decides session expiry from the local clock: `core/api.js`
reacts only to server 401s ("Session expired" is a server-provided code),
and no JWT `exp` parsing exists client-side. Local-clock uses found:

- `media/mediaToken.js`: caches a media token until a client-computed
  `expiresAt` (`Date.now()` + TTL). A client clock jumping backwards can
  reuse a server-expired token — the server rejects it and the client
  re-mints on 401, so the failure is a wasted request, not a bypass.
- `chat/presence.js` last-seen relative display; `chat/typing.js` typing
  expiry timestamps; `core/pwa.js` update-check throttle — display/UX only.
- `crypto/keys/peer-trust.js` / `peer-key-gate.js`: key-pin acceptance
  timestamps (`at: Date.now()`) used in verification-timing judgments
  ("a mark stamped within a second of pinning is not a verification").
  A device clock jump can skew that judgment for that device only.
- `crypto/groups/sender-key-store.js`: `at` timestamps on stored sender
  keys (records/eviction bookkeeping).
- Electron connect renderer: no expiry decisions (connection only).

Client behaviour is unchanged by 07.1 (reporting only, per scope).

## Constants

- `CLOCK_FLUSH_INTERVAL_MS` = 45000 (throttled `last_seen` persistence).
- `CLOCK_BEHIND_TOLERANCE_MS` = 300000 (5 min; behind-warning threshold).
- `CLOCK_AHEAD_WARN_MS` = 86400000 (24 h; ahead-warning threshold).

All three live in `utils/clock.js`; the numbers above and in
`docs/facts.json` are pinned to that file by `tests/docs-facts.test.mjs`.
