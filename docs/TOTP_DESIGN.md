# TOTP two-factor authentication (roadmap 07.2)

Design and honest limits for the authenticator-app second factor. TOTP and
invites/email-optional are separate roadmap steps (07.3); this document
covers TOTP only.

## Model

- At most **one** active second-factor method per account:
  `none | email | totp`. Enabling one while the other is active is refused;
  the other method must be disabled first. If stored flags ever disagree,
  TOTP wins at login (it needs no email subsystem).
- Login reuses the existing challenge flow: password verified → no session
  token → `requiresTwoFactor: true`, `twoFactorMethod: 'totp'`, a
  `challengeId`, plus `serverRawMs` (server raw time at challenge creation,
  for the client clock-difference display). The same
  `POST /api/auth/verify-2fa` endpoint accepts a 6-digit TOTP code or a
  recovery code for TOTP accounts; email accounts keep their existing path.
  The `challengeId` is an opaque random token, not a database id (see
  "Challenge identifiers").
- **Fail-closed:** if an account has a method enabled but it cannot be
  performed (Email 2FA with email off; TOTP secret undecryptable), login is
  refused with recovery/admin guidance and no token. It is never silently
  skipped (07.2 Commit 1).

## Challenge identifiers

The `challengeId` returned by login (and echoed by the client to
`POST /api/auth/verify-2fa`) is an **opaque random token**, never a database
id: 32 bytes from `crypto.randomBytes`, base64url-encoded — 43 characters,
`TOTP_CHALLENGE_TOKEN_BYTES` = 32 (256 bits). The server stores only its
SHA-256 hash (`totp_challenges.token_hash`), the same principle as recovery
codes, so reading the database cannot mint a usable challenge. The row's
internal numeric id never leaves the server, and `UNIQUE(user_id)` keeps the
one-live-challenge-per-user rule.

`POST /api/auth/verify-2fa` shape-checks the token before the TOTP service
touches the challenge/guard tables: non-strings and wrong-length strings are
400 `Invalid verification code` (the only DB read that can precede the check
is the single users row that decides TOTP vs. Email 2FA, whose challenge ids
are numbers). The service re-checks the shape before its own DB work. A
guessed sequential integer therefore never matches, and an unknown token is
just an error — it does not increment the account failure counter.

Email 2FA challenges are unchanged and still use the sequential
`email_2fa_codes.id` (out of scope for this PR). Exposure: someone who knows
a victim's user id can address an email-challenge id, but cannot pass it
without the emailed 6-digit code; the per-IP verify limiter plus the
5-attempt per-challenge cap bound guessing, and email challenges do not touch
the TOTP account guard. A follow-up should make email challenge ids opaque
for the same defence-in-depth reason.

## Algorithm (RFC 4226 / RFC 6238)

- HMAC-SHA1, 6 digits, 30-second step (`TOTP_STEP_SECONDS` = 30,
  `TOTP_DIGITS` = 6), acceptance window ±1 step (`TOTP_WINDOW_STEPS` = 1).
- Implemented directly on `node:crypto` (no new crypto dependency).
  Verified against the RFC 6238 SHA-1 test vectors, adapted to 6 digits by
  taking the low 6 digits of the published 8-digit values.
- Candidate comparison is constant-time (`crypto.timingSafeEqual`).
- **The verifier uses the RAW clock** (`utils/clock.js` `rawNowMs()`),
  because the phone computes codes from its own wall clock. `rawNowMs()` is
  itself an export of `utils/clock.js` (the only module allowed raw reads by
  `tests/clock-guard.test.mjs`), so using it here needs no allowlist entry.
  Everything else in TOTP — challenge expiry, pending-enrollment expiry,
  lockouts, recovery timestamps — uses the **effective** clock.

## Clock-wrong behaviour

When a TOTP/recovery attempt fails *and* the server raw clock is behind the
persisted `last_seen` by more than the clock tolerance, the error appends:
"If this code is correct, the server clock may be wrong — use a recovery
code instead, or ask an administrator to check the server clock." This is
safe to disclose: it depends only on the server's own clock state (already
inferable from response timing), never on whether the submitted code was
close, and it does not distinguish wrong/expired/replayed codes, which all
share the same generic "Invalid verification code" text. The fix is
operational: correct the OS clock, then if needed
`npm run admin -- clock reset-last-seen --to <iso|now> --yes`.

## Replay

The last accepted step is stored per user (`last_accepted_step`). A code is
accepted only if its matched step is **strictly greater** than that value,
so the same code twice, and an older step inside the window, both fail —
with the same generic error text. If the raw clock went backwards so every
current code looks "old", the generic error (plus the clock hint above,
when applicable) sends the user to a recovery code.

## Secret at rest

- 20 random bytes (`TOTP_SECRET_BYTES` = 20), base32-encoded for display
  (32 chars) and the `otpauth://` URI.
- Encrypted with AES-256-GCM under the independent env secret
  `TOTP_ENC_KEY` (key derivation: hex-decoded when 64 hex chars, else
  SHA-256 of the value — generated values are 64 hex chars). AAD binds
  `wire-totp-secret/v1|<userId>`; stored as `v1.<iv>.<ct>.<tag>`
  (base64url). A row copied to another user fails to decrypt.
- `TOTP_ENC_KEY` uses the same shared secret path as
  `KDF_FAKE_SALT_SECRET` (`utils/envSecrets.js` `SECRET_KEYS`, pre-flight and
  wizard generation, completed-setup generation for `.env`s that predate
  the key with one log line, fatal in every mode when missing/placeholder/
  example/shorter than 32/equal to another application secret). It is
  **never logged and there is no rotation command.** Losing or rotating it
  makes every enrolled secret undecryptable: login then fails closed and
  the way back is recovery codes (which still work — they are hashed
  independently) plus admin `totp reset`, after which users re-enroll.

