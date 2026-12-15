# Recovery Key design (roadmap 11.1 — format and crypto module only)

Status: **11.1 implemented as a client-side crypto module plus this spec and
tests. Nothing is wired in.** There is no server table, no endpoint, no UI,
and no import from login/settings/app code; only tests import the module. No
user-facing security claim is made yet (see `docs/SECURITY_CLAIMS.md` — the
Recovery Key is deliberately absent there until a later stage wires it in).

## What is NOT built yet

- No server storage of `recoveryAuthKey` hashes, no recovery record table
  (that is 11.2).
- No enrolment/recovery UI, no login integration, no password-reset flow.
- No change to existing identity wrappers, DM/group envelopes, AAD of
  existing messages, existing HKDF labels, or any schema.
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
  aliases are **not** mapped — they are bad characters). Three distinct
  typed errors, all raised before any server call could happen:
  - `ERR_RECOVERY_KEY_LENGTH` — normalised length is not 55 characters;
  - `ERR_RECOVERY_KEY_CHARACTER` — a character outside the Crockford alphabet;
  - `ERR_RECOVERY_KEY_CHECKSUM` — CRC mismatch or non-canonical final
    character (non-zero padding bits).
- The QR payload (when UI exists) is exactly this text form.

## Key derivation

HKDF-SHA-256 over the 32 key bytes, salt = 32 zero bytes (the codebase
convention, cf. `deriveCredentials` in `public/js/crypto/credentials.js`),
two domain-separated infos, 32-byte outputs:

- wrap: info `Wire-Recovery-Wrap-v1` (`RECOVERY_WRAP_INFO_LABEL`) →
  `recoveryWrapKey`, used only client-side as the AES-256-GCM container key.
- auth: info `Wire-Recovery-Auth-v1` (`RECOVERY_AUTH_INFO_LABEL`) →
  `recoveryAuthKey`. A later stage will send this to the server, which
  stores only its SHA-256. Knowing the auth output reveals nothing usable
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

Output record (what a later table will store next to the public key):
`{ version: 1, iv: base64, ciphertext: base64 }`, plain JSON values.

## Wrap and unwrap

Module: `public/js/crypto/recovery-key.js`, reusing `encryptBytes` /
`decryptBytes` (`public/js/crypto/groups/aead.js`), `encodeFields` / `zero`
(`public/js/crypto/groups/codec.js`), and the HKDF pattern of
`credentials.js`.

- `wrapRecoveryContainer({ recoveryKeyBytes, userId, identityPublicKey,
  identityPrivateKeyPkcs8, iv?, extraEntries? })` — first derives the public
  key from the PKCS#8 bytes and refuses if it does not equal the supplied
  identity public key (never creates an unusable record). Builds the
  container (type 1 MUST-UNDERSTAND, plus any caller entries), derives the
  wrap key, encrypts, and returns the record.
- `unwrapRecoveryKey({ recoveryKey, record, userId, identityPublicKey })`
  accepts the key as 32 bytes or text, and returns secret material **only**
  after all of: text/bytes parse OK, record shape OK, AES-GCM verifies
  under the exact AAD, the container parses, and the type-1 PKCS#8 entry's
  derived public key equals `identityPublicKey`. Public-key derivation from
  PKCS#8 bytes follows the codebase's existing method (import the PKCS#8
  X25519 private key and export the public half, as in
  `publicKeyFromPkcs8` in `public/js/crypto/credential-migration.js`).
  Returns `{ containerVersion, entries, identityPrivateKeyPkcs8 }` with no
  partial material on any failure.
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

## Tests

`tests/recovery-key.test.mjs` with literal vectors in
`tests/fixtures/recovery-key-vectors.json`. An independent oracle in the
test (Node `crypto`: `hkdfSync`, `createCipheriv`, plus spec-level
reimplementations of the CRC, base32, container and AAD framings) must
reproduce the fixture bytes from the spec alone, and the module must match
the fixture. Negative matrix, container rules, two-generates-differ, and
1000-wrap IV-uniqueness sanity are covered there, plus a static test that
no file under `public/js` imports the module (keeps "not wired" honest
until 11.2).
