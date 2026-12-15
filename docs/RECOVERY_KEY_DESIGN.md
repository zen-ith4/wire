# Recovery Key design (roadmap 11.1 format/module; 11.2 enrolment)

Status: **11.1 (format + crypto module) and 11.2 (enrolment: server table,
authenticated status/set/replace/remove endpoints, client service, and
Settings UI) are implemented.** Recovery login — proving the key to the
server to regain access after a forgotten password — is **11.3 and is not
built**: nothing here lets anyone log in with a Recovery Key yet, and no
claim says otherwise (see `docs/SECURITY_CLAIMS.md`, "Recovery Key (11.2
enrolment)" — three narrow claims, each with a named test).

## What is still NOT built (11.3 owns these)

- No recovery start/verify endpoints, no recovery ticket, no
  unauthenticated recovery limiter/guard namespace, no login-page recovery
  UI, no password-reset flow, and no admin reset of a Recovery Key.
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
neighbour, `identity_key_rotations`, logs rotations only). Options saved
for 11.3, where a successful recovery must be audited: (a) a new
user security-events table (a schema change beyond 11.2's one table),
(b) `recordAdminAction` with `adminId: null` and an action/target-type
that makes the actor explicit despite the admin-trail presentation, or
(c) extending `admin_audit_log` with actor columns (also a schema change).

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