## Enrollment

Requires the current password (authKey pattern, like Email 2FA setup) and
one valid code before activation. The secret stays *pending* (stored
encrypted, `totp_enabled = 0`) until confirmed; pending secrets expire
after 10 minutes on the effective clock and after 5 failed confirmations.
QR codes are generated **locally at enrollment time** with the pinned
`qrcode` package (server-side SVG wrapped as a data URL — no external
service, blackout-safe; the text secret and `otpauth://` URI are shown
too). Issuer is `Wire`; label `Wire:<username>`.

## Recovery codes

10 codes (`RECOVERY_CODE_COUNT` = 10), each 16 base32 characters drawn from
10 random bytes (`RECOVERY_CODE_BYTES` = 10, i.e. 80 bits of entropy),
displayed as `XXXX-XXXX-XXXX-XXXX` **once** at enrollment/regeneration.
Stored only as SHA-256 hashes of the normalized (dashless, uppercase)
code — deliberately not bcrypt, because the codes are already
high-entropy and bcrypt's cost would only slow verification. Single-use;
using one at login succeeds, reports the remaining count to the user, and
does not by itself disable TOTP. Regeneration requires the password plus a
valid TOTP or recovery code, and invalidates the previous set.

## Brute-force resistance

The failure guard is **per account** (`totp_login_guard`) and is shared by
the login-challenge path and the authenticated disable/regenerate path.

- **Only password-proven failures count.** A failure increments the account
  guard only when the submitted challenge exists, belongs to that user and is
  unexpired — i.e. the caller already proved the password by obtaining it.
  Missing, foreign, malformed, guessed-token and expired challenges never
  touch the guard (the per-IP verify rate limiter, 10 / 10 min per
  ip+user, is the control for that unauthenticated junk). This closes the
  account-lockout DoS: junk requests naming a victim's sequential user id
  cannot lock the victim out.
- **Windowed counting.** `fails` counts failures inside a window that starts
  at the first failure and lasts `TOTP_LOCKOUT_MS` (15 minutes). At
  `TOTP_MAX_ATTEMPTS` = 5 failures the account is locked until
  `now + TOTP_LOCKOUT_MS` (effective clock). When the window or a lockout
  has passed, the next failure starts a fresh count, so one failure after
  expiry does not instantly re-lock. A successful code (TOTP or recovery,
  login or authenticated path) clears the guard.
- **Authenticated path counts too.** Disable / regenerate-recovery-codes are
  password-checked and then verify a code through the same guard; failures
  return `LOCKED` (HTTP 429) and the correct code is refused until the window
  passes. The four settings TOTP endpoints additionally sit behind a per-user
  rate limiter (`totpSettingsRateLimiter`: 10 requests / 10 min per user+IP)
  that bounds password attempts as well.
- Per-challenge `attempts` (5) is a second, smaller cap on a single login
  challenge; wrong code, expired challenge and already-used challenge return
  the same generic error text (plus the clock hint described above, which
  depends only on server clock state).

## Disable and admin reset

- Disable requires the password plus a valid TOTP or recovery code; it
  deletes the secret, recovery codes, challenges and guard rows, and bumps
  `token_version` (revoking all sessions, including the current one — the
  single-version mechanism cannot spare it). Wrong codes on this path count
  toward the shared account lockout (see above). Enable deliberately does
  **not** bump: it happens inside an authenticated session the user just
  proved, and bumping would log them back out mid-flow.
- Admin break-glass: `npm run admin -- totp reset <username> --yes`
  (audit-logged as `totp_reset`, source `cli`). It clears TOTP + recovery
  codes **and Email 2FA** (an email-only account locked out by an email
  outage needs the same path), revokes sessions, and lets the user sign in
  with password only and re-enroll. There is no admin-panel action (CLI
  only, by design — this is a shell-operator recovery path).

## Threat model and honest limits

- TOTP is a **server-side login gate**. It does not protect E2EE keys: the
  identity key is still unwrapped by the password-derived key on the
  client, and a successful password login — which TOTP gates — is what
  releases it. It adds nothing against a malicious server, which supplies
  the web client code in the first place (see the threat-model boundary in
  `docs/SECURITY_CLAIMS.md`).
- It depends on the **raw clock**: a wrong server clock means valid codes
  are rejected. Recovery codes and the admin clock fix are the way out;
  widening the window silently would weaken replay resistance.
- A real-time phishing relay (victim types a fresh code into a fake login)
  defeats TOTP exactly as it defeats email codes; nothing here claims
  origin binding.
- Losing `TOTP_ENC_KEY` breaks all enrollments (fail-closed) until users
  reset via recovery codes/admin and re-enroll.
- The Electron bundled client uses this same web UI (`wire-bundled://`
  serving `public/`); its pre-connection renderer has no login/2FA code
  path, so there was nothing email-specific to fix there.

## Constants

| Constant | Value | Meaning |
|---|---|---|
| `TOTP_STEP_SECONDS` | 30 | RFC 6238 time step |
| `TOTP_DIGITS` | 6 | code length |
| `TOTP_WINDOW_STEPS` | 1 | accepted steps either side of now |
| `TOTP_CHALLENGE_TOKEN_BYTES` | 32 | random bytes in a login challenge id (256 bits, SHA-256-hashed at rest) |
| `RECOVERY_CODE_COUNT` | 10 | codes issued per enrollment |
| `RECOVERY_CODE_BYTES` | 10 | random bytes per recovery code (80 bits) |
| `TOTP_MAX_ATTEMPTS` | 5 | failures before challenge/account lockout |
