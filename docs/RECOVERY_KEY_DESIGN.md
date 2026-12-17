# Recovery Key design (roadmap 11.1 format/module; 11.2 enrolment; 11.3 recovery login)

Status: **11.1 (format + crypto module), 11.2 (enrolment: server table,
authenticated status/set/replace/remove endpoints, client service, and
Settings UI) and 11.3 (recovery start / verify-2fa / complete endpoints,
`recovery_attempts` table, recovery guard namespace, per-endpoint limiters,
the login-page recovery UI and the forced "set up a new Recovery Key" step)
are implemented.** The security claims for what exists are in
`docs/SECURITY_CLAIMS.md` ("Recovery Key (11.2 enrolment)", "Recovery Key
login (11.3)"), each with named tests. The 11.3 client work is pinned by
`tests/recovery-login-client.test.mjs` — test `client recovery login:
complete rewraps the SAME identity under the new password and sends no
public key` — and `tests/recovery-login-ui-browser.test.mjs` — test
`recovery login UI: fresh profile recovers with the key, keeps DM/group
history, forces a new key`; the server-side invariant that recovery cannot
change the identity public key is pinned by
`tests/recovery-login-server.test.mjs` — test `recovery login: the identity
public key cannot be changed by recovery`.

## What is still NOT built

- No password-reset flow, and no admin reset of a Recovery Key (or admin
  password reset at all).
- No Secret Key (stage 13). `docs/SECRET_KEY_DESIGN.md` is DESIGN ONLY, NOT
  BUILT: the account's key derivation, login, recovery and Settings are
  unchanged by that design. The recovery container deliberately gains no
  Secret Key entry (it wraps the identity independently).
- **No atomic Recovery Key replacement in recovery `/complete` or in identity
  rotation.** Today `/complete` deletes the old `recovery_keys` row and the
  client enrols a new Recovery Key afterwards (or the user acknowledges "no
  way back"), and identity rotation deletes the record with only a warning.
  The ROADMAP 08c proposal in `docs/SECRET_KEY_DESIGN.md` §8.5 — `/complete`
  carries the new Recovery Key record and replaces the old one in the same
  transaction; rotation while a Secret Key is on must carry and install the
  new record in the same transaction; the client shows and re-type-confirms
  the new key before the commit — is **DESIGN ONLY, NOT BUILT**. Everything
  else in this document remains the current behaviour.
- No QR code for the Recovery Key at any stage (roadmap rule 8: the only
  QR in the product is the server-generated TOTP enrolment QR; there is no
  client QR library). The key text is shown once, with copy and a
  text-file download in Settings.
- No change to existing identity wrappers, DM/group envelopes, AAD of
  existing messages, or existing HKDF labels, and no schema change beyond
  the one additive `recovery_keys` table below.
- Container entry types 2 and 3 are **reserved only** (see below).

## Recovery Key

- 32 random bytes (`RECOVERY_KEY_BYTES`) from the Web Crypto CSPRNG
  (`crypto.getRandomValues`).
- Text form: Crockford base32 (alphabet `0123456789ABCDEFGHJKMNPQRSTVWXYZ` —
  no I, L, O, U) of the 34-byte payload
  `keyBytes(32) || CRC-16/CCITT-FALSE(keyBytes) big-endian (2)`, encoded
  MSB-first in 5-bit groups: 55 characters (`RECOVERY_KEY_TEXT_LENGTH`),
  displayed in groups of 4 separated by `-` (last group 3 characters).
  272 payload bits fill 54 full 5-bit groups plus 2 bits of the 55th; the
  final character is canonical (its unused low 3 bits are zero) and the
  parser enforces that by re-encoding.
- CRC-16/CCITT-FALSE: polynomial `0x1021`, initial value `0xFFFF`, no input
  or output reflection, no final XOR. It detects every single-character
  substitution (each is a burst error of at most 5 bits, within a 16-bit
  CRC's guaranteed burst bound) and every adjacent-character transposition.
  Longer rearrangements (e.g. swapped 4-character groups) are detected
  unless their error pattern is a multiple of the polynomial — the tests
  pin a swapped-groups vector that is rejected; no stronger claim is made.
- Parsing is strict and constant-structure. Input is normalised by removing
  hyphens and whitespace and upper-casing (case-insensitive input; `I`/`L`/`O`
  aliases are **not** mapped — they are bad characters). Normalisation is
  **ASCII-only** (11.2 follow-up): only ASCII hyphen-minus/whitespace are
  stripped and only ASCII letters are upper-cased, so a non-ASCII character
  whose Unicode uppercase lands in the alphabet (e.g. U+017F, which
  uppercases to `S`) is rejected with `ERR_RECOVERY_KEY_CHARACTER` instead
  of being folded into a valid character. Three distinct
  typed errors, all raised before any server call could happen:
  - `ERR_RECOVERY_KEY_LENGTH` — normalised length is not 55 characters;
  - `ERR_RECOVERY_KEY_CHARACTER` — a character outside the Crockford alphabet;
  - `ERR_RECOVERY_KEY_CHECKSUM` — CRC mismatch or non-canonical final
    character (non-zero padding bits).
- There is no QR form of the key (rule 8 above). The enrolment flow
  displays exactly this text form once and offers copy/download of it.

## Key derivation

HKDF-SHA-256 over the 32 key bytes, salt = 32 zero bytes (the codebase
convention, cf. `deriveCredentials` in `public/js/crypto/credentials.js`),
two domain-separated infos, 32-byte outputs:

- wrap: info `Wire-Recovery-Wrap-v1` (`RECOVERY_WRAP_INFO_LABEL`) →
  `recoveryWrapKey`, used only client-side as the AES-256-GCM container key.
- auth: info `Wire-Recovery-Auth-v1` (`RECOVERY_AUTH_INFO_LABEL`) →
  `recoveryAuthKey`. The enrolment service sends this (base64) to the
  server, which stores only its SHA-256 (see Enrolment below). Knowing
  the auth output reveals nothing usable
  as the wrap key (distinct HKDF infos; tested).

## Container (the wrapped plaintext)

Canonical binary encoding (no JSON, no key-order ambiguity):

```text
container := magic(4) || version(1) || count(2, big-endian) || entry[count]
magic     := ASCII "WRC1"                (RECOVERY_CONTAINER_MAGIC)
version   := u8, RECOVERY_FORMAT_VERSION = 1
entry     := type(1) || flags(1) || length(4, big-endian) || data(length)
flags     := bit 0 (0x01) = MUST-UNDERSTAND; all other bits reserved, must be 0
```

Entry types:

| Type | Meaning | Status |
|---|---|---|
| 1 | Identity private key, PKCS#8 bytes | Implemented (`RECOVERY_ENTRY_IDENTITY`) |
| 2 | Account signing key (future FS) | Reserved, not implemented |
| 3 | Prekey-wrapping key (future FS) | Reserved, not implemented |

Must-understand rule: an entry whose type is not implemented here **and**
whose MUST-UNDERSTAND flag is set makes unwrap fail
(`ERR_CONTAINER_UNKNOWN_MUST_UNDERSTAND`); without the flag the entry is
skipped (carried in the parsed entry list, never interpreted). Rejected at
parse: duplicate types, truncation (header or entry overruns the buffer),
trailing bytes after the declared entries, an entry-count mismatch,
non-zero reserved flag bits, bad magic/version, and (at unwrap) a missing
type-1 entry.

## Wrapper record

AES-256-GCM, fresh random 12-byte IV per wrap, tag appended to the
ciphertext by WebCrypto. The additional authenticated data binds the record
to its account and identity, using the existing canonical field framing
(`encodeFields` in `public/js/crypto/groups/codec.js`: 1 type byte +
4-byte big-endian length + data per field):

```text
AAD := encodeFields(
         "Wire-Recovery-Key-v1",        purpose label (text)
         RECOVERY_FORMAT_VERSION,       format version (decimal text)
         userId,                        account user id (decimal text)
         identityPublicKeyBytes,        raw 32-byte X25519 public key
       )
```

Output record (what the `recovery_keys` table stores next to the public key):
`{ version: 1, iv: base64, ciphertext: base64 }`, plain JSON values.

## Wrap and unwrap

Module: `public/js/crypto/recovery-key.js`, reusing `encryptBytes` /
`decryptBytes` (`public/js/crypto/groups/aead.js`), `encodeFields` / `zero`
(`public/js/crypto/groups/codec.js`), and the HKDF pattern of
`credentials.js`.

- `wrapRecoveryContainer({ recoveryKeyBytes, userId, identityPublicKey,
  identityPrivateKeyPkcs8, extraEntries? })` — first derives the public
  key from the PKCS#8 bytes and refuses if it does not equal the supplied
  identity public key (never creates an unusable record). Builds the
  container (type 1 MUST-UNDERSTAND, plus any caller entries), derives the
  wrap key, encrypts with a fresh random IV, and returns the record. The
  production function **does not accept an `iv`** (11.2 follow-up; a passed
  `iv` property is ignored). The deterministic-IV path exists only as the
  clearly test-named `wrapRecoveryContainerWithDeterministicIvForTests`,
  for known-answer vectors; a static test fails if any app file under
  `public/js` references it.
- `unwrapRecoveryKey({ recoveryKey, record, userId, identityPublicKey })`
  accepts the key as 32 bytes or text, and returns secret material **only**
  after all of: text/bytes parse OK, record shape OK, AES-GCM verifies
  under the exact AAD, the container parses, and the type-1 PKCS#8 entry's
  derived public key equals `identityPublicKey`. Public-key derivation from
  PKCS#8 bytes follows the codebase's existing method (import the PKCS#8
  X25519 private key and export the public half, as in
  `publicKeyFromPkcs8` in `public/js/crypto/credential-migration.js`).
  Returns `{ containerVersion, entries, identityPrivateKeyPkcs8 }` with no
  partial material on any failure. **Two buffers, same secret:** the type-1
  entry's `entries[].data` and the separate `identityPrivateKeyPkcs8` are
  two distinct copies of the same PKCS#8 bytes — callers must zero both
  (the 11.2 enrolment service does, on every path).
- Error taxonomy: text parsing errors are distinct (above). All unwrap
  crypto/record failures — wrong key, wrong user, wrong public key, wrong
  version, tampered IV/ciphertext/AAD fields, truncated record — collapse
  to one generic typed error, `ERR_RECOVERY_UNWRAP_FAILED`, so a caller
  cannot expose an oracle distinguishing them. Container-structure errors
  are distinct typed errors but are only reachable after successful GCM
  authentication (i.e. only the key holder can produce them).

## Memory hygiene

Best effort only, stated honestly: intermediate `Uint8Array`s the module
owns (derived wrap/auth bytes, the built container plaintext, the parsed
container buffer, text-decoded key copies) are zeroed with `zero()` after
use. JavaScript may have copied bytes elsewhere (engine internals, the
caller's own buffers — the module never zeroes caller-owned arrays, and
callers should zero key bytes they no longer need). Nothing secret is ever
written to logs, error messages, `localStorage`/`sessionStorage`, or
IndexedDB by this module.

## Enrolment (11.2)

### Server table

One additive table, created in `ensureCredentialSchema`
(`database/credentialSchema.js`, the same home as the migration-ticket and
key-rotation tables, so `runMigrations` alone on an older database creates
it before its triggers):

```sql
CREATE TABLE IF NOT EXISTS recovery_keys (
  user_id INTEGER PRIMARY KEY,
  version INTEGER NOT NULL CHECK (version = 1),
  iv TEXT NOT NULL CHECK (length(iv) = 16),
  ciphertext TEXT NOT NULL CHECK (length(ciphertext) >= 24 AND length(ciphertext) <= 1368),
  public_key TEXT NOT NULL CHECK (length(public_key) = 44),
  recovery_auth_hash TEXT NOT NULL CHECK (
    length(recovery_auth_hash) = 64
    AND recovery_auth_hash NOT GLOB '*[^0-9a-f]*'
  ),
  created_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
-- plus triggers (credentialSchema style):
--   trg_recovery_keys_version_monotonic      (version never decreases)
--   trg_recovery_keys_public_key_write_once  (bound identity key never changes)
```

`iv` is the base64 of the 12-byte IV; `ciphertext` is bounded at 1024
decoded bytes (the service constant `RECOVERY_CIPHERTEXT_MAX_BYTES` in
`services/recoveryKey.service.js`; the CHECK length is its base64 size) —
a v1 container with its single 48-byte PKCS#8 entry is 77 bytes on the
wire, so the bound leaves headroom without letting the column grow.
`public_key` is the base64 identity public key the record is bound to.
`recovery_auth_hash` is the lowercase hex SHA-256 of the raw 32-byte
`recoveryAuthKey` — the codebase hash style (cf. `hashRecoveryCode` in
`services/totp.service.js`). `created_at` is written from the effective
clock (`effectiveSqlTimestamp` in `utils/clock.js`). **There is no secret
column**: the server never stores the Recovery Key or either derived key.

### Endpoints (all authenticated, all behind `recoveryKeySettingsRateLimiter`)

`recoveryKeySettingsRateLimiter` (`middleware/rateLimiter.js`) is a new
limiter in its own counter namespace: 10 requests per 10 minutes per user
(`userOrIpKey`), applied to all three routes after `authenticate` in
`routes/me.routes.js`. A restricted password-change token never reaches
these handlers (`authenticate` rejects non-session token types).

| Route | Success | Errors |
|---|---|---|
| `GET /api/me/recovery-key` | `200 {enabled, createdAt, version}` — and nothing else (`createdAt`/`version` are `null` when disabled) | `401` unauthenticated |
| `PUT /api/me/recovery-key` | `200 {success:true, enabled:true, createdAt, version}` | shape/auth/validation below |
| `DELETE /api/me/recovery-key` | `200 {success:true, enabled:false}` (idempotent after proof) | shape/auth below |

PUT body: `{current_auth_key, code?, recovery_auth_key, record:{version,
iv, ciphertext}, identity_public_key}`. `recovery_auth_key` must be strict
canonical base64 of exactly 32 bytes; `record.version` must be 1, `iv`
strict base64 of 12 bytes, `ciphertext` strict canonical base64 decoding
to 17..1024 bytes; `identity_public_key` strict base64 of 32 bytes equal
(constant-time) to the stored `identity_keys.public_key`. Malformed
payloads are `400` with code `invalid_request`; a malformed
`current_auth_key` is `400` "Current password is required"; a raw
`current_password` field is `400 raw_password_rejected`. On success the
hash and record are written in **one transaction** (single upsert), so a
replace atomically invalidates the previous Recovery Key's auth hash.

Account-shape gate for PUT/DELETE (the only reachable states are
`(auth_scheme, identity version)` pairs):

| Shape | Result |
|---|---|
| `(1, none)` and `(1, v1)` | `409 migrate_first` — log in again to upgrade |
| `(2, none)` | `409 no_identity` |
| `(2, v1)` (unreachable by construction) | `409 identity_v1`, refused defensively |
| `(2, v2)` | proceeds |
| `must_change_password = 1` (any shape) | `403 password_change_required` |

### Password/2FA proof, guard and limiter reuse

PUT/DELETE follow the disable-2FA convention exactly
(`verifyPasswordForTotp` + `verifyTotpOrRecovery` in
`services/settings.service.js` / `services/totp.service.js`):

- `current_auth_key` is bcrypt-verified like `changePassword`
  (`401` on mismatch). A wrong password does **not** count on the guard —
  that is the disable-2FA semantics (the guard counts code failures;
  password guessing is bounded by bcrypt and the new limiter).
- When `totp_enabled`, `code` (TOTP **or** a TOTP recovery code) is
  verified through **`verifyTotpOrRecovery` unchanged**, so failures
  count on the shared `totp_login_guard` row: missing/wrong codes count,
  5 failures in 15 minutes lock with `429`, a success clears the guard,
  replayed steps are refused, and a recovery code used here is consumed.
  The sharing is intentional and identical to disable/regenerate:
  hammering this endpoint locks login 2FA too, and vice versa.
  `SECRET_UNREADABLE` maps to the same `503` text as TOTP settings.
- Email-2FA-only accounts have no single-request code convention to reuse
  (disable-E-mail-2FA is password-only), so they take the password-only
  branch. Only `totp_enabled` accounts present a code.

Audit findings (what exists, what was reused, what was not):
`recordAdminAction` (`services/adminAudit.service.js`) writes the
**admin** audit trail (`admin_audit_log`, readable only behind
`adminOnly`), strips secret-looking detail keys, and must run inside the
change's transaction. It has one non-admin precedent
(`invite_register` with `adminId: null` from registration, which presents
as a server/CLI action in the admin list). 11.2 writes **no** audit row
for enrol/replace/remove: recording a user's own action there would
mislabel the actor (the caller is not an admin, and a `null` admin reads
as a CLI action). No other user-level audit log exists (TOTP
enable/disable and password change write none either; the closest
neighbour, `identity_key_rotations`, logs rotations only). 11.3 chose
option (a): a new user-owned `user_security_events` table (see below), so a
successful recovery, a recovery second-factor failure and the other
credential changes are audited for the account itself without mislabelling
an admin trail. The alternatives were (b) `recordAdminAction` with
`adminId: null` and an action/target-type that makes the actor explicit
despite the admin-trail presentation, and (c) extending `admin_audit_log`
with actor columns.

## Recovery login (11.3)

Three unauthenticated endpoints under `/api/auth/recovery`. Nothing issues
a session until the last one, and the Recovery Key itself never leaves the
browser: the client sends the derived `recoveryAuthKey` (base64, 32 bytes),
whose SHA-256 the server compares with the stored `recovery_auth_hash`.

| call | purpose | success |
| --- | --- | --- |
| `POST /api/auth/recovery/start` `{username, recovery_auth_key}` | verify the key, then either ask for the second factor or issue a ticket | `200 {status:'second_factor_required', method:'totp'\|'email', challengeId, expiresAtMs}` or `200 {status:'ticket', ticket, expiresAtMs, userId, identityPublicKey, record:{version,iv,ciphertext}}` |
| `POST /api/auth/recovery/verify-2fa` `{challengeId, code}` | check TOTP, TOTP recovery code or the email code | `200 {status:'ticket', ...}` |
| `POST /api/auth/recovery/complete` `{ticket, new_auth_key, new_kdf_salt, new_kdf_iterations, identity}` | atomically set the new password and re-wrap the identity | `200` + the normal login body and session `token` |

Error contract (all bodies are generic; `Cache-Control: no-store` on every
response):

| status | code | when |
| --- | --- | --- |
| 400 | `invalid_request` | missing/wrong-typed fields, a non-canonical 32-byte key, a malformed identity wrapper or iterator count |
| 400 | `salt_reuse` | `new_kdf_salt` equals the account's current salt |
| 400 | `public_key_not_accepted` | the completion names a public key (`identity.publicKey` or `identity_public_key`) — recovery must not change it |
| 401 | `recovery_failed` | unknown user, no recovery record, wrong key — one byte-identical body |
| 401 | `invalid_code` | wrong TOTP/recovery/email code, expired challenge, or a code whose challenge was replaced |
| 401 | `invalid_ticket` | ticket unknown, used or expired |
| 409 | `email_2fa_unavailable` | the account uses Email 2FA but `EMAIL_ENABLED=false` (fail closed, names the `totp reset` escape hatch) |
| 409 | `stale_ticket` | the recovery record changed after the ticket was issued (Replace or identity rotation mid-flow) |
| 429 | `locked` | recovery second-factor lockout (5 failures, 15 minutes) |
| 429 | `resend_cooldown` | the email code was requested again within 60 s |
| 429 | limiter message | 20 starts / 20 verifies / 20 completions per IP per 10 minutes, 100 starts per username per hour |
| 503 | `email_2fa_unavailable` | the mail send itself failed |

### Client flow and copy (11.3)

The login card gains one quiet text button under the password field:
**"Forgot password? Use your Recovery Key"**. It opens a card titled
**"Recover your account"** with a username field, a Recovery Key textarea
(placeholder "Recovery Key") and the hint "The key has 55 characters in
groups of four. Spaces, dashes and lower-case letters are fine."; the
primary action is **Continue**. A local parse failure (:55 characters, the
CRC, the base32 alphabet) is refused before any request with one message:
"That does not look like a Recovery Key. It has 55 characters in groups of
four; check it for typos."

If the account has a second factor, the next card is **"Two-factor
authentication"** with either "Enter the 6-digit code from your
authenticator app, or a recovery code." or "We sent a 6-digit verification
code to the email address on the account."; the action is **Verify** and
**Start again** returns to the first card.

The last card is **"Choose a new password"**: new password + confirm (the
same 12-character minimum as registration, a fresh KDF salt, the identity
re-wrapped under it), action **Set password and sign in**. The card
explains that other devices must sign in again and that a new Recovery Key
is set up afterwards. Every crypto step happens in
`public/js/crypto/recovery-service.js` — parse, HKDF, local unwrap,
public-key check, re-wrap, and a decrypt round-trip of its own wrapper
before the single `complete` POST; all owned buffers are zeroed and the key
text never enters a request, storage or the console. A `wrong key`/tampered
record/self-check failure message is generic and nothing is sent. An expired
or used ticket shows the server's "This recovery has expired or was already
used. Start again." and the card offers **Start again** / **Back to sign
in**.

After a successful recovery the app adopts the returned session, marks the
just-written `recovered` event as seen (no "was this you?" notice for the
user's own action), and then forces the new-key step: a blocking dialog
titled **"Set up a new Recovery Key"** explaining that the used key is
spent and that without a new one nobody, including the admin, can recover
the encrypted history. Its two ways out are **Set up Recovery Key** (the
same password-confirmed, retype-3-groups flow as Settings) or the explicit
**"I understand I will have no way back"** acknowledgement. The step is
derived from the security-event log (`takeForcedRecoveryKeyRequirement` in
`public/js/core/security-events.js`), so it also appears on the first
reload after recovering and disappears once an enrolment event makes it
moot; the acknowledgement is remembered per account + server for that
recovery event only.

### Proposed change (13.2, ROADMAP 08c) — atomic new Recovery Key record

**Status: proposed, DESIGN ONLY, NOT BUILT.** This subsection is the only
part of this document that is not current behaviour; everything above
remains an accurate description of what ships today.

The proposal (owner follow-up 4b, 2026-12-17; full evaluation in
`docs/SECRET_KEY_DESIGN.md` §8.5) closes the record-less window between a
successful `/complete` and the later enrolment:

- `POST /api/auth/recovery/complete` gains `new_recovery_key`:
  `{version, iv, ciphertext, recovery_auth_hash}` (the server binds the
  record's public key to the account's current identity public key; recovery
  still cannot change it). The field is required — recommended for **all**
  accounts, one path, pending owner confirmation — and a malformed or
  re-enrolled record is refused before the ticket is consumed. The old
  record is replaced in the same transaction as the password change and the
  identity re-wrap; after a successful commit the account always has a
  Recovery Key row.
- The client generates the new Recovery Key, wraps the identity, self-checks,
  **shows the new key and requires the re-type confirmation before sending
  `/complete`**. The post-completion forced "Set up a new Recovery Key"
  dialog and the "I understand I will have no way back" acknowledgement are
  removed (there is nothing left to force: the record is already installed).
- If the ticket expires before the commit, nothing changed: the old Recovery
  Key is still valid and the old password still applies, so the user starts
  again with the old key.
- Identity rotation while a Secret Key is on follows the same rule (follow-up
  4a): the request carries the new record bound to the new identity public
  key, the server rejects without it, and the old record is replaced in the
  same transaction. For an account with no Secret Key, rotation keeps the
  current delete-and-warn behaviour.
- The current window this closes: from the `/complete` commit (old record
  deleted) until a later `PUT /api/me/recovery-key` (or an acknowledgement),
  the account has no `recovery_keys` row; closing the app or a failed fetch
  in between leaves it without a recovery path. See `docs/SECRET_KEY_DESIGN.md`
  §8.5 for the exact window and the test anchors.

### `recovery_attempts`

One row per account mid-flow (additive table; `user_id` is the primary key
with `ON DELETE CASCADE`):

```sql
CREATE TABLE IF NOT EXISTS recovery_attempts (
  user_id INTEGER PRIMARY KEY,
  challenge_hash TEXT CHECK (
    challenge_hash IS NULL OR (
      length(challenge_hash) = 64
      AND challenge_hash NOT GLOB '*[^0-9a-f]*'
    )
  ),
  challenge_method TEXT CHECK (
    challenge_method IS NULL OR challenge_method IN ('totp', 'email')
  ),
  challenge_expires_at_ms INTEGER,
  email_challenge_id INTEGER,
  ticket_hash TEXT CHECK (
    ticket_hash IS NULL OR (
      length(ticket_hash) = 64
      AND ticket_hash NOT GLOB '*[^0-9a-f]*'
    )
  ),
  ticket_expires_at_ms INTEGER,
  ticket_used_at_ms INTEGER,
  recovery_auth_hash TEXT CHECK (
    recovery_auth_hash IS NULL OR (
      length(recovery_auth_hash) = 64
      AND recovery_auth_hash NOT GLOB '*[^0-9a-f]*'
    )
  ),
  guard_fails INTEGER NOT NULL DEFAULT 0 CHECK (guard_fails >= 0),
  guard_locked_until_ms INTEGER NOT NULL DEFAULT 0 CHECK (guard_locked_until_ms >= 0),
  guard_window_started_ms INTEGER NOT NULL DEFAULT 0 CHECK (guard_window_started_ms >= 0),
  updated_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  -- A challenge is either absent, or complete for one method.
  CHECK (
    (challenge_hash IS NULL AND challenge_method IS NULL AND challenge_expires_at_ms IS NULL AND email_challenge_id IS NULL)
    OR (challenge_hash IS NOT NULL AND challenge_method = 'totp' AND challenge_expires_at_ms > 0 AND email_challenge_id IS NULL)
    OR (challenge_hash IS NULL AND challenge_method = 'email' AND challenge_expires_at_ms > 0 AND email_challenge_id > 0)
  ),
  -- A ticket is either absent or complete (hash + expiry).
  CHECK (
    (ticket_hash IS NULL AND ticket_expires_at_ms IS NULL AND ticket_used_at_ms IS NULL)
    OR (ticket_hash IS NOT NULL AND ticket_expires_at_ms > 0)
  )
);

CREATE INDEX IF NOT EXISTS idx_recovery_attempts_challenge ON recovery_attempts(challenge_hash);
CREATE INDEX IF NOT EXISTS idx_recovery_attempts_ticket    ON recovery_attempts(ticket_hash);
CREATE INDEX IF NOT EXISTS idx_recovery_attempts_email     ON recovery_attempts(email_challenge_id);
```

Challenges are 256-bit opaque tokens; only their SHA-256 (`challenge_hash`/`ticket_hash`, 64 hex) is
stored. The TOTP challenge lives `RECOVERY_TOTP_CHALLENGE_TTL_MINUTES` = 5
minutes; the ticket lives `RECOVERY_TICKET_TTL_MINUTES` = 10 minutes and is
single-use (`ticket_used_at_ms` CAS). The email path reuses the existing
`email_2fa_codes` row (its `challengeId` is stored as
`email_challenge_id`) and inherits its 10-minute expiry and 60-second
resend cooldown. Every expiry uses the server effective clock
(`effectiveNowMs`), never the request clock.

### Why the flow is shaped this way

- **No hard per-account start lock.** The Recovery Key has 256 bits, so a
  start lock would only let an attacker deny recovery to an account it does
  not own. Load is bounded per IP (20 / 10 min) and per username (100 /
  hour, which also caps work done for a name that does not exist); the only
  account-level lock is the second-factor lockout.
- **Generic 401 with equal cost.** Unknown user, no record and wrong key
  return the identical body after ONE joined account query and ONE
  constant-time comparison (a fixed dummy hash when there is nothing to
  compare). Measured medians stay within a 0.6 ms spread locally; the
  timing test allows 15 ms (`tests/recovery-login-timing.test.mjs`).
- **Second factor matches login exactly.** TOTP wins when both TOTP and
  Email 2FA are on, TOTP steps are single-use via
  `totp_secrets.last_accepted_step`, recovery codes are single-use, email
  codes use `email_2fa_codes`; Email 2FA fails closed when delivery is off.
  Failures are counted in a SEPARATE guard namespace
  (`GUARD_NAMESPACE_RECOVERY` in `services/totp.service.js`) stored in this
  table's `guard_*` columns: a recovery brute force cannot lock normal
  login and a login lockout cannot block recovery (both directions pinned
  by tests). The login namespace keeps `totp_login_guard` byte-for-byte.
- **One transaction on completion.** CAS-consume the ticket, refuse salt
  reuse, CAS the credentials on the old `password_hash`, re-wrap the SAME
  identity (the v2 wrapper carries no public key, so the key pair cannot
  change), CAS-delete the recovery record the flow was verified against
  (Replace mid-flow keeps the newer record and rolls back with
  `stale_ticket`), clear `must_change_password`, bump `token_version`
  (all old sessions die), delete the flow row plus leftover `email_2fa_codes`
  and `totp_challenges`, and write the `recovered` security event — all or
  nothing. Sockets are disconnected after commit and the response is a
  normal login body, so the user is signed in on the recovered identity.
- **No identity key means no recovery.** The recovery record is only
  written for scheme-2 accounts with an identity; recovery cannot create a
  missing identity (that would be a different, unimplemented flow).

### Threat limits

Anyone holding the Recovery Key can take the account over: that is the
point of a recovery credential. With TOTP/Email 2FA on, the key alone only
unlocks a challenge and produces `recovery_2fa_failed` events on wrong
codes. Holding both the key and a copy of the server database lets the
holder decrypt whatever the identity key can decrypt (as with the password
+ database case). Losing both the password and the key still loses the
history. The start-step timing claim covers the three failure shapes only.

### Lifecycle

- **Identity rotation deletes the record in the same transaction**
  (`rotateIdentityKey` in `controllers/me.controller.js`): the UPDATE of
  `identity_keys`, the `identity_key_rotations` INSERT and the
  `recovery_keys` DELETE commit or roll back together (pinned by a
  trigger-injected failure test).
- **Password change leaves the record valid**: the AAD binds user id +
  identity public key, and the auth hash is over the Recovery Key — neither
  depends on the password (see `changeCredentialsV2` in
  `services/user.service.js`, untouched).
- **Account deletion cascades** via the FK `ON DELETE CASCADE`.

### What the server stores and never receives

Stored: the wrapped record (version/iv/ciphertext), the bound identity
public key, `SHA-256(recoveryAuthKey)`, `created_at`. Never received (and
never logged — a test captures server logs around a full enrolment):
the Recovery Key text or bytes, and the HKDF wrap key. Only
`recovery_auth_key` (base64 of the 32-byte auth output) and the wrapped
record travel in the PUT body, pinned by a real-browser network-capture
test that records every fetch URL/body during set-up and searches for
the key and wrap key in base64, base64url and hex forms.

### Client service and UI

`public/js/crypto/recovery-service.js` is the **only** app importer of
`recovery-key.js` (static tests pin the single importer and that no app
code references the deterministic-IV test export). Set-up/replace:
derive `current_auth_key` from the typed password; fetch the server
identity record and unwrap it with the password to raw PKCS#8 (the
`prepareCredentialChange` pattern), requiring wrapper v2; derive the
public key from the PKCS#8 (`publicKeyBytesFromPkcs8`) and require it to
match the server record; generate the key, `wrapRecoveryContainer`, then
**round-trip self-check** (`unwrapRecoveryKey` must return the identical
PKCS#8) before the key is shown or sent. The Settings UI then shows the
key once (copy + text download, no QR), requires retyping 3 randomly
chosen groups correctly, and only then PUTs. All service-owned buffers —
including **both** unwrap return copies — are zeroed best-effort; key
material never touches storage or logs, and the displayed key is cleared
from the page on save/cancel/close.

Settings → Security shows `Recovery Key: not set` or
`Recovery Key: set on <date>`, with Set up/Replace/Remove behind a
password (+2FA code when enabled) panel, and a one-line reason with the
buttons disabled when enrolment is impossible (scheme 1, v1 wrapper, no
identity yet; a forced password change is refused by the server with
`password_change_required`). The first-identity offer appears once after
the first identity creation (hooked in `initializeIdentity` in
`public/js/core/auth.js`, fire-and-forget after `onSuccess` so it can
never block login; also set when a migration creates the first identity),
is skippable, and is remembered per user+server in localStorage
(`wire.recovery-key.offer-dismissed.v1`, no secret material).

## Tests

`tests/recovery-key.test.mjs` with literal vectors in
`tests/fixtures/recovery-key-vectors.json`. An independent oracle in the
test (Node `crypto`: `hkdfSync`, `createCipheriv`, plus spec-level
reimplementations of the CRC, base32, container and AAD framings) must
reproduce the fixture bytes from the spec alone, and the module must match
the fixture. Negative matrix, container rules, two-generates-differ, and
1000-wrap IV-uniqueness sanity are covered there, plus static tests that
`recovery-service.js` is the only app importer of the module and that no
app code imports the deterministic-IV test export.

11.2 adds: `tests/recovery-service.test.mjs` (mocked fetch/identity:
happy path and exact PUT shape, pubkey-mismatch abort, corrupted-record
self-check refusal, wrong-password and `migrate_first` failures, retype
groups, buffer zeroing, storage scan), `tests/recovery-key-server.test.mjs`
(real server: status shape, replace-invalidates-hash, DELETE, all four
account shapes + forced-change/restricted token, wrong password,
TOTP happy path, guard counting to `429 LOCKED`, strict validation
matrix incl. the 1024-byte bound, password-change-keeps-record,
rotation-deletes + rollback injection, cascade, limiter, secret-free
logs), and `tests/recovery-key-ui-browser.test.mjs` (real Chromium:
first-identity offer once + skip, Settings set-up with typo-blocking
retype, reload status-only, replace/remove, the 2FA variant, storage
scan after the flow, and the full network capture).
