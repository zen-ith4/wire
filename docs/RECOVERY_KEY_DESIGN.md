# Recovery Key design (roadmap 11.1 format/module; 11.2 enrolment; 11.3 recovery login; 11.4 atomic replacement)

Status: **13.2a (all accounts use login scheme 3, identity wrapper v3 and the
scheme-3 KDF; recovery enrolment/login/rotation follow the same scheme) and
13.2b (Secret Key server enforcement + client service layer) and 13.2c (the
`SECRET_KEY_UPGRADE_ENABLED` kill switch for new exposure only, default
`false`; enable/rotate 404 while off, disable and existing-account login/
recovery/rotation always available; no UI) and 13.3a (bundled Secret Key
storage/IPC), 13.3b (Secret Key login surface) and 13.3d (forced-new-Secret-Key
recovery UI) are implemented,
following 11.1 (format + crypto module), 11.2 (enrolment: server table,
authenticated status/set/replace/remove endpoints, client service, and
Settings UI) and 11.3 (recovery start / verify-2fa / complete endpoints,
`recovery_attempts` table, recovery guard namespace, per-endpoint limiters,
the login-page recovery UI) and 11.4 (atomic Recovery Key replacement in
`/complete`, the new-key card shown and re-typed before the commit, and atomic
replacement on identity rotation).** The security claims for
what exists are in `docs/SECURITY_CLAIMS.md` ("Recovery Key (11.2
enrolment)", "Recovery Key login (11.3/11.4)", and "Secret Key server
enforcement and client service (13.2b, flag off by default)", "Secret Key
bundled storage and IPC (13.3a, dark)", "Secret Key login surface (13.3b)"
and "Secret Key forced recovery UI (13.3d)"), each with
named tests. The 13.2b changes are: DELETE is refused with 409
`recovery_key_required` while the Secret Key is on (allowed again after
disable), `/complete` on a flag-1 account requires `new_secret_key: true`
(409 `secret_key_required`, ticket untouched; flag-0 plus any presence of the
field is 400 `secret_key_not_enabled`) and records
`secret_key_recovery_reset` on the forced path, and identity rotation
preserves `secret_key_enabled` while atomically replacing the record under the
existing 11.4 rule. The client service layer (`recovery-service.js` forced
retry with `reuseRecoveryKey`/`confirmSecretKey`) is built; 13.3d adds the
forced-new-SK recovery UI (web + bundled; claims in `docs/SECURITY_CLAIMS.md`,
"Secret Key forced recovery UI (13.3d)"), 13.3b adds the login surface, and
the Settings/onboarding/enable/rotate/disable/show UI remains 13.3c. 13.3a
adds the bundled-client Secret Key storage + IPC layer dark (no UI caller, no
`public/` change; claims in `docs/SECURITY_CLAIMS.md`, "Secret Key bundled
storage and IPC (13.3a, dark)"). The DELETE guard, forced `/complete` contract and identity-rotation
preservation are pinned by `tests/secret-key-server.test.mjs` — tests
`secret-key server: rotate changes the Secret Key with CAS/event/revocation;
disable returns to zero slot; Recovery Key delete is refused while on and
allowed after` and `secret-key server: /complete on a flag-1 account requires
new_secret_key:true, keeps the ticket on 409, then atomically resets
credentials and events` — and by `tests/secret-key-e2e.test.mjs` — test
`secret-key e2e: real server + real client service cover enable, login,
rotate, forced recovery and disable`. The 11.3/11.4 client work is pinned by
`tests/recovery-login-client.test.mjs` —
test `client recovery login: prepare builds the new key record locally and
sends NOTHING` — and `tests/recovery-login-ui-browser.test.mjs` — test
`recovery login UI: fresh profile recovers with the key, shows the new key
before /complete, keeps history`; the server-side invariant that recovery
cannot change the identity public key is pinned by
`tests/recovery-login-server.test.mjs` — test `recovery login: the identity
public key cannot be changed by recovery`. The atomic replacement on
completion is pinned by `tests/recovery-login-server.test.mjs` — tests
`recovery login: no second factor completes in one transaction and spends the
key` and `recovery login: a failed replacement write rolls back password,
wrapper, ticket and old record` — and the one on identity rotation by
`tests/recovery-key-server.test.mjs` — test `recovery server: identity
rotation atomically replaces the recovery record with one bound to the new
key`.

## What is still NOT built

- No password-reset flow, and no admin reset of a Recovery Key (or admin
  password reset at all).
- **Secret Key UI is partly built (13.3a/13.3b/13.3d); 13.3c remains.**
  ROADMAP 13.1 built the Secret Key format and scheme-3 derivation primitives
  (`docs/SECRET_KEY_DESIGN.md`), 13.2a made scheme 3 the only live account/
  login/recovery scheme, and 13.2b/13.2c built the server state machine (the
  env flag gates only new enable/rotate; disable is always mounted), recovery
  enforcement, Recovery Key DELETE guard and the client service layer. 13.3a
  added the bundled Secret Key storage + IPC layer (dark at landing), 13.3b
  added the web/bundled login surface including saved-key login, and 13.3d
  added the forced-new-Secret-Key recovery screen on web and bundled
  (`tests/secret-key-ui-browser.test.mjs`,
  `tests/recovery-secret-key-ui-browser.test.mjs`). What is still missing is
  13.3c: Settings Secret Key section, onboarding, enable/rotate/disable/show,
  web credential prompts for password-change/recovery-key actions, saved-key
  management in Settings, `/api/me/reauth`, `GET /api/me/secret-key`, event
  labels and the flag flip. The recovery container deliberately has no Secret
  Key entry (it wraps the identity independently).
- **No record-less state after recovery or rotation.** `/complete` and
  identity rotation now replace an existing `recovery_keys` row in the same
  transaction, so an account that had a Recovery Key still has one after
  either action. There is no post-recovery forced "set up a new Recovery Key"
  step and no "I understand I will have no way back" acknowledgement; the old
  forced-step symbols were removed. The Secret Key parts of
  `docs/SECRET_KEY_DESIGN.md` §8.5 are built at the server/service layer in
  13.2b (forced new Secret Key behind the flag, enable prerequisite, DELETE
  guard, rotation preserving the flag, event kinds); 13.3d adds the forced
  new Secret Key recovery screen before the forced retry commit, so a
  Secret-Key account is shown and re-types its new Secret Key before recovery
  completes, while enable/rotate UI, Settings and onboarding remain 13.3c.
  - Identity rotation has no product UI in this tree (13.3c); the server
    contract and the tested client helpers (`prepareRotationRecoveryKey`,
    `submitIdentityRotation`) are what ships.
  - The `recovery_keys` table and columns are unchanged. The existing
    `trg_recovery_keys_public_key_write_once` trigger was adjusted (not
    duplicated) so the row's `public_key` may move to the account's new
    identity public key during a rotation, while any other direct change is
    still refused.
- No QR code for the Recovery Key at any stage (roadmap rule 8: the only
  QR in the product is the server-generated TOTP enrolment QR; there is no
  client QR library). The key text is shown once, with copy and a
  text-file download in Settings.
- No change to DM/group envelopes, AAD of existing messages, or the
  Recovery Key labels. 13.2a switched account identity wrappers to v3;
  the `recovery_keys` table is unchanged.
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
  `publicKeyBytesFromPkcs8` in `public/js/crypto/recovery-key.js`).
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
(`database/credentialSchema.js`, the same home as the identity-key rotation
table, so `runMigrations` alone on an older database creates it before its
triggers):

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
--   trg_recovery_keys_public_key_write_once  (public_key may only change to a
--                                             key already present in identity_keys
--                                             for the same user)
```

The `trg_recovery_keys_public_key_write_once` trigger is the 11.4 adjustment:
it still refuses any direct `UPDATE` that changes `public_key` to a key the
account does not own, but it now permits the in-transaction move from the old
identity public key to the new one during identity rotation (`identity_keys`
is updated first in the same transaction). No new trigger, table or column was
added.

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
| `DELETE /api/me/recovery-key` | `200 {success:true, enabled:false}` (idempotent after proof) | shape/auth below; **409 `recovery_key_required`** while a Secret Key is on (13.2b) |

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

Account-shape gate for PUT/DELETE:

| Shape | Result |
|---|---|
| non-scheme-3 row (PUT and DELETE) | `409 scheme_unsupported` — refused defensively |
| `must_change_password = 1` (PUT and DELETE) | `403 password_change_required` |
| scheme 3, no identity (PUT only) | `409 no_identity` |
| scheme 3, non-v3 identity (PUT only; unreachable by construction) | `409 identity_v1`, refused defensively |
| scheme 3, v3 identity (PUT) | proceeds |

**13.2b DELETE guard:** when `secret_key_enabled = 1`, DELETE returns 409
`recovery_key_required` with message `This account uses a Secret Key. Turn it
off before removing the Recovery Key.` (`deleteRecoveryKey` checks the flag
inside its transaction; no row is deleted and no `recovery_key_removed` event
is written). After the Secret Key is disabled, DELETE proceeds and records
`recovery_key_removed`. The guard runs after the current-password/TOTP proof;
a wrong password/TOTP fails with the existing responses first. Pinned by
`tests/secret-key-server.test.mjs` — test `secret-key server: rotate changes
the Secret Key with CAS/event/revocation; disable returns to zero slot;
Recovery Key delete is refused while on and allowed after`.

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
| `POST /api/auth/recovery/complete` `{ticket, new_auth_key, new_kdf_salt, new_kdf_iterations, identity, new_recovery_key:{recovery_auth_key, record:{version, iv, ciphertext}, identity_public_key}, new_secret_key?: boolean}` | atomically set the new password, re-wrap the identity and **replace** the Recovery Key record; `new_secret_key` is the 13.2b forced-Secret-Key flag | `200` + the normal login body and session `token` |

Error contract (all bodies are generic; `Cache-Control: no-store` on every
response):

| status | code | when |
| --- | --- | --- |
| 400 | `invalid_request` | missing/wrong-typed fields, a non-canonical 32-byte key, a malformed identity wrapper, iterator count, or malformed `new_recovery_key` |
| 400 | `salt_reuse` | `new_kdf_salt` equals the account's current salt |
| 400 | `public_key_not_accepted` | the completion names a public key (`identity.publicKey` or `identity_public_key`) — recovery must not change it |
| 400 | `recovery_key_record_required` | `new_recovery_key` is missing from `/complete` (a recovery ticket only exists for an account with a record; the old record is never deleted without a replacement) |
| 400 | `recovery_key_reuse` | the replacement's `recovery_auth_key` hashes to the same value as the old record (a genuinely new key is required) |
| 401 | `recovery_failed` | unknown user, no recovery record, wrong key — one byte-identical body |
| 401 | `invalid_code` | wrong TOTP/recovery/email code, expired challenge, or a code whose challenge was replaced |
| 401 | `invalid_ticket` | ticket unknown, used or expired |
| 409 | `email_2fa_unavailable` | the account uses Email 2FA but `EMAIL_ENABLED=false` (fail closed, names the `totp reset` escape hatch) |
| 409 | `public_key_mismatch` | `new_recovery_key.identity_public_key` is not the account's current identity public key |
| 409 | `secret_key_required` | **13.2b:** `secret_key_enabled = 1` and `new_secret_key !== true`; ticket/account/record untouched |
| 409 | `stale_ticket` | the recovery record changed after the ticket was issued (Replace or identity rotation mid-flow) |
| 400 | `secret_key_not_enabled` | **13.2b:** `secret_key_enabled = 0` and the `new_secret_key` property is present at all (even `false`); ticket/account/record untouched |
| 429 | `locked` | recovery second-factor lockout (5 failures, 15 minutes) |
| 429 | `resend_cooldown` | the email code was requested again within 60 s |
| 429 | limiter message | 20 starts / 20 verifies / 20 completions per IP per 10 minutes, 100 starts per username per hour |
| 503 | `email_2fa_unavailable` | the mail send itself failed |

### Secret Key interaction on `/complete` (13.2b; account state, not the env switch)

`new_secret_key` is optional and must be a boolean if present (else 400
`invalid_request`); absent means `false`. The check runs inside the
completion transaction, before the ticket is consumed and before any write:

- account `secret_key_enabled = 1` + `new_secret_key !== true` → 409 `secret_key_required` (`This
  account has a Secret Key. Create a new one to finish recovering.`). The
  ticket, attempts, users row, identity row, recovery record and event log
  stay byte-identical; the client may retry with `new_secret_key: true` and
  a new Secret Key within the ticket lifetime.
- account `secret_key_enabled = 0` + **any** presence of the property (including `false`) → 400
  `secret_key_not_enabled` (`This account does not use a Secret Key. Leave it
  off; you can turn it on later in Settings.`); also no writes and no ticket
  consumption. The shipped client omits the field on the zero-slot attempt,
  so the ordinary 11.4 flow is unchanged.
- account `secret_key_enabled = 1` + `new_secret_key: true` → the completion commits the new
  password/salt, re-wrapped identity, replacement Recovery Key record, ticket
  consumption and both `recovered` and `secret_key_recovery_reset` events in
  one transaction; the old password, old Secret Key and old Recovery Key stop
  working.

Pinned by `tests/secret-key-server.test.mjs` — tests `secret-key server:
/complete on a flag-1 account requires new_secret_key:true, keeps the ticket
on 409, then atomically resets credentials and events` and `secret-key server:
/complete on a flag-0 account refuses new_secret_key:false/true with 400 and
the field-less shipped flow still succeeds`, and by
`tests/secret-key-e2e.test.mjs` — test `secret-key e2e: real server + real
client service cover enable, login, rotate, forced recovery and disable`.
The `new_secret_key` field is a client attestation; the server cannot
cryptographically verify that the wrapper was derived with a non-zero slot
(`docs/SECRET_KEY_DESIGN.md` §8.2, §14).

### Client flow and copy (11.3/11.4)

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

The next card is **"Choose a new password"**: new password + confirm (the
same 12-character minimum as registration, a fresh KDF salt, the identity
re-wrapped under it), action **Continue**. The card explains that other
devices must sign in again and that a new Recovery Key is shown next.

On **Continue**, `prepareRecoveryLogin` in
`public/js/crypto/recovery-service.js` does all crypto locally and sends
**nothing**: parse, HKDF, local unwrap of the old record, public-key check,
re-wrap the SAME identity under the new password, a decrypt round-trip of
its own wrapper, generate a fresh Recovery Key, wrap the identity into the
new WRC1 record bound to the same public key, a round-trip self-check with
the new key, and derivation of both new auth keys. Only after all of that
succeeds does the next card appear, **"Save your new Recovery Key"**: it shows
the new key once (copy, text-file download, no QR) and requires retyping 3
randomly chosen groups (`verifyRecoveryKeyCheckGroups`) before the primary
button **"Save key and finish recovery"** becomes the single `complete` POST
(`submitRecoveryLogin`). A wrong retype or any local failure sends no
request; a 4xx refusal on the first `/complete` re-enables the card and keeps
the pending key for a retry with the same key; network/5xx/`invalid_ticket`
failures on that first call are ambiguous because the server may have
committed, so the UI switches to the sign-in card explaining that the new
password and Recovery Key may already be active. All owned buffers are
zeroed and the key text never enters a request, storage or the console. An
expired or used ticket on the first `/complete` shows the server's "This
recovery has expired or was already used. Start again." and the card offers
**Start again** / **Back to sign in**.

**13.2b service layer for a Secret Key account:** the initial
`submitRecoveryLogin` omits `new_secret_key`; a 409 `secret_key_required`
surfaces as `RecoveryLoginError` (code/status), and the forced retry is
`prepareRecoveryLogin({recoveryKeyText, ticket, newPassword, secretKeyBytes,
reuseRecoveryKey: pending, confirmSecretKey})`: it keeps the same pending new
Recovery Key/salt/auth key, re-derives `new_auth_key`, re-wraps the identity
under the new Secret Key, self-checks, records `secretKeyConfirmed` only when
the callback returns the shown key text, and `submitRecoveryLogin` then sends
`new_secret_key: true`. A forced pending without confirmation refuses locally
with `confirmation_required` and sends nothing; malformed or cross-account
reuse refuses `invalid_pending` without mutating the old pending. **13.3d**
renders the forced-new-Secret-Key card only after the 409, with the exact
one-time display, loss warning, format hint, web warning (web only), 3-group
re-type confirmation and disabled confirm until all groups match;
`pickSecretKeyCheckGroups`/`verifySecretKeyCheckGroups` implement the check,
the pending new Recovery Key/salt and new Secret Key slot are reused on retry
and restart, and the retry sends `new_secret_key: true` only after
confirmation. Leaving the card sends nothing; a definitive forced-retry
`invalid_ticket` keeps the card read-only with the candidate key and starts
nothing, while network/5xx after sending the retry is ambiguous and shows the
three-secret copy; a local identity failure after the forced commit shows the
three-secret message. On bundled protected storage the new key is saved after
success (replacing the old record); a store refusal clears the old record;
web stores nothing and calls no Electron API. Pinned by
`tests/recovery-secret-key-ui-browser.test.mjs` (9 tests, listed in
`docs/SECURITY_CLAIMS.md` "Secret Key forced recovery UI (13.3d)") and
`tests/secret-key-client.test.mjs`
— tests `recovery: zero-slot initial prepare submits without new_secret_key`,
`recovery: forced new Secret Key retry reuses the same Recovery Key and
requires confirmation`, `recovery: missing confirmSecretKey in forced flow
throws confirmation_required and sends nothing`, and `recovery: malformed
reuse pending fails invalid_pending and does not mutate the old pending`.

After a successful `complete`, the app adopts the returned session, marks the
just-written `recovered` event as seen (no "was this you?" notice), and goes
straight to the app: **there is no post-recovery forced new-Recovery-Key step
and no acknowledgement** any more. A Secret-Key account passes the 13.3d
forced-new-Secret-Key card *before* the forced retry commit, not after it.
The atomic replacement is in the same transaction as the password change and
identity re-wrap:

- `POST /api/auth/recovery/complete` always requires `new_recovery_key`
  (a recovery ticket exists only when the account has a `recovery_keys` row),
  shaped
  `{recovery_auth_key, record:{version, iv, ciphertext}, identity_public_key}`
  (no top-level public key; the old `completeRecoveryLogin` helper was
  removed). The server verifies the old record's auth hash and public key,
  requires the replacement auth key to differ (`recovery_key_reuse` otherwise)
  and `identity_public_key` to equal the current identity public key
  (`public_key_mismatch` otherwise), then CAS-replaces the row
  (`UPDATE ... WHERE user_id = ? AND recovery_auth_hash = ? AND public_key = ?`
  with a one-row check). If the record disappeared after the ticket was
  issued, the transaction returns `stale_ticket` and nothing is written.
- No `recovery_key_replaced` or other event kind was added: the transaction
  still writes only the existing `recovered` event (for `/complete`) or
  `identity_rotated` event (for rotation).
- If the ticket expires, the key was replaced mid-flow, or any statement
  fails/rolls back before the commit, nothing changed: the old Recovery Key
  and old password still apply, so the user can start again with the old key.
- The client helper for rotation, `prepareRotationRecoveryKey`, builds and
  self-checks the new record bound to the **new** identity public key and
  sends nothing; `submitIdentityRotation` attaches it as `new_recovery_key`
  on `POST /api/me/identity-key/rotate`.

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
minutes; the ticket lives `RECOVERY_TICKET_TTL_MINUTES` = 30 minutes and is
single-use (`ticket_used_at_ms` CAS; expiry pinned by `recovery login: a
ticket lasts 30 minutes on the effective clock (valid at 29, expired at 31)`).
The email path reuses the existing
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
  identity (the v3 wrapper carries no public key, so the key pair cannot
  change), CAS-replace the recovery record the flow was verified against
  with the new record bound to the same public key (Replace mid-flow keeps
  the newer record and rolls back with `stale_ticket`), clear
  `must_change_password`, bump `token_version`
  (all old sessions die), delete the flow row plus leftover `email_2fa_codes`
  and `totp_challenges`, and write the `recovered` security event — all or
  nothing. Sockets are disconnected after commit and the response is a
  normal login body, so the user is signed in on the recovered identity.
- **No identity key means no recovery.** The recovery record is only
  written for scheme-3 accounts with an identity; recovery cannot create a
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

- **Identity rotation replaces the record in the same transaction**
  (`rotateIdentityKey` in `controllers/me.controller.js`): the UPDATE of
  `identity_keys`, the `identity_key_rotations` INSERT and the
  `recovery_keys` CAS UPDATE to the new public key/auth hash commit or roll
  back together. When the account has a record, `new_recovery_key` is
  required and bound to the NEW identity public key (`public_key_mismatch`
  if it is the old one, `recovery_key_reuse` if it reuses the old auth key);
  a record-less account needs no key and an optional one is installed.
  Failure at the rotations INSERT or the recovery record write rolls back
  the identity change too (pinned by trigger-injected failure tests in
  `tests/recovery-key-server.test.mjs`).
- **Password change leaves the record valid**: the AAD binds user id +
  identity public key, and the auth hash is over the Recovery Key — neither
  depends on the password (see `changeCredentialsV3` in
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
buttons disabled when enrolment is impossible (not scheme 3, not a v3 wrapper, no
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

11.2/11.4 add: `tests/recovery-service.test.mjs` (mocked fetch/identity:
happy path and exact PUT shape, pubkey-mismatch abort, corrupted-record
self-check refusal, wrong-password failure, retype groups, buffer zeroing,
storage scan), `tests/recovery-key-server.test.mjs`
(real server: status shape, replace-invalidates-hash, DELETE, no-identity
and non-v3-identity refusals + forced-change/restricted token, wrong password,
  TOTP happy path, guard counting to `429 LOCKED`, strict validation
  matrix incl. the 1024-byte bound, password-change-keeps-record,
  rotation atomic replacement + required/refused keys + rollback injection at
  both the rotations INSERT and the recovery record write, cascade, limiter,
  secret-free logs), and `tests/recovery-key-ui-browser.test.mjs` (real Chromium:
first-identity offer once + skip, Settings set-up with typo-blocking
retype, reload status-only, replace/remove, the 2FA variant, storage
scan after the flow, and the full network capture).
