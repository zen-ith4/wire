# Secret Key design (ROADMAP 08b; owner follow-ups 2026-12-17 applied in 08c)

**Status: ROADMAP 13.3d BUILT (forced-new-Secret-Key recovery UI on web and
bundled), ROADMAP 13.3b BUILT (login Secret Key surface, web and bundled),
ROADMAP 13.3a BUILT (bundled-client Secret Key storage + IPC layer; 13.3b and
13.3d add its renderer callers), ROADMAP 13.2a BUILT (scheme 3 is the one live
account scheme, clean break), ROADMAP 13.2b BUILT (Secret Key server
enforcement + client service layer, dark behind `SECRET_KEY_UPGRADE_ENABLED`,
default `false`), and ROADMAP 13.2c BUILT (the flag is a kill switch for new
exposure only, parsed strictly at startup; flag-off login/recovery/disable for
existing Secret Key accounts, the ordering state machine and the production
writer inventory are pinned by named tests).**
The Secret Key text format (`public/js/crypto/secret-key.js`), the scheme-3
derivation (the canonical `deriveCredentials` / `deriveCredentialsNode` in
`public/js/crypto/credentials.js` and `utils/credentials.js`), the `WSK1`
wrong-kind rejection (`public/js/crypto/recovery-key.js`,
`public/js/crypto/recovery-service.js`) and the frozen known-answer vectors
(`tests/fixtures/secret-key-vectors.json`, unchanged, pinned by
`tests/secret-key-format.test.mjs`, `tests/secret-key-vectors.test.mjs` and
`tests/secret-key-unused-guard.test.mjs`) are shipped. 13.2a switched every
account, login, registration, password change, identity wrapper (version 3),
recovery, kdf-params, seed and admin creation path to scheme 3 with the
all-zero slot; the schema has the `secret_key_enabled` column and the startup
guard refuses pre-scheme-3 databases. 13.2b adds the server state machine
(`services/secretKey.service.js`, `POST`/`PUT`/`DELETE /api/me/secret-key`),
the Secret Key event kinds, recovery `/complete`
enforcement (`new_secret_key`), the Recovery Key delete guard, and the client
service layer (`public/js/crypto/secret-key-service.js`, plus real-slot
threading from `auth.js` through the existing `identity-service.js` slot
option and forced-new-Secret-Key support in `recovery-service.js`). 13.3a added
the bundled storage/IPC substrate dark: `electron-client/secret-keys.js`
(record rules, protected-backend-only storage and v10 pruning), the three
`identity:*secret-key` channels in `electron-client/main.js`, the preload
methods, the bundled-app-only trust check
(`bundledSecretKeySenderIsTrusted`) and erase-cleanup wiring; at its landing
there were no UI callers and `public/` was untouched. 13.3b adds the login surface
(`public/js/core/secret-key-login.js`, the login field, web warning and
bundled saved-key indicator/actions) and 13.3d adds the forced-new-Secret-Key
recovery card on web and bundled (`public/js/core/auth.js`), using that
storage layer. **Still not built (13.3c): Settings, onboarding,
enable/rotate/disable/show UI and their web credential prompts,
`/api/me/reauth`, `GET /api/me/secret-key`, security-event labels and the flag
flip**: with the flag at its default `false` the flag gates only the two
new-exposure routes (`POST` enable and `PUT` rotate, both 404); `DELETE`
disable stays mounted so an existing Secret Key account can always turn it
off, and existing accounts keep logging in and recovering while the flag is
off (13.2c, §7.2/§13.2c). `tests/secret-key-absence.test.mjs` pins that new
accounts stay at 0, no response exposes the flag and production allowlists
stay intact; the slot stays zero for every account without a Secret Key and
for any sign-in that leaves the optional field blank. §13.3 and the remaining
UI parts of §7–§12 are still 13.3c proposals (13.3a built storage/IPC; 13.3b
and 13.3d built the login and forced-recovery surfaces described in §10 and
§11.3–§11.5). The
2026-12-16 owner decision and the 2026-12-17 follow-up decisions are recorded
verbatim in `docs/FORWARD_SECRECY_AND_SECRET_KEY_DECISION.md` (§ "Decision
(2026-12-16)" and § "Follow-up decisions (2026-12-17)"); the follow-ups are
applied throughout this document (§1.1 maps them). The 13.2b/13.2c guarantees
are recorded in `docs/SECURITY_CLAIMS.md` ("Secret Key server enforcement and
client service (13.2b, flag off by default)"), each with named tests; 13.3a's
storage/IPC claims are in "Secret Key bundled storage and IPC (13.3a, dark)",
13.3b's login claims in "Secret Key login surface (13.3b)" and 13.3d's
recovery claims in "Secret Key forced recovery UI (13.3d)".
The scheme-3 clean-break guarantees remain in their own section.

The proposal keeps the existing design of `docs/RECOVERY_KEY_DESIGN.md`
unchanged: the Recovery Key container (`WRC1`), its labels
(`Wire-Recovery-Wrap-v1`, `Wire-Recovery-Auth-v1`, `Wire-Recovery-Key-v1`), its
32-byte key, its 55-character text and its format version 1 are **not** touched
by the Secret Key work.

---

## 1. What the owner decided (2026-12-16)

The decision is reproduced here for readers of this design; the authoritative,
verbatim record is in `docs/FORWARD_SECRECY_AND_SECRET_KEY_DECISION.md`.

| # | Decision | Where this document covers it |
|---|---|---|
| 2 | Secret Key is **optional per account** (opt-in). All new accounts use scheme 3, clean break; no scheme-1/2 migration. **One code path**: an account without a Secret Key uses a 16-byte all-zero slot. | §4, §5, §7, §8 |
| 3 | The Secret Key enters derivation **before** the HKDF split, so **both** `authKey` and `wrapKey` depend on it. | §5 |
| 4 | 128 random bits, Crockford base32 (26 chars) + CRC-16 (4 chars), groups of 4; visually distinct from the Recovery Key; separate HKDF info strings; typed-entry parser rejects the wrong kind with a clear message; no QR (roadmap rule 8). | §3, §5, §11 |
| 5 | Bundled client offers it prominently after the Recovery Key step, not forced. Web: an account with a Secret Key can log in by typing it, with an honest label; web **never** stores it. Bundled stores it per username in `safeStorage` **only** when the backend is protected (refuse `basic_text`/unprotected storage, as for the unlock key); otherwise typed each login. | §10 |
| 6 | Non-enumeration: the server never serves a "has Secret Key" flag; `/api/auth/kdf-params`, `/api/auth/login`, recovery `/start` are indistinguishable for accounts with and without it (fake-salt path unchanged). The login form always has an optional Secret Key field (or reveals it after a first failure); credential failures return one generic message. | §9 |
| 7 | Enabling/disabling/rotating ("upgrade") requires the current password + 2FA if enabled, and a Recovery Key must already exist (else refuse). The change is **one atomic transaction**: new `authKey` hash + re-wrapped identity (CAS on old hash and public key) + `token_version + 1`. Never leave `authKey` and wrapper disagreeing; describe rollback and the client-side round-trip self-check before commit. **Follow-up 2 refines this:** the Recovery Key prerequisite applies to enable and rotate, not disable. | §7 |
| 8 | Recovery: if the account had a Secret Key, completing recovery **forces creation of a new Secret Key** (old password and old Secret Key become invalid; other devices must enter the new one). The recovery container needs no new entry. "Show Secret Key again" only behind the password (+2FA). | §8, §10 |
| 9 | Loss: password + Secret Key + no Recovery Key = E2EE is lost; state it plainly. UI warning as strong as the Recovery Key warning; settings show whether a Recovery Key exists. | §11, §12 |
| 10 | Review: before the **first real user** (not "never"): internal checklist with known-answer vectors + an independent oracle, plus a light external review of the construction. Not required before that for dev use. | §15 |

Decision 1 (Stage 13 = Secret Key, option A; forward secrecy is "not now" with
the return conditions listed) is recorded in the same decision doc and is not
re-argued here.

### 1.1 Owner follow-up decisions (2026-12-17)

These five follow-ups refine the 2026-12-16 decision; where they differ, the
follow-ups govern. They are recorded verbatim in
`docs/FORWARD_SECRECY_AND_SECRET_KEY_DECISION.md` and are DESIGN ONLY — no
code, wire format, crypto, schema or test was changed by them *at the time*;
13.2a/13.2b subsequently implemented the scheme-3, server-enforcement and
client-service parts; 13.3a added the bundled storage/IPC layer, 13.3b the
login surface and 13.3d the forced-new-Secret-Key recovery screen, while
13.3c Settings/onboarding/enable/rotate/disable UI remains (status at the top
of this document).

| # | Follow-up (short) | Where this document applies it |
|---|---|---|
| 1 | Email-2FA baseline accepted for enable/rotate: TOTP only; email-2FA-only accounts rely on password + session; recorded as accepted debt with the consequence. | §7.1, §14.1 |
| 2 | Recovery Key prerequisite applies to enable and rotate, **not** disable; new security-event kinds `secret_key_enabled`, `secret_key_rotated`, `secret_key_disabled` (allowlist + kind CHECK anchors, additive migration in 13.2, per-kind cap 20). | §7.1, §7.3, §13.2 |
| 3 | Bundled Secret Key storage automatic **only** on a protected `safeStorage` backend, with a "Forget on this device" button; on Linux without a keyring nothing is stored and the key is typed every launch/login; no weak fallback (same rule as the unlock key). | §10.2, §11.2, §13.3, §14.1 |
| 4 | No window without a recovery path: (a) identity rotation while a Secret Key is on must carry the new Recovery Key record and replace it in the same transaction; (b) recovery `/complete` proposal carries the new Recovery Key record and replaces it in the same transaction (recommendation: all accounts); (c) the new Secret Key is shown and re-type-confirmed before the server commit in enable, rotate and recovery-with-SK; closed-mid-flow rows for all three flows. | §7.3, §8.2, §8.4, §8.5, §12, §13.2, §13.3, §14.1, §15 |
| 5 | Web login with a Secret Key requires typing it at **every** login (web never stores it) behind a visible warning that the server can see the typed key (server-supplied code; protects against a database dump only); enable/rotate exist only in the bundled client; web Settings shows status and instructions only. | §10.1, §11.3, §13.3, §14.1 |

---

## 2. What the Secret Key is, and what it is not

The Secret Key is a second secret that the user holds and types. It is **not**
sent to the server, not stored on the server, and not recoverable from the
server. When the account has one, the client folds it into the account key
derivation before the `authKey` / `wrapKey` split (§5). Consequently:

- To **log in**, an attacker with a copy of the database must guess the password
  **and** the Secret Key. The server only ever sees `authKey` (as today), and
  stores `bcrypt(authKey)`, the KDF salt, and the wrapped identity key.
- To **decrypt the wrapped identity key** offline, the attacker needs the
  password **and** the Secret Key, because `wrapKey` also depends on the Secret
  Key. The wrapped identity key is what decrypts the user's E2EE data.
- A password-only dump attacker can still run `PBKDF2` guesses against the
  account's salt when the account has **no** Secret Key (600000 iterations,
  unchanged work factor). Enabling a Secret Key is what makes a dump
  attack infeasible even when the password is guessable: with a 128-bit random
  Secret Key, the attacker must also guess 128 bits, not just a password.

The threat boundary, honest and explicit (matching the owner's decision 5 and 9):

- **Protects against:** an attacker who obtains a copy of the server database
  (password hashes, salts, wrapped identity keys, encrypted messages) or a
  backup of it, and who does not have the user's password **and** Secret Key.
  Both the login credential and the identity wrap key change.
- **Does not protect against:** a malicious or compromised server (it serves
  the client code that reads the password and Secret Key); a compromised
  device, malware, a keylogger, a malicious browser extension, XSS in the
  served page, screen capture, or someone who already has the user's unlocked
  session; a user who gives away the Secret Key; the Recovery Key (which is a
  separate, 256-bit bypass designed for account recovery; an attacker who has
  it can recover the account without the password or Secret Key, by design).
  It does not protect against copies of the database made before you turn it
  on. Those copies hold the pre-enable `authKey` and wrapper, which never
  depended on the Secret Key.
- **Does not cover:** message metadata the server already sees (who talks to
  whom, when, sizes, group membership), already-plaintext local data, or data
  the user exported/backed up in plaintext.
- **Not a guarantee about a hostile server.** The web label says so in plain
  words (§12).

Because the server never learns the Secret Key, it **cannot verify** that a
client actually used one. The `secret_key_enabled` column is a client-attested
bit (the client says "I enabled it" while proving the current password and
sending a new `authKey` and wrapper). A modified or buggy client can bypass the
Secret Key protection for itself; that is self-harm by the user's own client,
not an attack the server can prevent. Recovery's "must create a new Secret Key"
contract (§8) is enforced with a 409 and a client contract for the same reason;
a modified client can still complete recovery without creating one. This
limitation is recorded in §14.

---

## 3. Secret Key text format

The format is chosen to be visually and mechanically distinct from the
Recovery Key: the Recovery Key is 55 Crockford characters (68 with hyphens) in
groups of 4 with no prefix; the Secret Key has a `WSK1` prefix, is shorter (30
payload characters), and carries a split CRC block. A Secret Key can never be mistaken
for a Recovery Key at a glance, and the two parsers refuse each other's text
with a specific message.

Constants (built in ROADMAP 13.1 in `public/js/crypto/secret-key.js`; listed
in `docs/facts.json` and `docs/CRYPTO_CONSTANTS.md`):

| Name | Value | Meaning |
|---|---|---|
| `SECRET_KEY_BYTES` | 16 | random key bytes (128 bits) |
| `SECRET_KEY_CHARS` | 26 | Crockford base32 chars for the 16 key bytes (2 pad bits) |
| `SECRET_KEY_CRC_CHARS` | 4 | Crockford base32 chars for the 2-byte CRC (4 pad bits) |
| `SECRET_KEY_DATA_CHARS` | 30 | `SECRET_KEY_CHARS + SECRET_KEY_CRC_CHARS` |
| `SECRET_KEY_PREFIX` | `WSK1` | version/kind prefix |
| `SECRET_KEY_GROUP_SIZE` | 4 | display grouping |
| `SECRET_KEY_DISPLAY_LENGTH` | 42 | prefix 4 + 30 payload + 8 hyphens |

Text shape: `WSK1-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XX` (7 groups of 4, then a
final group of 2; 42 characters including hyphens). The normalised payload
(prefix and separators removed) is 30 characters; `WSK1` + 30 = 34 data
characters.

Encoding rules (mirroring the Recovery Key's conventions):

- Alphabet: Crockford base32 `0123456789ABCDEFGHJKMNPQRSTVWXYZ` (no I, L, O, U).
- CRC-16: CRC-16/CCITT-FALSE — polynomial `0x1021`, init `0xFFFF`, no bit
  reflection, no final XOR — computed over the **16 key bytes only**, stored
  big-endian in 2 bytes, then base32-encoded into 4 characters with the final
  4 pad bits **zero**.
- Key bytes are base32-encoded into 26 characters with the final 2 pad bits
  **zero**.
- Typed input is normalised ASCII-only, exactly like
  `parseRecoveryKey`: strip ASCII hyphen-minus (`-`) and ASCII whitespace
  (` `, `\t`, `\n`, `\r`, `\f`, `\v`), reject any non-ASCII code point with a
  character error (so Unicode look-alikes and characters that uppercase into
  the alphabet are **not** silently repaired), ASCII-uppercase only. There is
  **no** Crockford alias substitution (no `I`/`L` → `1`, no `O` → `0`) and no
  U-omission handling: typed `I`, `L`, `O`, `U` are character errors. This is
  the same strictness the Recovery Key parser already has.
- Parser verifies, in order: prefix kind, normalised length, alphabet, zero pad
  bits on both blocks, CRC match, and finally that the key bytes are not all
  zero. The all-zero 16-byte value is the "no Secret Key" slot sentinel (§5)
  and must never be representable as a real Secret Key.
- Generation: 16 bytes from a CSPRNG (`crypto.getRandomValues` in the browser,
  `crypto.randomBytes` in Node tests), retry if all-zero (probability 2^-128;
  the retry is for totality, not a practical loop).

Error codes (built in the 13.1 parser, thrown locally before any network
request; 13.3b wires the login/recovery messages and 13.3c wires the remaining
credential prompts):

| Code | Trigger | User-facing message |
|---|---|---|
| `ERR_SECRET_KEY_LENGTH` | normalised length ≠ 30, or text is not a Secret Key and not a Recovery Key | "That does not look like a Secret Key. Check it for typos and try again." |
| `ERR_SECRET_KEY_CHARACTER` | non-ASCII, or a character outside the Crockford alphabet (including I, L, O, U) | "That does not look like a Secret Key. Check it for typos and try again." |
| `ERR_SECRET_KEY_CHECKSUM` | CRC mismatch, or non-zero pad bits | "That does not look like a Secret Key. Check it for typos and try again." |
| `ERR_SECRET_KEY_WRONG_KIND` | the text parses as a valid Recovery Key | "That looks like a Recovery Key, not a Secret Key. Enter the Secret Key you saved when you turned it on, or leave this field blank if you don't use one." |
| `ERR_SECRET_KEY_ZERO` | the 16 decoded bytes are all zero | "That is not a valid Secret Key." |

Wrong-kind detection in both directions:

- `secret-key.js` detects a Recovery Key by one-way import of
  `parseRecoveryKey` from `recovery-key.js`: if the text does not start with
  `WSK1` and parses as a valid Recovery Key, `parseSecretKey` throws
  `ERR_SECRET_KEY_WRONG_KIND`. (`secret-key.js` → `recovery-key.js` is acyclic;
  `recovery-key.js` does not import `secret-key.js`.)
- `recovery-key.js` adds a prefix check in `parseRecoveryKey`: after
  normalisation, text starting with `WSK1` throws
  `ERR_RECOVERY_KEY_WRONG_KIND` ("This looks like a Secret Key, not a Recovery
  Key."). `recoveryKeyTextError` in `public/js/crypto/recovery-service.js`
  maps that code to: "That looks like a Secret Key, not a Recovery Key. Enter
  your Recovery Key on this screen, or use the Secret Key field when signing
  in."
- The parsers expose typed local errors; the UI service layer maps them to
  copy. Nothing is sent to the server when parsing fails, so local typos do not
  consume login or settings rate-limit budget.

The new module `public/js/crypto/secret-key.js` is self-contained for base32,
CRC and format (no change to the Recovery Key's encoding helpers except the
`WSK1` prefix check and error code in `recovery-key.js`). Tests cross-check the
two implementations so a shared refactor is possible later without changing
the wire format.

**Worked example** (frozen vector in
`tests/fixtures/secret-key-vectors.json`, pinned by
`tests/secret-key-vectors.test.mjs`; computed with Node `crypto` and an
independent Python implementation that agree, see §5.3):

- Secret Key bytes hex: `f0e1d2c3b4a5968778695a4b3c2d1e0f`
  (base64 `8OHSw7Sllod4aVpLPC0eDw==`)
- Crockford key chars (26): `Y3GX5GXMMPB8EY39B95KRB8Y1W`
- CRC-16/CCITT-FALSE over the 16 bytes: `0xb81e` → chars `Q0F0`
- Display: `WSK1-Y3GX-5GXM-MPB8-EY39-B95K-RB8Y-1WQ0-F0`

The Recovery Key is a 32-byte key, 55 characters (68 with hyphens), no prefix;
the Secret Key is 16 bytes, 42 characters including `WSK1-` and hyphens, and
the two start with different shapes. The Recovery Key container (`WRC1`) is unchanged and
has **no** Secret Key entry: recovery never needs the old Secret Key (§8).

---

## 4. Account scheme 3 and the one code path

All accounts use `auth_scheme = 3` (ROADMAP 13.2a). Scheme 3 has exactly one
derivation path, with the Secret Key slot being either the real 16 bytes or 16
zero bytes:

```
slot = account has a Secret Key ? 16 Secret Key bytes : 16 zero bytes
```

There is no branch in the derivation and no scheme-3 "without Secret Key"
variant that differs beyond the slot. In 13.2a every account uses 16 zero
bytes; with the Secret Key login (13.3b) and forced-recovery (13.3d) surfaces,
the client obtains the slot from one of three places:

1. a Secret Key the user typed (login field, upgrade prompt);
2. the bundled app's per-username `safeStorage` record (protected backend
   only, §10);
3. 16 zero bytes when there is no Secret Key / none was entered.

Everything after the slot is identical. Scheme 2 (password → `PBKDF2` →
direct HKDF split, no slot) and scheme 1 (raw password login) are retired by
the clean break (§6).

The server schema has one internal bit, `users.secret_key_enabled` (`INTEGER
NOT NULL DEFAULT 0 CHECK (secret_key_enabled IN (0, 1))`), added in ROADMAP
13.2a together with the schema slot for the later feature. In 13.2a nothing
set, read or returned it: every new account had 0, and every inspected API
response omitted it. 13.2b adds `services/secretKey.service.js` and recovery
enforcement, which read/CAS the flag; it is **never** returned by any endpoint
(§9), exists so recovery `/complete` can enforce the forced-new-Secret-Key
contract and so the upgrade endpoints can CAS the expected state, and defaults
to 0 for every new account. 13.2c makes the flag a kill switch for **new
exposure only**: with the default `false`, `POST` (enable) and `PUT` (rotate)
are 404, so no account can newly turn a Secret Key on or rotate it, while an
account already at 1 keeps its Secret Key and can still log in, recover and
disable it through the always-mounted `DELETE` (§7.2, §13.2c).
`tests/secret-key-absence.test.mjs` pins that new accounts store 0, no API
response exposes the column, and the schema/allowlists are unchanged. A
database dump would reveal "this account opted in" through that column; it is
not inferable from the KDF fields (all accounts are scheme 3) and is recorded
as a residual in §9 and §14.

`auth_scheme` stays in `users`, now `INTEGER NOT NULL DEFAULT 3 CHECK
(auth_scheme = 3)`; the same column definition is in the fresh schema
(`database/tables/users.tabels.js`) and in `VALID_COLUMNS` (`database/migrations.js`).
There is no migration from scheme 1/2: on startup `assertScheme3Database`
(`database/schemeGuard.js`, called by `initDatabase` immediately after opening
the database and before pragmas, backups, migrations or seed) refuses a
database that has a `users` table but lacks either column, lacks either CHECK,
or holds any row with `auth_scheme <> 3`. The error carries the exact message
`this database predates scheme 3; copy it, then reset it` and leaves the file
untouched; there is no automatic repair. A fresh database (no `users` table)
and the current scheme-3 schema boot normally. The old scheme-2 parameter and
monotonic triggers in `database/credentialSchema.js` are dead once the CHECK is
the database constraint and are removed by the cleanup commit of this PR;
existing pre-scheme-3 databases are refused rather than opened.

---

## 5. Derivation for scheme 3 (live; zero slot in 13.2a)

### 5.1 Exact construction

The master construction is five lines (line 1 is the existing PBKDF2 step,
unchanged):

```
kdfOutput = PBKDF2-HMAC-SHA-256(password, accountSalt, kdfIterations, 32)
slot      = 16-byte Secret Key, or 16 zero bytes when the account has none
master    = HKDF-SHA-256(ikm = kdfOutput, salt = slot, info = "Wire-KDF-Mix-v1", 32)
authKey   = HKDF-SHA-256(ikm = master, salt = 32 zero bytes, info = "Wire-Auth-v3", 32)
wrapKey   = HKDF-SHA-256(ikm = master, salt = 32 zero bytes, info = "Wire-Identity-Wrap-v3", 32)
```

`authKey` is sent to the server as base64url (43 characters, existing
`isValidAuthKey` shape) and is the only derived value that leaves the client.
`wrapKey` never leaves the client; it encrypts the identity private key
(existing AES-GCM wrapper) and, with "Remember me on this device", may be
cached locally as the identity unlock key (§10.4). Neither `kdfOutput`,
`master`, nor `slot` is stored or sent.

Parameter meanings:

- `accountSalt`: 16 random bytes (existing `KDF_SALT_BYTES`), base64 in
  `kdf_salt`, fresh on every password change / recovery / upgrade.
- `kdfIterations`: the account's stored iteration count, default and floor
  600000 (existing `KDF_ITERATIONS`, `isValidIterations`).
- `slot`: exactly 16 bytes; the zero slot is a valid, fixed value.
- `Wire-KDF-Mix-v1`: new mixing-stage info string.
- `Wire-Auth-v3`, `Wire-Identity-Wrap-v3`: per-output info strings; the
  scheme-2 labels `Wire-Auth-v1` and `Wire-Identity-Wrap-v1` must **never** be
  used with scheme 3 and are retired from the tree in 13.2's cleanup commit.
- The zero salt of 32 bytes for the final HKDF steps is the codebase's
  existing zero-salt convention (`deriveCredentialsNode`,
  `deriveRecoveryKeys`); it is not a secret.

Constants for scheme 3 (13.1 introduced them under temporary `SCHEME3_*`
names; 13.2a renamed them to the final names in the table):

| Name | Value | Notes |
|---|---|---|
| `KDF_NAME` / `IDENTITY_KDF_NAME` | `PBKDF2-SHA-256+HKDF-SHA-256+SK-v1` | stored in `identity_keys.kdf` and validated by `validateIdentityV3`; `+SK` is part of the name even for the zero slot because the construction is the same |
| `IDENTITY_VERSION` | `3` | stored in `identity_keys.version`; v1/v2 wrappers refused by `assertKnownIdentityFormat` and `validateIdentityV3` |
| `AUTH_INFO` | `Wire-Auth-v3` | authKey HKDF info |
| `WRAP_INFO` | `Wire-Identity-Wrap-v3` | wrapKey HKDF info |
| `KDF_MIX_INFO` | `Wire-KDF-Mix-v1` | mixing-stage HKDF info |
| `SECRET_KEY_SLOT_BYTES` | `16` | slot length; zero slot is `new Uint8Array(16)` |
| `KDF_SALT_BYTES` | `16` | existing, unchanged |
| `KDF_ITERATIONS` | `600000` | existing, unchanged |

Why "v3": the existing account labels are v1; the DM key schedule keeps
historical `v2` names (`docs/DM_ENVELOPE_V3.md`), so `v3` avoids any label
collision across the product and clearly marks a new construction. No label
in this design reuses an existing one.

### 5.2 Justification

- **Both outputs depend on the Secret Key.** `master` is the only IKM for both
  `authKey` and `wrapKey`, and `master` depends on the secret `slot`. Changing
  the slot changes both outputs; there is no way to derive either without the
  slot. If the Secret Key were mixed only into `wrapKey`, a database-dump
  attacker who guessed the password could still compute `authKey`, log in, and
  control the account (including changing the password and re-wrapping the
  identity); both outputs must move together.
- **The slot is a secret, so HKDF-Extract is the natural mixing point.**
  HKDF-Extract computes `PRK = HMAC-SHA-256(salt = slot, IKM = kdfOutput)`;
  HMAC keys are padded to the 64-byte block size, so a 16-byte secret slot is
  handled without weakness. Both inputs are secret; there is no need for the
  slot to be public. Alternatively, concatenating `kdfOutput || slot` as IKM
  with a domain-separated salt would also bind both; using the slot as the
  "salt" parameter is simpler, keeps the mixing step to one HKDF call, and
  keeps the salt parameter in its usual role of a per-derivation non-secret—
  here, a per-account secret. The domain separation comes from the fixed
  `info` string.
- **Domain separation.** Fresh `Wire-KDF-Mix-v1`, `Wire-Auth-v3` and
  `Wire-Identity-Wrap-v3` labels mean the scheme-3 outputs cannot collide with
  scheme-2 outputs or with recovery/DM/group labels, even if a salt and
  password were reused across schemes.
- **128 bits is the right Secret Key size.** It is high enough that guessing
  it after a database dump is infeasible (2^128), and low enough for a typed
  text (30 payload characters). 256 bits would make the typed text longer
  without a meaningful gain over a strong password plus PBKDF2; 128 bits makes
  the Secret Key alone a hard floor regardless of password guessing.
- **Zero slot keeps one code path.** A separate "no Secret Key" derivation
  would double the tested surface and create branch-dependent bugs. With the
  zero slot, scheme 3 is one function; the only difference is the 16-byte
  input. The all-zero value is rejected as typed Secret Key text (§3), so it
  cannot be accidentally entered as a real key.
- **The server's work is unchanged.** The server still stores
  `bcrypt(authKey)` and compares it; `authKey` is 32 bytes / 43 base64url
  chars, same shape as scheme 2. Online login still gets bcrypt cost, login
  rate limiting, and 2FA; the Secret Key adds no new server-side secret to
  protect and no new unauthenticated oracle (the authenticated recovery
  `409` residual is covered in §9).
- **Recovery Key design is untouched.** The Recovery Key still wraps a
  recovery container around the identity private key and authenticates with
  its own `Wire-Recovery-Auth-v1` derivation. It can recover the account
  without the password or Secret Key, by design; recovery of a Secret Key
  account forces a new Secret Key as part of the flow (§8.2).

### 5.3 Frozen known-answer vectors (13.1)

Frozen in `tests/fixtures/secret-key-vectors.json` and pinned by
`tests/secret-key-vectors.test.mjs`, which checks the browser WebCrypto path,
the Node twin and an independent HMAC-only RFC 5869 oracle. Inputs: password
`correct horse battery staple`, salt hex `000102030405060708090a0b0c0d0e0f`
(base64 `AAECAwQFBgcICQoLDA0ODw==`), iterations `600000`. Node's `crypto`
(PBKDF2 + HKDF) and an independent Python implementation agree on these
values; the independent oracle in the tests reproduces them (§15).

| Step | No Secret Key (zero slot) | Secret Key hex `f0e1d2c3b4a5968778695a4b3c2d1e0f` |
|---|---|---|
| `kdfOutput` (PBKDF2, hex) | `ef177144eec9420cbc1093d2a8b344a92bc506d0d4ec9c028dd19f8324d8c1e6` | same |
| `master` (HKDF mix, hex) | `1274099fcfc503cb52e5536c3319430944e68d9aa4d06534331d4410deb68546` | `444acf26e96c57c96f1b691e7649b3b19d2a0896b643b26eb20d3063792d3f06` |
| `authKey` (hex) | `6fc4bc0c74b01734e5e327c613414658d456da3f4064302447aab5e68bdb9f28` | `534346caee26dcb282af0cf149be5b01734771316a79e0c40c6080d756b9a9f7` |
| `authKey` (base64url, 43 chars) | `b8S8DHSwFzTl4yfGE0FGWNRW2j9AZDAkR6q15ovbnyg` | `U0NGyu4m3LKCrwzxSb5bAXNHcTFqeeDEDGCA11a5qfc` |
| `wrapKey` (hex) | `3fd75c66b016b8605552f44affc7492bfab8764026b51a9f9dad8119f3d80079` | `581e503ee5ba19364d2fc85f24c23ca50a5b2c3d59e62c7d00ae68aa8a3c0933` |

PBKDF2 takes 32 bytes; the HKDF outputs are 32 bytes each; the three labels
are encoded as ASCII strings. Every 13.2a account uses the zero-slot row; its
`authKey` differs from any scheme-2 value because the labels and mixing step
differ. The non-zero slot row is exercised by the same live derivation and
kept for 13.2b verification.

### 5.4 Functions changed by 13.2a

The 13.2a switch replaced callers in place; the cleanup commit of this PR
removed the dead scheme-1/2 helpers and services.

- `public/js/crypto/credentials.js`: `deriveCredentials(password, saltB64,
  iterations = KDF_ITERATIONS, secretKeyBytes = null)` performs the five lines
  above and returns `{ authKey, wrapKeyBytes }`; `KDF_NAME`,
  `IDENTITY_VERSION`, `KDF_MIX_INFO`, `AUTH_INFO`, `WRAP_INFO` and
  `SECRET_KEY_SLOT_BYTES` are the final constants.
- `utils/credentials.js`: `deriveCredentialsNode(password, saltB64,
  iterations = KDF_ITERATIONS, secretKeyBytes = null)` returns `{ authKey,
  wrapKey }` using `crypto.pbkdf2Sync` and `crypto.hkdfSync`, and exports the
  same final constants plus `IDENTITY_KDF_NAME = KDF_NAME`.
  `validateIdentityV3` is the active validator (version 3, `IDENTITY_KDF_NAME`,
  iterations, salt/iterations equal to the account, non-empty
  `encryptedPrivateKey`/`iv`, hash `SHA-256`); `validateIdentityV2` is dead
  after 13.2a and was removed in the cleanup commit. `isValidAuthKey`,
  `isValidKdfSalt`, `isValidIterations`, `fakeKdfSalt` and `newKdfSalt` keep
  their signatures; `fakeKdfSalt` (HMAC with `KDF_FAKE_SALT_SECRET` over
  `wire-fake-kdf-salt-v1|` + lowercase username) is unchanged.
- `public/js/crypto/identity.js`: `deriveIdentityUnlockKey(password, salt,
  kdfParams, version = IDENTITY_VERSION, secretKeyBytes = null)` returns the
  base64 `wrapKey` for v3; `encryptIdentityPkcs8` / `decryptIdentityPkcs8`,
  `encryptIdentityPrivateKey` / `decryptIdentityPrivateKey`,
  `createEncryptedIdentity` and `restoreIdentityFromServer` pass the optional
  slot through to `deriveCredentials`; `assertKnownIdentityFormat` accepts only
  v3; `decryptIdentityPrivateKeyWithDerivedKey` is unchanged (it uses the
  cached `wrapKey`, no Secret Key needed — that is the point of "remember me").
- `public/js/crypto/account-kdf.js`: `fetchPublicKdfParams` and
  `fetchOwnKdfParams` expect scheme 3; `check()` accepts only scheme 3 and
  refuses a missing/weak iteration floor; `deriveOwnAuthKey(password,
  secretKeyBytes = null)` passes the slot; the stale scheme-2 pin helpers are
  dead after 13.2a and were removed by the cleanup commit.
- `public/js/crypto/identity-service.js`: `createIdentity`, `restoreIdentity`,
  `prepareCredentialChange`, `initializeIdentity` thread the optional
  `secretKeyBytes`; `restoreIdentityWithUnlockKey` does not need it. Dead
  `migrateLegacyAccount` was removed by the cleanup commit.
- `services/user.service.js` (`registerUser`/`changeCredentialsV3`),
  `services/auth.service.js`, `services/recoveryLogin.service.js`,
  `controllers/auth.controller.js`, `controllers/me.controller.js`,
  `controllers/recovery.controller.js`, `controllers/settings.controller.js`,
  `controllers/admin.controller.js`, `database/migrations.js`,
  `database/tables/users.tabels.js`, `database/schemeGuard.js`,
  `database/seed.js`, `scripts/admin-cli.mjs` and the `smoke` script: the
  scheme-3 switch, detailed in §6–§9 and §13.

---

## 6. Clean break (scheme 1/2 removal) and what it deletes

ROADMAP 13.2a removes the old schemes rather than migrating them. There are no
deployed users (recorded in the decision doc); dev databases are recreated.
One scheme (3) is active from the first commit; the second commit removes the
dead scheme-1/2 services, routes, triggers and tests. The concrete results:

- Server login: `authenticateUser` accepts only `auth_scheme = 3` with an
  `auth_key`; the scheme-1 raw-password branch, `isLegacy`,
  `legacy_last_login_at` updates and the legacy login response are removed.
  Unknown, inactive, malformed, non-scheme-3 rows and raw-password posts all go
  through the same dummy-bcrypt path before the generic 401 (§9).
- Registration: `registerUser` accepts only the scheme-3 object
  (`auth_key`, `kdf_salt`, `kdf_iterations`) and writes
  `auth_scheme = 3`; the raw-password registration path is removed. The
  `POST /api/auth/register` wire shape is unchanged (the client already sends
  `auth_key`, `kdf_salt`, `kdf_iterations` for scheme 2). Registration never
  creates a Secret Key; the client always registers with the zero slot and
  `secret_key_enabled = 0`.
- Admin creation and seed: the admin create handler and the default admin seed write
  `auth_scheme = 3`; `scripts/admin-cli.mjs create-user` derives zero-slot
  credentials and still sets `must_change_password = 1`. The admin
  `create-user` command still accepts a temporary password only to derive the
  initial zero-slot `authKey`; it is not stored in plaintext and is still
  forced to change at first login.
- Removed by the cleanup commit of this PR: `POST /api/auth/migrate-credentials`,
  `services/credentialMigration.service.js`, `services/credentialAdmin.service.js`
  and its `/admin/credentials/*` routes and `controllers/admin.controller.js`
  legacy handlers, the `auth_migration_tickets` table and scheme-2 triggers
  (no longer created; pre-scheme-3 databases are refused at startup), the
  legacy login columns (`legacy_last_login_at`, `legacy_login_closed`,
  `legacy_login_closed_at`, `scheme_migrated_at`),
  `public/js/crypto/credential-migration.js`, the scheme-2 pin
  helpers, `migrateLegacyAccount`, and every `migrate_first` branch
  (`controllers/me.controller.js`, `controllers/settings.controller.js`,
  `controllers/admin.controller.js`, `identity-service.js`, `account-kdf.js`).
  These paths are unreachable after the clean break; removing them in the same
  PR keeps one live account scheme.
- `/api/auth/kdf-params`: active scheme-3 account → `{scheme: 3, salt,
  iterations}`; **every other case** (unknown username, inactive account,
  non-scheme-3 row) → `{scheme: 3, salt: fakeKdfSalt(username),
  iterations: KDF_ITERATIONS}`. Every response
  has the same shape and `scheme: 3`. `docs/FAKE_SALT_SECRET_DESIGN.md`'s
  fake-salt rule is unchanged; its description now covers retired schemes.
- `/api/me/kdf-params` (own, authenticated): scheme-3 → `{scheme: 3, salt,
  iterations}`. A legacy row that somehow still holds a token → 409
  `{error: "This account uses an older login scheme that is no longer
  supported. Create a new account.", code: "scheme_unsupported"}`. In normal
  operation this is unreachable because login refuses legacy rows; the branch
  exists as a fail-closed guard.
- `GET /api/me/identity-key` and the identity wrapper: `kdf` = new name,
  `version` = 3, `kdfParams.iterations` = account iterations. `saveIdentityKey`
  validates with `validateIdentityV3` and defaults `version` to 3 only via the
  v3 validator (no default-1 fallback); `changeCredentialsV3` and recovery
  validate v3 wrappers only. `assertKnownIdentityFormat` accepts v3 only, so a
  stale v1/v2 wrapper is refused with a clear "re-create identity" error
  rather than being silently accepted.
- Client: `login`, `register`, `initializeIdentity`, recovery and password
  change no longer have a scheme-2/raw-password split; `pinScheme2` and
  `pendingMigration` are removed. 13.2a made the default client derive with
  the zero slot only; 13.2b adds the flag-dark client service layer and the
  real-slot threading from `auth.js` through the existing
  `identity-service.js` option (no UI at 13.2b;
  `secret-key-service.js` was imported only by tests then); 13.3b adds the
  login caller and 13.3d the forced-recovery caller; 13.3c Settings/onboarding
  remains unbuilt.
  Zero-slot accounts work end to end now, and the opt-in key later needs no
  another scheme change.
- `token_version` and `must_change_password` semantics are unchanged.
  `changePassword` still bumps `token_version`, returns a fresh token and
  disconnects sockets; for a Secret Key account it keeps
  `secret_key_enabled` unchanged and uses the current Secret Key for both the
  old and new derivation (fresh salt).

Clean-break consequences for dev data: a pre-scheme-3 database is refused at
startup with `this database predates scheme 3; copy it, then reset it`; there
is no in-place migration or repair. Copy it aside, reset it (delete and let
the server recreate a fresh scheme-3 database), then re-register. This is
intentional per the decision and is stated in the 13.2 PR description.

---

## 7. Upgrade: enable, rotate, disable

"Upgrade" means any change to the Secret Key state for an authenticated
account: **enable** (none → new key), **rotate** (old key → new key),
**disable** (key → none). All three require the current password, 2FA when
enrolled, and an existing Recovery Key (enable and rotate require a valid
Recovery Key record; disable does not, since it only removes a protection —
see below). The client re-derives with the old credentials, re-wraps the
identity with the new credentials, self-checks, and sends one request; the
server commits all writes in one transaction. For enable and rotate the new
Secret Key is generated, shown and re-type-confirmed **before** the request is
sent (2026-12-17 follow-up 4c; §7.3).

### 7.1 Preconditions and 2FA

- **Current credentials:** `current_auth_key` must match the account's stored
  bcrypt hash. For enable, this is the zero-slot key derived from the current
  password and current salt. For rotate/disable, it is the key derived from
  the current password, current salt and the current Secret Key. The server
  never learns the Secret Key; it only compares `bcrypt(current_auth_key)`.
- **2FA if enabled:** when `users.totp_enabled` is set, a valid TOTP code (or
  a recovery code, via the existing `verifyTotpOrRecovery` guard and its
  lockout/`429`/`503` behaviour) is required in the request body as `code`.
- **Email-2FA baseline (decided 2026-12-17, follow-up 1; accepted debt):**
  only TOTP is required for enable/rotate; an account with email 2FA and no
  TOTP relies on the password and its authenticated session. This follows the
  existing "password + 2FA" convention for sensitive actions, which gates only
  TOTP (`verifyRecoveryKeyActionAuth` in `controllers/me.controller.js`; the
  same convention as `disableEmail2FA`, which also checks the password only).
  The consequence is stated plainly: **an attacker who has the password AND a
  live session can turn a Secret Key on and lock the owner out of new
  devices.** That is the same power as changing the password — an attacker
  with password + session can already change the password and re-wrap the
  identity — so enabling a Secret Key does not create a new capability. This
  is accepted debt and is repeated in §14.1. Enforcing email 2FA for these
  actions (a purpose-bound email challenge, separate from login codes) is not
  in this design; it would be a later security hardening, not a pending
  blocker.
- **Recovery Key prerequisite (decided 2026-12-17, follow-up 2):** for enable
  and rotate, a Recovery Key row
  must exist for the account and be bound to the current identity public key
  (`recovery_keys.user_id = users.id`, `recovery_keys.public_key =
  expected_identity_public_key`). If it does not exist, refuse with 409
  `recovery_key_required` and leave state untouched. This guarantees that
  enabling a Secret Key never removes the user's only way back in: with a
  Recovery Key, forgetting the Secret Key is recoverable; without one it would
  be permanent. The client checks `GET /api/me/recovery-key` first and
  enables the "Turn on Secret Key" button only when `enabled` is true; the
  server enforces the same rule regardless. The new Secret Key is generated
  and shown **after** the Recovery Key step, not before.
- **Disable** does not require a Recovery Key: removing the Secret Key lowers
  protection and leaves the existing Recovery Key (if any) valid. The client
  still shows the loss warning if no Recovery Key exists, because the account
  will then be password-only.
- **Already-on / not-on guards:** enable on a flag-1 account → 409
  `already_enabled`; rotate/disable on a flag-0 account → 409 `not_enabled`.
  These are state checks after re-authentication so they cannot be used as an
  unauthenticated oracle.
- **Identity required:** the account must have an identity row (`identity_keys`)
  for the re-wrap; no identity → 409 `no_identity`. In the product both
  registration and first login create the identity before the user can reach
  Settings, so this is a guard, not a normal path.
- **No Secret Key during registration:** registration, email verification,
  forced password change and initial identity creation always use the zero
  slot. The Secret Key can only be turned on by an authenticated upgrade
  request. A client that registers with a non-zero slot (a modified client)
  would create an account with `auth_scheme = 3`, `secret_key_enabled = 0`
  that only that client's Secret-Key-derived login can open: the normal client's
  zero-slot login fails with the generic 401, the flag says off, and
  registration creates no Recovery Key, so the account is effectively wedged.
  This is unsupported self-harm and is documented in §14; the server cannot
  verify the slot.

### 7.2 Endpoints and request shapes (13.2b shipped; 13.2c kill-switch semantics)

All three endpoints require a normal authenticated session (`Authorization:
Bearer`), not the restricted password-change token. They are rate-limited by
a new `secretKeySettingsRateLimiter` modelled on
`recoveryKeySettingsRateLimiter`: window 10 minutes, max 10, key
`secret-key-settings:${userOrIpKey(req)}`, message "Too many requests, please
try again later". A separate limiter keeps the Recovery Key settings budget
independent. **13.2b shipped** `services/secretKey.service.js`, the controller
handlers and the three routes. **13.2c makes
`SECRET_KEY_UPGRADE_ENABLED` a kill switch for new exposure only:**

- With the flag `false`, `POST /api/me/secret-key` (enable) and `PUT
  /api/me/secret-key` (rotate) are not mounted, so anonymous and
  authenticated callers alike get an ordinary 404 for either method (the
  handler also refuses non-disable modes with 404 as defence in depth). No
  new account can acquire or rotate a Secret Key while the switch is off.
- `DELETE /api/me/secret-key` (disable) is **always mounted**, with the same
  `authenticate`, `secretKeySettingsRateLimiter`, current-password/TOTP proof
  and atomic transaction in every flag state. Anonymous callers get 401; an
  authenticated account with no Secret Key gets the post-auth 409 `not_enabled`
  (leaking no existence signal before credentials); an existing Secret Key
  account can always disable, even while the flag is off. The kill switch
  therefore cannot lock an existing Secret Key account out: it can still log
  in with its Secret Key, recover (with the two-sided `new_secret_key`
  contract in §8.2), rotate its identity, and turn the Secret Key off.
- Flag-off/flag-on only changes route exposure; the schema invariant and the
  handler/recovery/rotation rules are identical in both states, and toggling
  the flag on the same database never rewrites account state. Pinned by
  `tests/secret-key-server.test.mjs` — tests `secret-key server: flag off
  mounts only DELETE /secret-key (POST/PUT 404; 401 anonymous; post-auth 409
  not_enabled without a key)`, `secret-key server: toggling the flag off on an
  existing database keeps Secret Key login/recovery/disable working; POST/PUT
  stay 404`, and `secret-key state machine: many orderings of recovery
  setup/replace/remove, /complete, identity rotation, enable/rotate/disable,
  and account deletion preserve the flag=>recovery invariant and leave
  refusals byte-unchanged`; and by `tests/secret-key-absence.test.mjs` — test
  `13.2b flag-off Secret Key: new accounts store secret_key_enabled 0 and every
  API response carries no Secret Key state`.

`SECRET_KEY_UPGRADE_ENABLED` is parsed strictly before the rest of startup
(`server.js` calls `readSecretKeyUpgradeEnabled()` after `dotenv` and
`prepareFirstRunSecrets()`, before requiring `config/constants.js`, which
re-reads the same helper). Unset, empty or whitespace-only is `false`; exactly
`true` or `false` after trimming is that boolean; every other value (including
`TRUE`, `False`, `1`, `yes`, `on`, `off` or a misspelling) is a FATAL startup
error naming the variable and the accepted values, never echoing the value and
never falling back. Any other environment variable whose uppercased name with
non-alphanumerics removed starts with `SECRETKEYUPGRADE` but is not the exact
canonical name is also FATAL, naming the offending variable and
`SECRET_KEY_UPGRADE_ENABLED`; unrelated variables are ignored. The helper is
dependency-free (`utils/envFlags.js`: `parseStrictBooleanEnv`,
`nearMissSecretKeyUpgradeEnvNames`, `readSecretKeyUpgradeEnabled`) so it can
run before the secret/first-run checks. Pinned by
`tests/secret-key-flag-parsing.test.mjs` — tests `flag parsing:
unset/empty/whitespace and exact true/false after trim load with the expected
boolean`, `flag parsing: every non-boolean value is FATAL naming the variable
and accepted values, never echoing the value`, `flag parsing: near-miss
environment names are FATAL naming the offending name and the correct name`,
`flag parsing: unrelated environment variables are ignored (values never
validated by the flag parser)`, and `flag parsing: server.js
validates the flag before requiring config/constants.js, and the helper is
dependency-free`.

The `POST /api/me/reauth` and `GET /api/me/secret-key` rows below are **13.3c
proposals, not shipped**; 13.2b/13.2c serve no Secret Key status/reauth
endpoint at all.

Routes (in `routes/me.routes.js`; the first three are shipped in 13.2b):

| Method + path | Action |
|---|---|
| `POST /api/me/secret-key` | **shipped 13.2b; 13.2c kill-switch gated (new exposure)** — enable (none → new Secret Key); 404 while the flag is off |
| `PUT /api/me/secret-key` | **shipped 13.2b; 13.2c kill-switch gated (new exposure)** — rotate (old → new Secret Key); 404 while the flag is off |
| `DELETE /api/me/secret-key` | **shipped 13.2b; always mounted in 13.2c** — disable (Secret Key → none); body carries the same re-wrap fields, so it is a body-bearing DELETE (Express `express.json()` parses it; no proxy alias is shipped) |
| `POST /api/me/reauth` | **not shipped (13.3c)** — re-authenticate current password (+TOTP) for "Show Secret Key" (§8.3); no state change |
| `GET /api/me/secret-key` | **not proposed/shipped** — no Secret Key state is served (§9). Settings uses `GET /api/me/recovery-key` for the Recovery Key prerequisite/status. The client's view of "on/off" comes from the slot it used for a successful login in this session, or from the manage flow's re-authentication/`409` outcomes; a device that has neither shows "Not checked on this device" rather than asking the server for a flag. |

Client-side state inference (no server flag; **13.3c Settings design** — 13.2b's
`secret-key-service.js` does not call a reauth endpoint or infer/persist the
state):

- After a successful password login, the client knows which slot it used: a
  real Secret Key means "on"; the zero slot means "off" (a zero-slot login on
  an account that has a Secret Key fails with the generic 401). The client
  keeps that fact in memory for the session; it is not persisted on the web.
- On a restored/auto-unlocked session where no login happened in this
  process, the state is unknown. Settings shows "Secret Key: Not checked on
  this device" with a "Check status" action: ask for the password and the
  optional current Secret Key, derive the matching candidate and call
  `POST /api/me/reauth`. Success with a real key → on; success with the zero
  slot → off; both fail → wrong password. At most two requests, subject to
  `secretKeySettingsRateLimiter`; this requires the owner's own credentials
  and is not an enumeration surface.
- The manage flow resolves the state before offering an action: if the state
  is unknown it runs the Check-status re-authentication (password + optional
  current Secret Key; up to the zero-slot and real-slot candidates) and then
  shows "Turn on" or "Change / Turn off" for the answer. If the user picks an
  action directly, a generic 401 after a zero-slot attempt means "enter the
  current Secret Key if this account has one"; the check is re-run, and the
  server's post-re-auth `already_enabled` / `not_enabled` is the final guard
  ("This account already has a Secret Key — enter it to change or turn it
  off" / "This account has no Secret Key — turn one on instead").
- A saved local Secret Key record is **not** proof that the account currently
  has one (another device may have disabled or rotated it); presence alone
  must never render "On". Only the session's login slot, a successful
  re-authentication, or a server `409` after re-auth may set the display.

Request body (enable, rotate, disable):

```
{
  "current_auth_key": "<base64url 43 chars>",
  "code": "<TOTP or recovery code, only when TOTP is enrolled>",
  "new_auth_key": "<base64url 43 chars>",
  "new_kdf_salt": "<base64 16 bytes>",
  "new_kdf_iterations": 600000,
  "expected_identity_public_key": "<base64 32 bytes>",
  "identity": {
    "encryptedPrivateKey": "<base64 AES-GCM ciphertext>",
    "kdf": "PBKDF2-SHA-256+HKDF-SHA-256+SK-v1",
    "kdfParams": { "iterations": 600000 },
    "salt": "<base64 16 bytes, equals new_kdf_salt>",
    "iv": "<base64 12 bytes>",
    "version": 3
  }
}
```

- `identity` is the existing nested wrapper shape used by
  `changePassword`, `rotateIdentityKey` and recovery `/complete`; the flat
  shape of `POST /api/me/identity-key` is unchanged for initial creation.
- `new_kdf_salt` must differ from the account's current salt (fresh salt; 400
  `salt_reuse`). `new_auth_key` must differ from `current_auth_key` (400
  `credentials_unchanged`).
- `expected_identity_public_key` is the identity public key the client
  re-wrapped under; the server checks it against the stored
  `identity_keys.public_key` (409 `conflict` otherwise, before any write) and
  the service CASes `identity_keys.public_key` **and** the old
  `encrypted_private_key` wrapper (a stale/concurrent re-wrap rolls the whole
  transaction back and returns 409 `conflict`).
- `identity.salt` must equal `new_kdf_salt`, `identity.kdfParams.iterations`
  must equal `new_kdf_iterations`, and both must match the account's current
  iteration rules (`isValidIterations`).
- Raw password fields (`password`, `current_password`, `new_password`) are
  rejected with 400 `{error: "Raw passwords are not accepted. Update the
  app.", code: "raw_password_rejected"}`, matching `changePassword`.
- On success: `200` with `Cache-Control: no-store`, the same session/user
  fields as recovery `/complete` (minus `success` there), and
  `success: true`: exactly `{success, id, username, email, email_verified,
  is_admin, accent_color, auth_scheme: 3, token}`. `secret_key_enabled` is
  never included. The token is freshly signed with the new `token_version`;
  all sockets for the user are disconnected via
  `disconnectUserSockets(userId)` and the old token is revoked (401). The
  caller's client replaces its stored token. A client that loses the response
  still holds the new Secret Key it generated; it can sign in with the new
  credentials.

Why DELETE carries a body: disabling still needs the old credentials, the new
zero-slot credentials, and the fresh wrapper; a body-bearing DELETE is valid
HTTP and avoids a second two-step flow. If a proxy strips DELETE bodies, a
future 13.3c implementation may fall back to `POST /api/me/secret-key/disable` with the
same body; the server can expose both aliases during 13.2 if needed. This is
an implementation detail to settle in the 13.2 PR, not a wire guarantee.

### 7.3 The atomic transaction

The route handler resolves everything it can before the transaction, then the
service writes in one SQLite transaction (synchronous, better-sqlite3). Bcrypt
hashing of `new_auth_key` happens **before** the transaction starts, so the
database is not locked during bcrypt.

Pre-transaction checks (no writes): body shape; raw-password rejection;
authenticated user and `must_change_password` (403 `password_change_required`);
`auth_scheme = 3` (else 409 `scheme_unsupported`); current password compare
(401 generic); TOTP when enrolled (400/429/503 via the shared guard); then the
state checks (`already_enabled`, `not_enabled`, `no_identity`) and the wrapper
validation. State-dependent errors occur only after the password/TOTP check so
they cannot be probed without credentials.

Inside one transaction:

1. Load the account fresh (`id, password_hash, kdf_salt, kdf_iterations,
   auth_scheme, secret_key_enabled, is_active, must_change_password`).
2. Re-check current state (enable: `secret_key_enabled = 0`; rotate/disable:
   `secret_key_enabled = 1`). If the world changed since the pre-check,
   return 409 `conflict` without writing.
3. For enable and rotate, require the Recovery Key row
   (`SELECT public_key FROM recovery_keys WHERE user_id = ?`); missing or
   public key ≠ `expected_identity_public_key` → return 409
   `recovery_key_required` (missing) or `conflict` (mismatch). No writes yet.
4. CAS the user row:

```
UPDATE users
SET password_hash = ?, kdf_salt = ?, kdf_iterations = ?,
    secret_key_enabled = ?, updated_at = ?, token_version = token_version + 1
WHERE id = ? AND auth_scheme = 3 AND password_hash = ? AND secret_key_enabled = ?
```

   with the **old** `password_hash` and **old** flag as the CAS predicates.
   `must_change_password` is left as-is (this endpoint is refused for restricted
   passwords, so it is 0). `changes !== 1` → throw/return `conflict` (no writes
   have happened if the CAS failed; if the update matched, proceed).
5. CAS the identity row:

```
UPDATE identity_keys
SET encrypted_private_key = ?, kdf = ?, kdf_params = ?, salt = ?, iv = ?,
    version = 3, updated_at = ?
WHERE user_id = ? AND public_key = ? AND encrypted_private_key = ?
```

   `changes !== 1` → **throw**, which rolls back step 4 as well (the account
   keeps the old hash, old salt, old flag, old token_version and the old
   wrapper; the transaction leaves no partial state). A concurrent identity
   rotation or a stale wrapper wins; the client gets 409 `conflict`. This is
   shipped in `services/secretKey.service.js` and pinned by
   `tests/secret-key-service.test.mjs` — test `secret-key service: a stale
   identity wrapper rolls back the users update, flag and event (CAS
   atomicity)`.
6. Record a security event in the same transaction:
   `secret_key_enabled`, `secret_key_rotated`, or `secret_key_disabled`
   (`secret_key_recovery_reset` is recorded by recovery `/complete`, §8.2).
   **Shipped in 13.2b:** all four names are in `SECURITY_EVENT_KINDS` in
   `services/securityEvents.service.js` (allowlist now has eleven kinds), the
   kind CHECK is still shape-only, and the schema triggers that refuse
   `secret_key_enabled = 1` without a `recovery_keys` row are in
   `database/credentialSchema.js`. The schema anchor is the
   `user_security_events` table and its kind CHECK in
   `database/credentialSchema.js` (shape-only: non-empty, `[a-z0-9_]`, at most
   40 characters); the service allowlist is the gate.
   `SECURITY_EVENT_CAP_PER_KIND` = 20 applies per user and per kind unchanged
   (pruned in the same transaction); the existing read limit and the labels
   in `public/js/core/security-events.js` are extended in 13.3c (not in 13.2b;
   13.3b/13.3d do not add labels).
   The event
   never contains the Secret Key or any derived value.
7. Read back `token_version` for the fresh token.

After commit: `disconnectUserSockets(result.userId)`; sign the new token;
return the session-shape response documented in §7.2 (fresh token, no
`secret_key_enabled`). There is no window in which `password_hash` and the
wrapper disagree: both rows commit together or neither does.

**Concurrency and the delete/enable boundary (13.2c; no race test by
design).** The server uses one synchronous better-sqlite3 connection per
process (`config/database.js`). Each check-and-write body above runs inside
`db.transaction(...)` with no asynchronous yield, so on that single connection
one request's transaction runs to completion before another request's
transaction starts; an enable/rotate re-reads the account and Recovery Key row
inside its transaction and CASes the old flag, while account deletion
(`services/user.service.js` `deleteUser`, under the admin route's transaction)
removes the user and cascades the identity/recovery rows in one transaction.
Whichever transaction commits first is what the other sees: after deletion the
enable sees no account/recovery row and refuses, and after an enable commit the
deletion removes the enabled user together with its recovery row. The schema
triggers remain the backstop for direct SQL. The state-machine test exercises
sequential orderings (including delete-before/after enable) and refused steps;
**there is deliberately no concurrent delete-vs-enable race test** — the
argument relies on better-sqlite3's synchronous single-connection execution
and the check/write being in the same transaction, not on a stress test.
Concurrent SQLite writers from multiple processes sharing one database file
are outside that single-process argument and are not tested here.

What stays unchanged by an upgrade:

- The Recovery Key record (container, `WRC1`, its public key) is not modified.
  It was bound to the identity's **public** key, which does not change during
  an upgrade; the identity's private key is re-wrapped under the new
  `wrapKey`, but it is the same key pair. The Recovery Key remains valid after
  enable, rotate and disable (the container wraps the same private key; the
  recovery flow does not use the account password, salt or Secret Key).
  Recovery completion is a separate flow: it replaces the record atomically
  in the same transaction (§8.2, §8.5), and 13.2b requires a new Secret Key
  when the flag is on; the upgrade endpoints never touch the record.
- `must_change_password`, `is_admin`, email/2FA settings, `totp_enabled`,
  `token_version` semantics (bumped by 1) and all other account fields.
- `identity_keys.public_key`; only the wrapper columns and `updated_at`
  change.

Failure/rollback matrix (13.2b shipped responses; the client validates the
shape locally first, and the server re-checks every condition):

| Condition | HTTP | Body (code) | Writes | Notes |
|---|---|---|---|---|
| raw password field present | 400 | `raw_password_rejected` | none | same message as `changePassword` |
| malformed body / bad authKey shape / bad salt / iterations below floor / bad wrapper | 400 | `invalid_request` or existing specific error | none | local client validates first; server re-checks |
| `must_change_password = 1` | 403 | `password_change_required` | none | restricted token; client forces password change |
| legacy scheme (`auth_scheme != 3`) | 409 | `scheme_unsupported` | none | unreachable normally; a missing account is the auth middleware's 401 |
| wrong current password or current Secret Key | 401 | "Current password or Secret Key is incorrect." | none | one generic body; no state leaked |
| TOTP missing/wrong | 400 | "Invalid verification code" | none | existing guard counts attempts |
| TOTP locked | 429 | "Too many verification attempts" | none | existing guard |
| TOTP secret unreadable | 503 | existing `SECRET_UNREADABLE` message | none | existing guard |
| enable, no Recovery Key | 409 | `recovery_key_required` | none | after re-auth |
| enable, already on | 409 | `already_enabled` | none | after re-auth |
| rotate/disable, not on | 409 | `not_enabled` | none | after re-auth |
| no identity row | 409 | `no_identity` | none | after re-auth |
| identity row is not v3 | 409 | `identity_v1` | none | after re-auth; defensive |
| `new_kdf_salt` equals current salt | 400 | `salt_reuse` | none | after re-auth |
| `new_auth_key` equals current | 400 | `credentials_unchanged` | none | after re-auth |
| identity public key ≠ expected / concurrent change | 409 | `conflict` | none or rolled back | CAS failed |
| Recovery Key row public key ≠ expected | 409 | `conflict` | none | enable/rotate only; after re-auth |
| SQLite error after user update | 500 | "Secret Key change failed" | rolled back | transaction rollback |
| rate limit | 429 | "Too many requests, please try again later" | none | `secretKeySettingsRateLimiter` |
| enable: app closed before the server commit (key shown and re-type-confirmed, request not sent, or the client dies before the commit) | — | — | none | The new Secret Key never became active; the account still has no Secret Key and the old password/salt/wrapper still work. The next attempt generates a fresh key. |
| enable: app closed after the commit | 200 | `{success: true, id, username, email, email_verified, is_admin, accent_color, auth_scheme: 3, token}` | committed | Secret Key is on; the committed wrapper depends on the key the user saw and re-typed; losing it is recoverable through the Recovery Key (the enable prerequisite). The server cannot cryptographically verify the new slot; see §14. |
| rotate: app closed before the server commit | — | — | none | The old Secret Key, password, salt and wrapper are unchanged and still valid; the new key was never active. |
| rotate: app closed after the commit | 200 | `{success: true, token}` | committed | The new Secret Key is the only one that works; it was shown and re-type-confirmed before the request; the old key is invalid and other devices are signed out. |
| success (all three) | 200 | `{success: true, id, username, email, email_verified, is_admin, accent_color, auth_scheme: 3, token}` | committed | sockets disconnected; old token 401 |

The four "app closed" rows are the closed-mid-flow cases of follow-up 4c for
enable and rotate; the recovery-with-Secret-Key rows are in §8.5.

Client-side round-trip self-check before the request (implemented in
`public/js/crypto/secret-key-service.js` in 13.2b; the enable/rotate/disable
Settings UI that calls it is 13.3c, while the 13.3b login and 13.3d
forced-recovery UIs call the login/recovery paths):

1. Generate the new Secret Key (enable/rotate) or use the zero slot (disable);
   generate a fresh salt; derive old credentials (password + old slot) and new
   credentials (password + new slot).
2. Fetch the current identity. Decrypt the identity private key with the old
   password/salt/old slot; if that fails, stop locally — do not send anything
   (the user mistyped the current password or Secret Key; no server call, no
   rate-limit spend).
3. Re-encrypt the private key with the new password/salt/new slot (the
   existing `encryptIdentityPkcs8` flow). Decrypt the newly encrypted wrapper
   with the new credentials and compare the recovered public key to
   `expected_identity_public_key`; also check that the new authKey equals a
   fresh re-derivation. Only then send the request.
4. Hold the new Secret Key (and new token) in memory; on success, purge the
   cached unlock key (`clearLocalUnlockKeyAfterSecretKeyChange`, best effort;
   the service never persists the Secret Key itself) and replace the token.
   The 13.3c Settings UI is what commits the local "saved Secret Key" record
   for enable/rotate (bundled, protected backend only; 13.3c is not built;
   13.3b login and 13.3d forced recovery save through
   `finalizeLoginSecretKey` / `finalizeRecoverySecretKey`). If the server
   returns an error, keep the old password, old Secret Key and old token;
   show the mapped message; zero the generated new key bytes unless the user
   asks to see/retry.
5. If the request fails ambiguously (network error after send, timeout), the
   outcome is unknown. Keep **both** candidate credentials and the new Secret
   Key in memory for the app session (never written to disk); do not delete
   anything; tell the user to try signing in with the new password and Secret
   Key, and if that fails, the old ones still apply. Never lose the newly
   generated Secret Key before the outcome is known. Do not auto-retry: a
   retry after an unknown outcome could send a second, different key. If the
   user chooses to retry, reuse the same pending new Secret Key and salt, and
   treat a 401 as "the earlier attempt may have committed — try the new
   credentials". The bundled app keeps the pending candidate until a login
   confirms one of them or the user discards it explicitly.

Enable/rotate ordering with the onboarding/Settings UI: the new Secret Key is
generated and shown **before** the request is sent, and the user must re-type
a set of randomly chosen groups of it (proposed: three groups, matching the
existing Recovery Key retype pattern in `createRecoveryEnrolmentFlow` in
`public/js/settings/settings-security.js`). The commit action stays disabled
until the re-typed groups match. Only then is the request sent. The server
commit may still fail; the UI then says nothing changed and the user still
has the new key in front of them (they can discard it; the account still uses
the old credentials). This is the 2026-12-17 follow-up 4c rule: there is no
state in which the server holds a password or wrapper that depends on a
Secret Key the user never saw or saved. A key shown but not committed is
harmless; a key committed but not saved would be fatal, so re-type
confirmation gates the commit.

---

## 8. Recovery with a Secret Key

### 8.1 Container and `/start` / `/verify-2fa` unchanged

The Recovery Key itself is unchanged in every way: a 32-byte key, 55
characters, `WRC1` container, existing labels (`Wire-Recovery-Wrap-v1`,
`Wire-Recovery-Auth-v1`, `Wire-Recovery-Key-v1`), no Secret Key entry.
Recovery `/start` and `/verify-2fa` are unchanged and indistinguishable for
accounts with and without a Secret Key: no flag is returned, the same
`Recovery failed` generic errors apply, and the same rate limiters and TOTP
guard apply. The recovery flow cannot use the Secret Key, by design: the point
of the Recovery Key is to get back in when the password and/or Secret Key are
lost, and the record is bound to the identity key pair, not to the account's
KDF password/salt/Secret Key.

### 8.2 `/complete`: forced NEW Secret Key (shipped 13.2b, enforced in every kill-switch state in 13.2c) and atomic new Recovery Key record (shipped 11.4)

**Update (ROADMAP 11.4 + 13.2b, shipped):** the atomic Recovery Key
replacement is current behaviour for all accounts, with the wire shape
`new_recovery_key: {recovery_auth_key, record: {version, iv, ciphertext},
identity_public_key}` (see `docs/RECOVERY_KEY_DESIGN.md`). 13.2b adds the
optional `new_secret_key` boolean (the draft name `new_secret_key_created` was
never shipped) and the Secret Key enforcement below, in
`services/recoveryLogin.service.js` (`validateCompletePayload`,
`completeRecovery`). Recovery `/start` and `/complete` are never gated by
`SECRET_KEY_UPGRADE_ENABLED`: the two-sided rule here applies whenever the
account's `secret_key_enabled` is 1 (field `true` required) or 0 (field absent
required) in both kill-switch states, so the switch cannot block an existing
Secret Key account's recovery path. The whole contract is testable while the feature is dark;
the client side that drives it is in `public/js/crypto/recovery-service.js`,
with the forced-new-Secret-Key UI (loss warning, re-type confirmation and
save-once screen) shipped in 13.3d (§11.4).

`POST /api/auth/recovery/complete` keeps the fields it accepts today
(`ticket`, `new_auth_key`, `new_kdf_salt`, `new_kdf_iterations`, `identity`,
`new_recovery_key`; `validateCompletePayload`) and adds one:

```
{
  "ticket": "...",
  "new_auth_key": "<base64url>",
  "new_kdf_salt": "<base64>",
  "new_kdf_iterations": 600000,
  "identity": { ... version 3 ... },
  "new_recovery_key": {
    "recovery_auth_key": "<base64 32 bytes>",
    "record": {
      "version": 1,
      "iv": "<base64 12 bytes>",
      "ciphertext": "<base64>"
    },
    "identity_public_key": "<base64 32 bytes>"
  },
  "new_secret_key": false | true
}
```

`new_secret_key` must be a boolean if present; absent is treated as `false`;
any other value is 400 `invalid_request`. The shipped client **omits** the
field on the first (zero-slot) attempt, so the flag-0 flow is byte-compatible
with 11.4; it sends `true` only on a forced retry after 409
`secret_key_required`.

`new_recovery_key` is the shipped 11.4 contract: always required on
`/complete` (a recovery ticket exists only when the account has a
`recovery_keys` row; absent → 400 `recovery_key_record_required`; malformed
→ 400 `invalid_request`); `identity_public_key` must equal the current
identity public key (409 `public_key_mismatch`, and recovery still cannot
change the identity); `recovery_auth_key` must hash differently from the
record being replaced (400 `recovery_key_reuse`).

Inside the `completeRecovery` transaction, after the existing ticket, user,
fresh-salt, record, identity and CAS checks, before the ticket is consumed and
before any write (**shipped**):

- If the account's `secret_key_enabled = 1`:
  - `new_secret_key === true` → proceed with the new Secret Key the
    client used to derive `new_auth_key` and the wrapper.
  - otherwise → return 409 `{error: "This account has a Secret Key. Create a
    new one to finish recovering.", code: "secret_key_required"}`. **The
    ticket is not consumed and no state changes** (and the Recovery Key record
    is not replaced); the user can retry with a new Secret Key within the
    ticket lifetime. No event is recorded; the attempt/ticket row, users row,
    identity row and recovery row stay byte-identical.
- If the account's `secret_key_enabled = 0`:
  - field absent → proceed with the shipped 11.4 zero-slot flow.
  - field present at all (even `false`, which the 13.2 draft said should
    proceed) → return **400** `{error: "This account does not use a Secret Key.
    Leave it off; you can turn one on later in Settings.", code:
    "secret_key_not_enabled"}`; ticket not consumed, no state changes. This
    is a deliberate deviation from the draft (which said 409 and allowed
    `false`): per the owner's 13.2b requirement, any client that sends the
    field to a flag-0 account is refused. Our client never sends the field on
    a zero-slot attempt. Under decision 8 the new Secret Key is forced only
    when the account had one; a no-SK account can opt in after recovery in
    Settings.

On success, the single transaction commits: new password hash, new salt, new
iterations, `must_change_password = 0`, `token_version + 1`, the identity
rewrite (CAS on the old hash and public key), ticket consumed and attempt /
2FA challenge rows cleared, the recovery record **replaced in place** with
`new_recovery_key` (CAS on the old `recovery_auth_hash` and `public_key`; the
old key is consumed and the new one installed in the same transaction — never
"delete now, create later"), and the existing `recovered` security event. For
an account with a Secret Key (`new_secret_key === true`), the new `authKey`
and wrapper are both derived with the new Secret Key (the client already
derived them with the new slot); the flag stays `1`, and
`secret_key_recovery_reset` is recorded in the same transaction (so "the old
Secret Key is no longer valid" is auditable). The response is
`200 {id, username, email, email_verified, is_admin, accent_color,
auth_scheme: 3, token}` (no `success`, no `secret_key_enabled`; same shape as
the upgraded session response minus `success`). The old password, old Secret
Key and old Recovery Key no longer work; other devices' tokens are revoked and
they must enter the new Secret Key on next login. The server cannot
cryptographically verify that the wrapper was derived with a non-zero slot;
`new_secret_key: true` is a client attestation, backed by the new salt,
wrapper and authKey the server does see (§14).

Recovery never enables a Secret Key on an account that did not have one, and
never leaves one on without the client having used a new one. The `409` is
enforced before ticket consumption; if the ticket expires before a successful
commit, the retry fails with the existing `invalid_ticket` and the flow
restarts with nothing changed (the old Recovery Key is still valid, because
the record was never replaced; the client keeps any pending new keys in
memory and shows them again only if they are reused; see §8.5 and §11.4).

Client sequence (the `recovery-service.js` mechanics are shipped in 13.2b; the
Recovery Key record change is shipped in 11.4; the forced-new-SK screen is
shipped in 13.3d):

1. User completes `/start`, `/verify-2fa`, enters a new password.
   `prepareRecoveryLogin({recoveryKeyText, ticket, newPassword})` derives new
   credentials with the zero slot (it does not know the account state),
   generates a **new Recovery Key**, builds `new_recovery_key`, wraps the
   identity under the new password + new Recovery Key and runs the round-trip
   self-check. The 11.4 UI shows the new Recovery Key and requires re-type
   confirmation before `submitRecoveryLogin` sends; the old Recovery Key
   becomes spent only if the commit succeeds.
2. `submitRecoveryLogin` sends `/complete` with `new_recovery_key` and
   **without** `new_secret_key` (the field is omitted on the zero-slot
   attempt).
3. If the server answers 409 `secret_key_required`, the client throws
   `RecoveryLoginError` (`.code`, `.status`); the 13.3d UI then shows the
   forced-new Secret Key screen. The forced prepare is
   `prepareRecoveryLogin({recoveryKeyText, ticket, newPassword,
   secretKeyBytes, reuseRecoveryKey: pending, confirmSecretKey})`: it reuses
   the pending new Recovery Key, salt and recovery auth key, re-derives
   `new_auth_key`, re-wraps the identity under the new Secret Key, self-checks
   again, and calls the service-level `confirmSecretKey({keyText})` callback
   (13.3d UI implements the re-type check; returning the shown key text is
   what records `secretKeyConfirmed`). A malformed or cross-account/invalid
   reuse pending fails `invalid_pending` without mutating the old pending. The retry
   `submitRecoveryLogin` then sends `new_secret_key: true` with the **same**
   `new_recovery_key` (the record wraps the same identity private key and
   does not depend on the password or Secret Key, so it remains valid); the
   ticket from `/start` is reused. A forced pending submitted with
   `secretKeyConfirmed !== true` refuses locally with `confirmation_required`
   and sends nothing. If the retry gets `invalid_ticket`, nothing was changed;
   the forced card keeps the candidate key visible read-only, disables
   retype/confirm, enables Start recovery again / Back to sign in and tells
   the user to start recovery again (definitive, not ambiguous; pinned by
   `tests/recovery-secret-key-ui-browser.test.mjs` — test `recovery Secret Key
   UI: forced retry after ticket expiry is definitive, not ambiguous`).
   Pending keys are held only in memory; reloading loses them and nothing was
   committed.
4. Other 409/401 outcomes are mapped as today.
5. On success the session is established and the new Recovery Key record is
   **already installed**; there is no post-recovery "Set up a new Recovery
   Key" dialog and no "I understand I will have no way back" escape (the
   atomic record replaced the old one; shipped in 11.4, §8.5). The service
   returns the user/session fields (no `secret_key_enabled`, no `success`).
6. The new Secret Key is stored on the bundled app if the backend is protected
   (§10), and an old saved record is cleared if that store is refused; the web
   never stores it. 13.2b's service layer never persists the Secret Key
   itself; 13.3d's `finalizeRecoverySecretKey` stores/clears through the
   13.3a IPC after the forced commit and sets the session marker. The user's
   old Secret Key and old Recovery Key are not reused.
7. Ambiguous outcome (network error/timeout after sending): the 11.4 UI keeps
   the pending new Recovery Key in memory, does not auto-retry, and tells the
   user to try signing in with the new password; the new Recovery Key on
   screen is the one installed if the commit happened, and if sign-in with the
   new credentials fails, the old credentials and old Recovery Key still
   apply. The 13.3d forced retry keeps the pending new Secret Key too, shows
   the exact "We could not confirm the change..." copy without claiming
   "nothing has changed", and sends the user to sign in; pinned by
   `tests/recovery-secret-key-ui-browser.test.mjs` — test `recovery Secret Key
   UI: web lost response after forced commit shows the exact ambiguous copy`.
   A local identity-restore failure after a committed forced retry sends the
   user to sign in with the separate three-secret message (pinned by
   `tests/recovery-secret-key-ui-browser.test.mjs` — test `recovery Secret Key
   UI: forced local identity failure uses the three-secret message after
   commit`).

### 8.3 "Show Secret Key again"

The Secret Key is shown only on explicit request, and only after
re-authentication:

- `POST /api/me/reauth` body `{current_auth_key, code?}` → `200 {success:
  true}`; wrong credentials → 401 with the same generic "Current password or
  Secret Key is incorrect."; TOTP rules as in §7.1; rate-limited by
  `secretKeySettingsRateLimiter`. No state changes, no token rotation.
- The server does not store the Secret Key, so it cannot return it. "Show" is
  a **local** operation: bundled app on a protected backend reads its stored
  record for the current origin and username, and only after `/reauth`
  succeeds reveals the text in a modal. If there is no stored record (web,
  unprotected backend, another device, or the user forgot it), the action is
  unavailable and the UI says so: "Your Secret Key is not stored on this
  device. It can only be shown where the bundled app saved it; enter it when
  asked, or use your Recovery Key."
- The reveal modal auto-hides after a short timeout and on close; the value is
  never put in the URL, logs, clipboard automatically, or persisted in web
  storage. Copying is a user action.
- On the web, Show is not offered; the honest label explains that the browser
  never stores it.
- The enable/rotate/disable endpoints perform the same current-credential
  check themselves; `/reauth` does not issue a reusable re-authentication
  token. It exists for the show case (and any future sensitive read), and 08b
  only specifies that use.

### 8.4 Other credential actions with a Secret Key

Every existing endpoint whose body carries `current_auth_key` needs the client
to derive it with the current Secret Key when the account has one. The wire
shapes do not change; the v3 wrapper fields and the generic current-credential
message do:

- **Password change** (`PUT /api/me/password`, `changePassword`): keeps the
  current Secret Key (the slot is unchanged), uses a fresh salt, re-wraps the
  identity under the new password + same Secret Key, bumps `token_version`,
  causes the client to clear its cached unlock key (the old `wrapKey`; see
  `public/js/settings/settings-security.js`), and does not change
  `secret_key_enabled`. The
  client's `prepareCredentialChange` takes the Secret Key and derives both old
  and new credentials with it. Forced password change (`must_change_password`,
  restricted token) follows the same derivation; an account with a Secret Key
  in forced-change state is not reachable through the product (registration
  and admin creation use the zero slot), and the client will use the zero slot
  if it has no stored/typed key; server-side validation would then fail the
  current-auth check, which is the safe outcome.
- **Identity rotation** (`POST /api/me/identity-key/rotate`): uses the current
  Secret Key for the wrapper (the wrapper is re-encrypted under the same
  `wrapKey`, since the password, salt and Secret Key do not change). The
  identity public key changes. **While a Secret Key is on (decided 2026-12-17,
  follow-up 4a):** the request must carry the new Recovery Key record. **The
  record-replacement half is shipped in 11.4 for all accounts**:
  `new_recovery_key` is `{recovery_auth_key, record:{version, iv, ciphertext},
  identity_public_key}` where `identity_public_key` is the new identity's,
  and the server rejects a record-bearing rotation without it (400
  `recovery_key_record_required`; malformed 400 `invalid_request`; old public
  key 409 `public_key_mismatch`; a reused auth key 400
  `recovery_key_reuse`). The old record is replaced by CAS UPDATE in the
  **same transaction** as the identity update, never "delete now, create
  later" (§8.5); the existing `trg_recovery_keys_public_key_write_once`
  trigger was adjusted to allow that in-transaction move only. A record-less
  rotation still works and an optional `new_recovery_key` is installed.
  **13.2b shipped:** rotation preserves `secret_key_enabled` (the flag is not
  touched) and the 11.4 record-replacement rule already covers the 4a
  requirement without a new Secret-Key-specific gate: an account with the flag
  on always has a `recovery_keys` row (schema trigger, §7.3; DELETE is refused
  while on, below), so a rotation on such an account must carry
  `new_recovery_key` and replaces it atomically; a rotation cannot leave a
  flag-1 account without a record. Pinned by
  `tests/secret-key-server.test.mjs` — test `secret-key server: identity
  rotation while flag=1 atomically replaces identity and Recovery Key,
  preserving the Secret Key state`.
  **Proposed for 13.3c (not built):** after the new identity key pair is
  generated, the client generates the new Recovery Key wrapping the new
  identity private key, shows it and requires the re-type confirmation
  **before** sending the rotation (the 11.4 helpers
  `prepareRotationRecoveryKey` / `submitIdentityRotation` already implement
  the local-prepare and request parts; there is no product rotation UI). The
  13.3d forced-recovery UI reuses the same pending/new-key re-type pattern for
  recovery, not rotation. `secret_key_enabled` stays as it was. If the
  replacement fails (SQLite error or conflict), the whole transaction rolls
  back and the old identity and old Recovery Key record stay valid.
- **Recovery Key set / replace / remove** (`PUT/DELETE /api/me/recovery-key`):
  the current-auth check uses the current Secret Key; the container contents
  and labels are unchanged; `verifyRecoveryKeyActionAuth` still requires the
  current password and TOTP where enrolled (email-2FA-only convention as in
  §7.1). **13.2b overrides the earlier "removing while on leaves no path"
  design:** `DELETE /api/me/recovery-key` returns **409
  `recovery_key_required`** with message `This account uses a Secret Key.
  Turn it off before removing the Recovery Key.` while `secret_key_enabled =
  1` (`deleteRecoveryKey` in `services/recoveryKey.service.js` checks the
  flag in its transaction before deleting; no `recovery_key_removed` event is
  recorded and the row is untouched). After disabling, DELETE succeeds and
  records `recovery_key_removed` as before. Pinned by
  `tests/secret-key-server.test.mjs` — tests `secret-key server: rotate
  changes the Secret Key with CAS/event/revocation; disable returns to zero
  slot; Recovery Key delete is refused while on and allowed after` and
  `secret-key server: the dedicated limiter allows 10 settings attempts, then
  429s all three methods without touching the recovery-key budget`.
- **Upgrade** (enable/rotate/disable): §7.
- **Other endpoints** that require `current_auth_key`: search the codebase in
  13.2 for `current_auth_key` and update each client caller to supply the
  Secret Key slot and each server 401 to the single generic message. The
  existing list is `changePassword`, `rotateIdentityKey`, recovery-key
  PUT/DELETE and their helpers; the upgrade/reauth endpoints are new.

`migrate_first` was removed with the clean break; none of these endpoints has a
scheme check left beyond "the session is scheme 3" (and in practice only
scheme-3 accounts can hold a session).

### 8.5 No window without a recovery path (2026-12-17 follow-ups 4a/4b/4c)

**Update (ROADMAP 11.4, shipped):** the Recovery Key half of 4a/4b is now
current behaviour for **all** accounts: `/complete` and identity rotation
atomically replace the `recovery_keys` row via `new_recovery_key:{recovery_auth_key,
record, identity_public_key}`, the new key is shown and re-type-confirmed
before `/complete`, and the forced post-recovery step was removed (see
`docs/RECOVERY_KEY_DESIGN.md` and `docs/SECURITY_CLAIMS.md`).
**Update (ROADMAP 13.2b, shipped behind the flag):** the server side of the
Secret Key parts is built: `/complete` on a flag-1 account requires
`new_secret_key: true` (409 `secret_key_required`, ticket untouched) and
records `secret_key_recovery_reset` on success; enable requires a Recovery
Key and DELETE is refused with 409 `recovery_key_required` while the flag is
on (so a flag-1 account always has a record); identity rotation preserves the
flag and replaces an existing record atomically under the 11.4 rule; the
client service layer implements the re-type confirmation callback for the
forced new Secret Key and the local self-check. **Still 13.3c:** the
enable/rotate/disable Settings screens, Settings saved-key storage, the "show
again" flow and the full closed-mid-flow UI matrix; 13.3b shipped the login
surface and 13.3d the forced-recovery screen (the server/service states are
pinned by the E2E test below). The pre-11.4 behaviour below is kept as the
problem statement.

#### Pre-11.4 behaviour (historical, replaced by 11.4 for Recovery Keys)

- **Recovery deletes the record at `/complete`, and the new one is created
  later.** `completeRecovery` in `services/recoveryLogin.service.js` runs one
  SQLite transaction: CAS-consume the ticket, update `users`, re-wrap the
  identity, `DELETE FROM recovery_keys` (CAS on `recovery_auth_hash` and
  `public_key`), clear the flow rows and write the `recovered` event. **That
  transaction writes no new recovery record.** It commits with
  `recovery_keys` empty for the account.
- **The new record comes from a separate later request.** After
  `completeRecoveryLogin` (`public/js/crypto/recovery-service.js`) succeeds,
  `public/js/core/auth.js` adopts the session and initializes the identity;
  after the app mounts, `showRecoveryKeySetupRequired` in
  `public/js/settings/settings-security.js` (triggered by
  `takeForcedRecoveryKeyRequirement` in `public/js/core/security-events.js`,
  derived from the `recovered` event) opens a blocking dialog. The dialog
  either runs the enrolment flow (`beginRecoveryEnrolment` /
  `submitRecoveryKeyEnrolment` → `PUT /api/me/recovery-key`) or is dismissed
  by the explicit **"I understand I will have no way back"** acknowledgement
  (`acknowledgeForcedRecoveryKeyRequirement`), which creates no record.
- **Exact window:** from the commit of `/complete` (old `recovery_keys` row
  deleted) until a later successful `PUT /api/me/recovery-key` for the
  account, the account has **no Recovery Key row at all**. Closing the
  app/browser before that PUT, a failed status/event fetch (`showRecoveryKeySetupRequired`
  returns silently when `fetchRecoveryKeyStatus` fails; the caller catches and
  only warns), a failed enrolment request, or the acknowledgement all leave
  the account without a Recovery Key until they enrol later (a login on a
  browser/device that has not acknowledged the requirement re-triggers the
  dialog). If the user forgets the password before that later enrolment,
  recovery is impossible. No closed-mid-flow test pins this window today; the
  existing tests pin the transaction and the later forced step:
  `tests/recovery-login-server.test.mjs` (`recovery login: no second factor
  completes in one transaction and spends the key`),
  `tests/recovery-login-client.test.mjs` (`client recovery login: prepare
  builds the new key record locally and sends NOTHING`) and
  `tests/recovery-login-ui-browser.test.mjs` (the 11.4 titles replace the
  pre-11.4 `forces a new key` / `ack is honoured` tests).
- **Identity rotation deletes the record and leaves no replacement.**
  `rotateIdentityKey` in `controllers/me.controller.js` deletes the
  `recovery_keys` row in the same transaction as the identity update and the
  `identity_rotated` event; the user is warned. Pinned by
  `tests/recovery-key-server.test.mjs` (`recovery server: identity rotation
  deletes the recovery record`; `recovery server: rotation rollback leaves
  identity and recovery record untouched`) and
  `tests/security-events-server.test.mjs` (`security events: identity rotation
  is recorded in its transaction`).

#### Proposed rule 4a — identity rotation while a Secret Key is on

- **Shipped in 11.4 for all accounts:** existing rotation body plus
  `new_recovery_key` (`{recovery_auth_key, record:{version, iv, ciphertext},
  identity_public_key}`); `identity_public_key` must be the **new** identity's
  (old key → 409 `public_key_mismatch`). A rotation with an existing record is
  rejected without it (400 `recovery_key_record_required`; malformed 400
  `invalid_request`; reused auth key 400 `recovery_key_reuse`); a record-less
  rotation needs no key and an optional one is installed. Malformed payload
  is 400 `invalid_request`; missing/reused/mismatched record checks run
  after the current-credential check, with no writes.
- Inside the existing transaction: CAS-update `identity_keys`, insert
  `identity_key_rotations`, **CAS-replace the `recovery_keys` row** (UPDATE
  with a one-row check; the adjusted `trg_recovery_keys_public_key_write_once`
  permits the move only to a key already in `identity_keys` for that user), and
  write the existing `identity_rotated` event. No new `recovery_key_replaced`
  event kind was added. If any statement fails, everything rolls back: the old
  identity and the old Recovery Key record remain valid.
- The client (13.3c rotation UI; local helpers shipped in 11.4) generates the
  new identity key pair and a fresh Recovery
  Key, wraps the new identity private key under the new Recovery Key, runs the
  round-trip self-check (`unwrapRecoveryKey` returns the new PKCS#8 and the
  public key matches `identity.publicKey`), shows the new Recovery Key and
  requires the re-type confirmation **before** sending the rotation. The
  old Recovery Key is spent only if the rotation commits.
- **Remaining proposal:** gating the requirement on `secret_key_enabled = 1`
  and the 13.3c rotation UI (the atomic rule itself now applies to all
  accounts; the 11.4 client helpers exist, no product rotation UI does).
  13.2b needs no extra gate: a flag-1 account always has a record (above), so
  the 11.4 record-bearing rule applies; the rotation UI remains 13.3c.

#### Proposed rule 4b — recovery `/complete` carries and installs the new record

- **Shipped in 11.4 for all accounts:** §8.2 has `new_recovery_key` (the
  shipped `{recovery_auth_key, record, identity_public_key}` shape). The server
  binds it to the current identity public key (recovery cannot change the
  identity; `public_key_not_accepted` still rejects top-level public keys),
  and rejects a missing field when a record exists (400
  `recovery_key_record_required`), a malformed record (400 `invalid_request`),
  a mismatched public key (409 `public_key_mismatch`) or a record reusing the
  consumed record's auth key (400 `recovery_key_reuse`).
- Inside `completeRecovery`'s transaction, the old `DELETE FROM recovery_keys`
  is now a CAS **replace** (`UPDATE recovery_keys SET version = ?, iv = ?,
  ciphertext = ?, public_key = ?, recovery_auth_hash = ?, created_at = ? WHERE
  user_id = ? AND recovery_auth_hash = ? AND public_key = ?`; `changes !== 1`
  throws and rolls back, preserving the `stale_ticket` protection against a
  Replace mid-flow). The user row, identity re-wrap, ticket consumption,
  record replacement, flow-row cleanup and the existing `recovered` security
  event commit in one transaction. No `recovery_key_replaced` event kind was
  added (11.4 scope forbids new event kinds).
- Client: shipped in 11.4 as `prepareRecoveryLogin` (generate the new Recovery
  Key, build the record, wrap and self-check, show it and require the re-type
  confirmation before anything is sent) and `submitRecoveryLogin` (the single
  `/complete`). The forced-new-Secret-Key screen shipped in 13.3d and shows
  and re-type-confirms the new key before its retry; 13.2b's
  `prepareRecoveryLogin` already implements the forced retry and the
  `confirmSecretKey` callback (`reuseRecoveryKey`, `secretKeyConfirmed`,
  `confirmation_required`, `invalid_pending`), and `submitRecoveryLogin`
  sends `new_secret_key: true` only for a confirmed forced pending. The old
  post-recovery "Set up a new Recovery Key" dialog and the "I understand I
  will have no way back" acknowledgement were removed: the old key is
  replaced in the same transaction that spends it.
- **Recommendation: ALL accounts, one path — adopted in 11.4.** The record
  replacement is part of `completeRecovery`'s transaction for every recovery;
  no branch on `secret_key_enabled` is needed for it, and every account has a
  recovery path the moment recovery commits. Cost (3 lines):
  1. Server: `/complete` gains a required `new_recovery_key` and replaces the
     record atomically; the `recovery_keys` row would never be absent after a
     committed recovery; one code path, no SK branch for the record;
     only the existing `recovered` event is written.
  2. Client: every recovery shows and re-type-confirms the new Recovery Key
     before `/complete`; the post-recovery forced dialog and the "no way back"
     acknowledgement are removed, so a user cannot complete recovery without
     saving a new Recovery Key; shipped in 11.4.
  3. Compatibility: the `/complete` wire contract changed for all accounts in
     the 11.4 clean break (server and client together; no version negotiation).
  The alternative (apply the atomic record only to Secret-Key accounts) was not
  taken: 11.4 shipped one path for all accounts.
- Residual: the server cannot verify that `new_recovery_key` actually wraps
  the identity private key or that it is fresh; that is client-attested, like
  the Secret Key itself. The client round-trip self-check, the
  `recovery_auth_hash` reuse rejection and the public-key binding are the
  enforceable parts.

#### Closed mid-flow (app closed or crashed)

The 2026-12-17 follow-up 4c rule: in enable, rotate and recovery-with-SK the
new Secret Key is generated, shown and re-type-confirmed **before** the server
commit; the design rule is that there must be no state in which the server
holds a password or wrapper that depends on a Secret Key the user never saw or
saved. 13.2b builds the server/service mechanics (local self-check, re-type
confirmation callback, forced retry, atomic commit/refusal, purge of cached
unlock keys); the interactive screens that display the key and enforce
re-typing are 13.3b (login), 13.3d (forced recovery) and 13.3c (enable/rotate
Settings, not built). The server-side row states are pinned by
`tests/secret-key-server.test.mjs` (enable/rotate refusals, `/complete` 409
keeps the ticket and state) and the end-to-end service states by
`tests/secret-key-e2e.test.mjs` (real server + real client modules). The
matrix remains the acceptance list for the 13.3c enable/rotate UI; the 13.3d
recovery rows are pinned by `tests/recovery-secret-key-ui-browser.test.mjs`.

| Flow | point at which the app closes | server state | what the user holds | next step |
|---|---|---|---|---|
| enable | before the commit (request not sent, or in flight with no commit) | no Secret Key; old password/salt/wrapper still valid | old password; possibly a new Secret Key that was shown but never became active | retry; a fresh Secret Key is generated |
| enable | after the commit | Secret Key on; wrapper depends on the shown/confirmed key | the new Secret Key (shown and re-type-confirmed); Recovery Key exists (enable prerequisite) | sign in with the new Secret Key |
| rotate | before the commit | old Secret Key, password, salt and wrapper still valid | old Secret Key; the new one never became active | retry with the old credentials |
| rotate | after the commit | new Secret Key active; old Secret Key invalid; other devices signed out | the new Secret Key (shown and re-type-confirmed) | sign in with the new Secret Key |
| recovery with SK | before the first `/complete` (new Recovery Key shown/confirmed, nothing committed) | nothing changed; old Recovery Key record, old password and old Secret Key all valid | old Recovery Key; pending new Recovery Key never active | restart or retry the recovery |
| recovery with SK | after 409 `secret_key_required`, before the retry `/complete` | nothing changed; ticket not consumed; old recovery record intact | old Recovery Key still valid; pending new Secret Key and new Recovery Key never active | retry if the ticket is valid, otherwise restart |
| recovery with SK | after a successful `/complete` | new password, new Recovery Key record and new Secret Key all active in one transaction | the new Secret Key and new Recovery Key (both shown and re-type-confirmed before the commit) | sign in with the new password + Secret Key; the new Recovery Key is already installed |
| recovery without SK (shipped one path) | before the commit | nothing changed; old Recovery Key record and old password valid | old Recovery Key; pending new Recovery Key never active | restart or retry |
| recovery without SK (shipped one path) | after the commit | new password and new Recovery Key record active in one transaction | the new Recovery Key (shown and re-type-confirmed) | sign in with the new password; the new Recovery Key is already installed |

The "closed mid-flow" rows are the test matrix for the 13.3c enable/rotate UI
(not built); for recovery, 13.3d's UI tests
(`tests/recovery-secret-key-ui-browser.test.mjs`) cover the forced retry
before/after commit, leaving/restarting and expiry. The server/service states
above are asserted by the named 13.2b tests.

Failure responses for the atomic record rule (proposed; all before any write
unless noted):

| condition | HTTP | code | writes | notes |
|---|---|---|---|---|
| `new_recovery_key` absent (rotation with an existing record, or `/complete`) | 400 | `recovery_key_record_required` | none | after the current-credential/ticket checks; ticket remains usable |
| `new_recovery_key` malformed / wrong shape | 400 | `invalid_request` | none | mirrors the existing record validation |
| `new_recovery_key.recovery_auth_key` hashes to the record being replaced/consumed | 400 | `recovery_key_reuse` | none | spent key cannot be re-enrolled |
| `new_recovery_key.identity_public_key` is not the account's current identity public key | 409 | `public_key_mismatch` | none | rotation requires the NEW key; `/complete` requires the unchanged one |
| existing record or identity changed mid-flow | 409 | `stale_ticket` (recovery) / `conflict` (rotation) | none | existing CAS semantics |
| SQLite failure inside the transaction | 500 | generic failure | rolled back | old password/identity and old Recovery Key record stay valid |
| success | 200 | — | committed | user/identity + record replacement + existing event(s) in one transaction |

---

## 9. Non-enumeration

The server must not let an observer (or a logged-out client) learn whether an
account has a Secret Key. Concretely, in the 13.2b implementation:

- **No flag is served.** `secret_key_enabled` is never selected into a
  response, never included in `/api/me`, login responses, `/api/auth/kdf-params`,
  `/api/me/kdf-params`, `/api/me/identity-key`, recovery `/start` or
  `/verify-2fa`, recovery status, admin user listings, or any error message.
  It is read only by the server-side checks in §7 and §8. Tests assert its
  absence from the serialized responses they inspect.
- **`/api/auth/kdf-params`**: one response shape `{scheme: 3, salt, iterations}`
  for every input; a real account gets its real salt and iterations, every
  unknown/inactive/retired account gets `fakeKdfSalt(username)` and
  `KDF_ITERATIONS`. A Secret Key account and a no-Secret-Key account on the
  same scheme are indistinguishable here (and the fake-salt rule is unchanged
  from `docs/FAKE_SALT_SECRET_DESIGN.md`). Iterations are not a Secret Key
  signal: the same account's iteration count is returned for both states (the
  default is 600000; a higher custom count is not SK-dependent).
- **`/api/auth/login`**: the request carries `username` and `auth_key` only;
  there is no Secret Key field on the wire (the client never sends it). The
  server cannot tell whether `auth_key` was derived with the zero slot or a
  real Secret Key. All credential failures (unknown user, inactive account,
  malformed `auth_key`, scheme-1/2 row, wrong password, wrong Secret Key)
  return the same `401 {error: "Username, password or Secret Key is wrong."}`.
  Unknown/inactive/malformed/legacy accounts go through a dummy bcrypt compare
  (`authenticateUser`'s existing dummy-bcrypt pattern) so timing does not
  separate "no such account" from "wrong credentials"; a real scheme-3
  account does one bcrypt compare. Login rate limiting is unchanged and
  keyed by IP/username, not by SK state.
- **Registration**: `POST /api/auth/register` responses are unchanged and
  carry no Secret Key state; registration always creates flag 0. The client
  is required to register with the zero slot; the server cannot verify the
  slot it receives (§14), so the registration response still cannot reveal
  anything beyond "account created".
- **Recovery `/start` and `/verify-2fa`**: unchanged requests and responses
  for accounts with and without a Secret Key; no flag appears in the ticket
  response (`status: "ticket"`, `userId`, `identityPublicKey`, `record`,
  ...). The same generic 401 and rate limits apply.
- **Recovery `/complete`**: the state-dependent signals are the 409
  `secret_key_required` (flag 1 without `new_secret_key: true`) and the 400
  `secret_key_not_enabled` (flag 0 with the `new_secret_key` property present
  at all), returned **only after** a valid ticket, Recovery Key and second
  factor are proven. This residual is unavoidable if recovery must force a new
  Secret Key: the server must tell a valid recovery holder whether a new key
  is required. It is not an unauthenticated oracle: without a valid ticket the
  answer is the generic `invalid_ticket`; the ticket is single-use and
  short-lived; and the holder already knows the account's Recovery Key and
  2FA. Our client omits the field on the zero-slot attempt (so the flag-0
  shipped flow never triggers `secret_key_not_enabled`) and sends `true` only
  after the 409. Both checks occur before the ticket is consumed. Pinned by
  `tests/secret-key-server.test.mjs` — tests `secret-key server: /complete on
  a flag-1 account requires new_secret_key:true, keeps the ticket on 409, then
  atomically resets credentials and events` and `secret-key server: /complete
  on a flag-0 account refuses new_secret_key:false/true with 400 and the
  field-less shipped flow still succeeds`.
- **Identity rotation while a Secret Key is on**: the existing 11.4
  `recovery_key_record_required` (or `recovery_key_reuse`) rejection is
  returned only to an already-authenticated client after the
  current-credential check; the flag-1 account always has a record (schema and
  DELETE guard), so the 11.4 rule covers it without a new answer. That client
  already knows the Secret Key state from the login slot. It is not an
  observer oracle and no flag is served.
- **Login UI (13.3b, shipped)**: the form always shows the optional Secret Key field (bundled
  and web), or reveals it after a first failure, rather than asking "does
  this account have a Secret Key?"; the field's presence is not a signal.
  Stored-SK indicators in the bundled app are keyed by the locally typed
  username and are local only. The 13.3d forced recovery card appears only
  after the recovery-held 409 (a no-Secret-Key account completes without it).
- **Bundled saved-SK lookup (13.3b, shipped)**: reading a saved record is a local operation
  after the user types a username; the server is not asked whether one
  exists. A failed login never says "no Secret Key saved" or "wrong Secret
  Key"; it is the same generic message.
- **Timing of Secret Key verification**: the server never verifies the Secret
  Key itself; it verifies `authKey` with bcrypt. PBKDF2 and the HKDF mix are
  client-side and constant-time with respect to the slot's value (HMAC/HKDF
  are not data-dependent in a way that leaks the slot through the server; the
  client is the user's own device).
- **Database**: a database dump reveals the opt-in flag
  (`users.secret_key_enabled`) — that is the only SK-specific metadata leak;
  every account uses scheme 3, so the KDF/salt/wrapper do not distinguish an
  SK account from a no-SK account. It does not reveal the Secret Key, any
  derived key, or whether the password is weak. That flag leak is recorded in
  §14.
- **Security events**: the owner can see their own `secret_key_enabled`,
  `secret_key_rotated`, `secret_key_disabled`, `secret_key_recovery_reset`
  events via `/api/me/security-events` (existing authenticated, own-events
  endpoint); this is not visible to other users. Event labels are added to
  `public/js/core/security-events.js` in 13.3c (not built; 13.3b/13.3d add no
  labels).

Non-enumeration and absence tests shipped in 13.2b:

- `tests/secret-key-server.test.mjs` — test `secret-key server: login,
  kdf-params and recovery start expose no Secret Key state and fail generically
  for flag-0 and flag-1 accounts`; test `secret-key server: raw password fields
  are rejected and TOTP is verified before any state check`; test `secret-key
  server: flag off mounts only DELETE /secret-key (POST/PUT 404; 401
  anonymous; post-auth 409 not_enabled without a key)`; test `secret-key
  server: toggling the flag off on an existing database keeps Secret Key
  login/recovery/disable working; POST/PUT stay 404`; test `secret-key
  state machine: many orderings of recovery setup/replace/remove, /complete,
  identity rotation, enable/rotate/disable, and account deletion preserve the
  flag=>recovery invariant and leave refusals byte-unchanged`; test `secret-key
  server: no_identity, identity_v1 and forced password change refuse Secret
  Key changes`.
- `tests/secret-key-absence.test.mjs` — tests `13.2b flag-off Secret Key: new
  accounts store secret_key_enabled 0 and every API response carries no Secret
  Key state`, `13.2b Secret Key schema: rejects any non-zero
  secret_key_enabled, any non-3 scheme, and flag 1 without a recovery row`, and
  `13.2b flag-off Secret Key: event kinds are the four 13.2b kinds and
  production mentions stay within their allowlists`.
- `tests/secret-key-e2e.test.mjs` — test `secret-key e2e: real server + real
  client service cover enable, login, rotate, forced recovery and disable`.
- 13.3b login UI and 13.3d recovery UI non-enumeration tests are
  `tests/secret-key-ui-browser.test.mjs` (the login field is present for every
  account) and `tests/recovery-secret-key-ui-browser.test.mjs` (the forced
  card appears only after the recovery-held 409; a no-Secret-Key account
  recovers without it — test `recovery Secret Key UI: accounts without a
  Secret Key recover unchanged and never see the forced card`).

---

## 10. Client behaviour and storage

**Status: 13.3a ships the bundled storage + IPC layer; 13.3b ships the login
surface and 13.3d the forced-new-Secret-Key recovery screen; the remaining
13.3c Settings/onboarding/enable/rotate/disable/show UI is not built.**
13.2b ships only
`public/js/crypto/secret-key-service.js` (the operations, local validation,
round-trip self-check and re-type confirmation callback), real-slot threading
from `auth.js` through the existing `identity-service.js` option, and
forced-new-Secret-Key support in
`recovery-service.js`. 13.3a added the main-process storage handlers
(`electron-client/secret-keys.js`), the three `identity:*secret-key` IPC
channels, the preload methods and erase cleanup, with **no UI caller** and no
`public/` change at its landing. §10–§12's login field (§10.1) and forced
recovery screen (§11.4) exist as of 13.3b/13.3d; Settings controls, `reauth`
and show-again screens remain 13.3c.

### 10.1 Login form (bundled and web)

- The login form always has an optional "Secret Key (optional)" field (or
  reveals it after a first failed attempt; the field is always present in the
  baseline so its presence says nothing about the account). The placeholder
  is the `WSK1-...` shape.
- **Web: every login requires typing the key (decided 2026-12-17, follow-up
  5).** An account that has a Secret Key can sign in on the web only by
  typing it at **every** login; the web client never stores it (§10.2). The
  same rule applies to any web prompt that needs the Secret Key for a
  current-credential action (change password, recovery-key actions): type it,
  never store it.
- **Web visible warning (follow-up 5).** The web entry UI shows a visible
  warning next to the Secret Key field — body text, not a tooltip, a footnote
  hidden behind a link or an icon: the page is supplied by the server, so the
  server can see the typed Secret Key; it protects against a database dump
  only, not against a malicious server. The exact copy is in §11.3.
- On submit, the client parses the field locally: empty → zero slot; valid →
  16 key bytes; invalid → show the local message, clear the field's error, and
  **do not call the server** (no login limiter budget spent). A Recovery Key
  pasted here gets the wrong-kind message.
- The client then fetches `/api/auth/kdf-params`, derives `authKey` with the
  slot (zero or real), sends `{username, auth_key}`. No Secret Key is ever
  sent. A 401 is shown as the server's generic message; the form does not
  distinguish wrong password from wrong Secret Key, and does not reveal
  whether the account has a Secret Key.
- After successful login, the client must still hold the 16 key bytes (or a
  local copy) in memory through email verification and 2FA so
  `initializeIdentity` can decrypt/create the wrapper with the same slot. The
  bytes live only in module memory (`pendingVerification`-style), are zeroed
  after identity init or on failure/logout, and are never placed in
  localStorage/sessionStorage/IndexedDB (web) or web storage (Electron).
  The password itself is already held in memory this way for 2FA and email
  verification.
- The client remembers for this session whether the successful login used a
  real Secret Key or the zero slot. That memory — not a server flag — is the
  source for the Settings "On/Off" display (§7.2, §11.2); it is not persisted
  on the web.
- For the web, the warning above is followed by the honest label: "This
  browser never stores your Secret Key. You must type it at every sign-in."
  There is no "remember this device" control on the web.
- **Web Settings is status/instructions only (follow-up 5):** enable and
  rotate exist **only** in the bundled client. The web Settings shows the
  On/Off status derived from the session slot (§7.2, §11.2) and instructions
  to use the bundled app; it has no enable/rotate/disable control and never
  calls the upgrade endpoints. Disable/rotate on the web is not offered.
- The "Forgot password? Use your Recovery Key" link is unchanged. An account
  with a Secret Key recovers through the Recovery Key; the recovery flow
  forces a new Secret Key (§8.2), and the new Recovery Key itself is shown
  and re-type-confirmed before `/complete` (§8.5). There is no "forgot Secret
  Key" flow other than recovery: the server cannot reset it.

### 10.2 Bundled storage

- **13.3a status (built dark; later callers).** The storage contract below is
  implemented in `electron-client/secret-keys.js` and wired in
  `electron-client/main.js` / `electron-client/preload.js`. 13.3a landed with
  no UI caller; 13.3b adds the login reader/saver/forget caller and 13.3d the
  forced-recovery store/clear caller. The remaining UI actions ("Forget on
  this device" in Settings, save after enable/rotate, clear on disable)
  remain 13.3c. Pinned storage tests:
  `electron-client/tests/secret-keys.test.mjs` (tests `secret key storage:
  nothing is stored on an unprotected backend and the key is typed every
  launch`, `... a protected backend stores automatically and Forget on this
  device clears only the local record`, and `... pruneUnprotectedRecords
  removes records when the backend is no longer protected` among others) and
  `electron-client/tests/secret-keys-wiring.test.mjs`, plus the concurrency
  tests in `electron-client/tests/secret-keys-concurrency.test.mjs` (below).
- **One record per `(origin, lowercased username)`**, in a new
  `identity-secret-keys.json` under Electron's `userData` (the unlock key uses
  `identity-unlock-keys.json`; do not reuse that file). The store is a JSON
  map keyed `<origin>::<lowercased username>`; the value is the
  `safeStorage.encryptString(secretKeyText)` ciphertext. The v10 prefix check,
  `pruneUnprotectedRecords`, and the trusted-sender/current-origin checks are
  reused from `electron-client/identity-unlock-keys.js` /
  `electron-client/security-policy.js`. Unlike the unlock-key store (keyed
  `<origin>::<userId>` because it is written after login), the username is part
  of the key here: the Secret Key is needed *before* login, when the user id is
  not known. Normalise the key with ASCII trim + lowercase, matching the
  server's username lookup.
- **Automatic, protected backend only (decided 2026-12-17, follow-up 3).**
  There is no opt-in checkbox: on a protected `safeStorage` backend the record
  is written automatically after a successful login with that Secret Key and
  after a successful enable/rotate. Before storing or reading, the main
  process checks
  `isUnprotectedStorageBackend(process.platform, selectedStorageBackend())`
  via the existing `hasUnprotectedStorage()` helper in
  `electron-client/main.js` (the same check the unlock key uses) and refuses
  on `basic_text`/`unknown`. On Linux without a keyring (backend `basic_text`
  etc.) or any platform where storage is not protected, **nothing is stored**
  — not plaintext, not obfuscated, not in web storage, not anywhere — and the
  user types the Secret Key on every launch/login; the UI says so. There is
  no weak fallback, ever. `pruneUnprotectedRecords` (from
  `electron-client/security-policy.js`, as used by
  `electron-client/identity-unlock-keys.js` for the unlock key) runs on
  load/read: on a platform whose backend is unprotected it deletes records
  that still carry the v10 (protected-backend) prefix, so a keyring that
  becomes unavailable does not leave a stale encrypted record that the app
  would then try to use. This is the same rule as the unlock key
  (`isUnprotectedStorageBackend`,
  `pruneUnprotectedRecords`, `hasUnprotectedStorage`), with the same wording
  in Settings: nothing is saved and the key must be typed each time.
- **13.3d forced recovery save rule.** After a forced `/complete` succeeds,
  `finalizeRecoverySecretKey` (`public/js/core/secret-key-login.js`) stores the
  new key once on a protected bundled backend, replacing the old record for
  that origin/username; it runs only after the server commit and never
  before. If the store refuses (unprotected backend) or fails, it clears the
  old saved record (up to two attempts) so the spent old key is not left
  looking usable with the new password; a clear failure is swallowed and
  never blocks the signed-in recovery. The web path makes zero Electron calls
  and stores nothing (the forced card shows the visible web warning and the
  "This browser will not save it..." sentence); `finalizeRecoverySecretKey`
  never throws and never zeroes the slot, so its caller zeroes the key bytes
  in `finally`. Pinned by `tests/recovery-secret-key-ui-browser.test.mjs` —
  tests `recovery Secret Key UI: bundled protected storage saves the new key
  only after success and replaces the old one` and `recovery Secret Key UI:
  bundled unprotected storage refuses the new key and clears the old one`.
- **"Forget on this device".** The "Forget Secret Key on this device" control
  (§11.2, §11.5) is the "Forget on this device" button of follow-up 3. It
  removes the local record only; the account's Secret Key itself is unchanged,
  and on an unprotected backend there is nothing to forget.
- **Per username, per origin.** The value is stored only after a successful
  login with that Secret Key (typed or already stored), and only for the
  username that succeeded; a failed attempt never overwrites or deletes an
  existing record. When the user enables/rotates a Secret Key from Settings,
  the new key is saved (protected backend) on success. On disable, the
  record for that username is removed. On "Forget Secret Key on this device",
  it is removed. "Erase local data" and origin changes clear records for the
  erased origin via a new `clearSecretKeysForOrigin` handler in
  `electron-client/secret-keys.js`, wired alongside the existing
  `clearUnlockKeysForOrigin` in `electron-client/main.js`.
- **It persists across sign-out.** Unlike the identity unlock key (which is
  cleared on logout because it exists only to auto-unlock a session), the
  saved Secret Key exists so the next login does not need it typed; clearing
  it on sign-out would defeat that. Signing out does not remove it; the
  Settings screen states this and offers "Forget Secret Key on this device".
  On a shared machine, the device owner should use that action (and OS-level
  login protection is the only protection for the keyring).
- **13.3a erase and forget wiring.** `server:erase-local-data` in
  `electron-client/main.js` runs `clearSecretKeysForOrigin` for each erased
  origin after the local-data wipe, saves the Secret Key store only when a
  record was removed, and reports `removed_secret_keys` alongside the existing
  counts. `clearSecretKeysForOrigin` matches the exact `<origin>::` prefix, so
  another origin and a prefix-colliding origin are kept. Plain
  `server:forget` keeps stored Secret Key records, and the separate
  `identity-unlock-keys.json` file is untouched. Pinned by
  `electron-client/tests/secret-keys-wiring.test.mjs` tests `wiring bundled
  erase: removes only this origin Secret Key records, reports
  removed_secret_keys, keeps other origins` and `wiring bundled: plain forget
  keeps stored Secret Key records (only erase removes them)`, and by
  `electron-client/tests/secret-keys.test.mjs` — test `secret key storage:
  clearSecretKeysForOrigin removes only the exact origin prefix`.
- **After a failed login with a saved key**, do not auto-delete it on the
  first failure (the server may be unreachable, or the password may be wrong,
  not the key). Show a choice: "Use a different Secret Key" (replace on the
  next success; do not clear yet) and "Sign in without the saved Secret Key"
  (clear the saved record and retry with the zero slot). This covers the case
  where another device rotated/disabled the key: the old saved key no longer
  works, and the user can sign in with the new key or without it, then the
  stored value is replaced/removed on success. Never silently overwrite a
  saved key with an unverified new one.
- **New IPC surface** (naming consistent with the existing
  `identity:*` channels): `identity:store-secret-key`,
  `identity:get-secret-key`, `identity:clear-secret-key`, wired in
  `electron-client/main.js` and exposed in `electron-client/preload.js`. The
  handler logic lives in a testable
  `electron-client/secret-keys.js` (mirroring `identity-unlock-keys.js`, with
  injected `safeStorage`, store load/save, trusted-sender and
  `hasUnprotectedStorage`).
- **Bundled-app-only trust gate (tighter than the unlock-key handlers).**
  `bundledSecretKeySenderIsTrusted` in `electron-client/security-policy.js`
  accepts only the window's top frame (`event.senderFrame ===
  event.sender.mainFrame`) whose `originKey(frame.url)` is exactly the bundled
  app origin. `electron-client/main.js` passes the app origin only while
  `BUNDLED_MODE` is on and `null` in server-loaded mode, so all three handlers
  refuse server pages, the connect screen, foreign hosts/ports, subframes and
  malformed URLs; in server-loaded mode they refuse every sender. In addition
  the renderer's claimed origin must exactly equal `getStoreOrigin()` (the
  origin main is currently connected to) and the record id is derived from
  that current origin, never from the claimed value. The renderer receives the
  key text only on an explicit get, only for the current origin, and only from
  the trusted bundled top frame. Pinned by
  `electron-client/tests/secret-keys.test.mjs` — test `secret key trust:
  bundled-app-only sender check accepts only the top frame at the exact app
  origin`, test `secret key storage: untrusted sender, missing origin and
  origin mismatch are refused without storage access` — and
  `electron-client/tests/secret-keys-wiring.test.mjs` tests `wiring: main.js
  registers exactly the three Secret Key IPC channels`, `wiring bundled:
  server pages, connect screen, foreign hosts, subframes and origin mismatches
  are refused without store access` and `wiring server-loaded mode: all three
  Secret Key handlers refuse every sender with matching origin and write
  nothing`.
- **Main-process validation is shape-only.** `isValidSecretKeyText` in
  `electron-client/secret-keys.js` accepts a non-empty string of at most 64
  characters from `[A-Za-z0-9-]`; it deliberately does not check the CRC,
  Crockford alphabet, grouping or `WSK1` prefix, and the renderer's
  `public/js/crypto/secret-key.js` parser remains authoritative. A rejected
  username or exact key text never reads, overwrites or deletes an existing
  record; an error during encryption/save never writes a replacement. Pinned
  by test `secret key storage: shape-only validation accepts non-checksum text
  and rejects bad shape without overwriting` in
  `electron-client/tests/secret-keys.test.mjs` and the refusal test above.
- **Write ordering and concurrent clear/re-encrypt.** `storeSecretKey` awaits
  `safeStorage.encryptStringAsync` before loading the store, then re-runs the
  trusted-sender/current-origin check and runs load/prune/set/save with no
  await between them. A clear or origin-record erase that completes while
  encryption is pending is therefore not undone by a stale store copy, and a
  server-origin change during the pending encryption writes nothing. A
  `shouldReEncrypt` write in `getSecretKey` happens only when the latest stored
  record still equals the exact ciphertext read before decrypting, so it never
  recreates a cleared record or overwrites a record replaced while
  re-encryption was pending. Pinned by
  `electron-client/tests/secret-keys-concurrency.test.mjs` tests `secret key
  storage: clear during a pending store does not bring the cleared record
  back`, `secret key storage: origin-records erase during a pending store does
  not resurrect erased records`, `secret key storage: clear during a pending
  re-encrypt does not recreate the cleared record`, `secret key storage:
  re-encrypt does not overwrite a record replaced while its write was pending`
  and `secret key storage: origin change during a pending store writes
  nothing`.
- **Storage backend rules are enforced on the trusted side.** Store/get refuse
  when `hasUnprotectedStorage()` reports a Linux `basic_text`/`unknown`
  backend or when `safeStorage.isAsyncEncryptionAvailable()` is false, and
  prune stale v10-prefixed records on load/read (`pruneUnprotectedRecords`
  and `hasV10Prefix` in `electron-client/security-policy.js`). A Linux v10
  ciphertext is refused even on a backend that reports protected. Clear does
  work on an unprotected backend because deleting a local record cannot leak
  key material; it also succeeds when the record is absent. Pinned by
  `electron-client/tests/secret-keys.test.mjs` tests `secret key storage:
  async unavailable, Linux v10 ciphertext and non-Linux v10 rules`, `secret
  key storage: forget works even on an unprotected backend and only removes
  the requested record` and `secret key storage: shouldReEncrypt updates only
  the target record and re-encrypt failure keeps the old one`.
- **No leakage.** Debug log lines are fixed reason tokens emitted only through
  the injected debug logger (wired to `e2eLog` only when `WIRE_E2E=1` in an
  unpackaged bundle); error logs carry only a sanitized error name. Key text,
  username, origin and ciphertext are absent from logs, errors and non-get
  returns. Pinned by `electron-client/tests/secret-keys.test.mjs` tests
  `secret key storage: debugLog emits fixed reason tokens for every refusal
  and null path` and `secret key storage: sentinel Secret Key, username and
  ciphertext never appear in logs, errors or non-get returns`, and by
  `electron-client/tests/secret-keys-wiring.test.mjs` tests `wiring: Secret Key
  refusal reasons go through e2eLog only when WIRE_E2E=1 and unpackaged` and
  `preload: electronAPI exposes the three Secret Key methods on their exact
  channels; connect screen and wireHost expose none`.
- **Web never stores.** No localStorage, sessionStorage, IndexedDB, cookie,
  Cache API, or service-worker storage; the Secret Key lives in JS memory only
  for derivation/identity init and is zeroed after. `public/sw-manifest.js`
  and service-worker caching must not cache any Secret Key material (the key
  never appears in a URL, request body, response, or static asset). The bundle
  includes no key value; static tests assert that no `localStorage`/`indexedDB`
  write path receives Secret Key data.

### 10.3 Login with a saved Secret Key (bundled)

- When the bundled app opens the login form, it does not fetch a saved key
  until the user submits or types the username; after the username is known it
  may read the local record (protected backend only) and show: "Using the
  Secret Key saved for this username on this device." with "Use a different
  Secret Key" and "Forget saved Secret Key". This is local information and is
  not a server signal.
- On submit, a typed key overrides the saved one; an empty field uses the
  saved one if present; with neither, the zero slot. On success, a typed key
  is stored (protected backend) replacing the old record. The key is not
  shown again in the login form after success.
- If the login fails and a saved key was used, show the choice described in
  §10.2; the error text itself remains the generic server message.
- An account that never had a Secret Key never has a saved record; its login
  sends the zero-slot `authKey` and succeeds with no field input.

### 10.4 Unlock key ("Remember me") interaction

- The cached identity unlock key is the base64 `wrapKey`; under scheme 3 it
  depends on the Secret Key. `deriveIdentityUnlockKey(password, salt,
  kdfParams, version, secretKeyBytes)` must receive the same slot so the
  cached value matches the wrapper. `restoreIdentityWithUnlockKey` still uses
  the cached value directly and needs no Secret Key.
- After **enable**, **rotate**, **disable**, or **password change**, the
  wrapper changes; any cached unlock key is stale. The client clears the
  persisted unlock key (`clearPersistedUnlockKey`) before/after the change. For
  enable/rotate/disable, if "Remember me on this device" was on, the client
  re-persists the new `wrapKey` only after a successful commit (the Settings
  flow holds the current password and the new credentials); for password
  change, the existing behaviour is kept — clear the cached unlock key, and
  the next launch asks for the new password (the `changePassword` response
  carries `{success, token}` only). On failure, the old cached unlock key (if
  any) remains valid for the old wrapper.
- On other devices, `token_version + 1` forces sign-out; logout clears that
  device's unlock key as today (`logout()` clears it, and stale unlock keys
  auto-fail and are cleared in `attemptAutoUnlock`). On next login those
  devices must enter the new Secret Key (rotate/recovery) or no key (disable).
  If a stored Secret Key exists on another device, it is now stale: login with
  it fails generically, and the user follows §10.2's "Use a different Secret
  Key"/"Sign in without the saved Secret Key" path.
- Recovery completion is equivalent to a password change for unlock keys:
  `token_version + 1`, old unlock keys cleared; the client clears its own
  persisted unlock key on recovery completion, and the new Secret Key
  derivation feeds the new unlock key only if "Remember me" is re-enabled
  after recovery.
- Clean break: a v1/v2 cached unlock key can never match a v3 wrapper; it
  fails `restoreIdentityWithUnlockKey`, is cleared, and the user is asked for
  the password (and Secret Key if any). The unlock key format/record is not
  versioned for scheme 3; the derived value simply differs. On a dev database
  switch, clear old records or let the auto-fail path clear them.

### 10.5 Client self-check and failure recovery

Covered in §7.3 (round-trip self-check, rollback, ambiguous network outcome).
Additional client rules:

- All Secret Key bytes/key text are zeroed as soon as no longer needed
  (`fill(0)` on the `Uint8Array`; typed text in the DOM is cleared on submit
  and on modal close). Zeroing JS strings is not possible; the implementation
  should avoid retaining the display string longer than needed and must not
  log it.
- Never log, analytics-report, or include the Secret Key, `authKey`, `wrapKey`,
  `master` or `kdfOutput` in errors. Error objects carry codes and generic
  messages only.
- A wrong-kind paste on the Recovery Key screen and on the Secret Key field is
  rejected locally with the specific message and no request.
- If the account has no Recovery Key, the onboarding "Create Secret Key"
  action is replaced by "Set up a Recovery Key first"; Settings shows the
  same. `GET /api/me/recovery-key` is cached; after setting/removing a Recovery
  Key the cache refreshes. Opening Settings repeatedly should not exhaust the
  recovery-key status limiter: treat 429 as "couldn't check now" and still
  attempt the action (the enable endpoint re-checks server-side).

---

## 11. UX copy (owner-decided; 13.3b login and 13.3d forced recovery built)

**Status (ROADMAP 13.3b + 13.3d).** The wording in this section is
owner-decided (2026-12-17 follow-up 5 plus the 13.3b and 13.3d wording
decisions); it is decided copy, not a proposal. **Built:** 13.3b = the login
field, hint, visible web warning, honest label and failure copy in §11.3, and
the saved-key login indicator/actions in §11.5; 13.3d = the forced-new-Secret-
Key recovery card and web recovery in §11.4. **Not yet built:** **13.3c** =
Settings, onboarding, enable/rotate/disable/show, web credential prompts, web
Settings status/instructions and their lost-response copy. Inline tags below
mark what is built and what is not; 13.3c must use the decided strings without
rewording.

The loss warning is deliberately as strong as the existing Recovery Key
warning (`docs/RECOVERY_KEY_DESIGN.md`). Bracketed bits are placeholders.

### 11.1 Onboarding (bundled; after the Recovery Key step, before/after DM setup as the wizard orders it) — [13.3c, not yet built]

- Heading: "Add a Secret Key (recommended)"
- Body: "Your Secret Key is a second secret that only you hold. It is mixed
  into your account key, so someone who copies the server's database still
  cannot guess your password or unlock your messages. It does not protect
  against copies of the database made before you turn it on. It is optional,
  and you can turn it on later in Settings."
- Primary: "Create Secret Key" · Secondary: "Not now"
- If no Recovery Key exists: "Set up a Recovery Key first. You need it to
  recover your account if you lose your Secret Key or password." Button: "Set
  up Recovery Key". The onboarding does not offer Secret Key before the
  Recovery Key step; if the user skipped Recovery Key, show this prerequisite
  state, not an enabled Create button.
- Save-once screen: "Your Secret Key" · **when this device really stores the
  key** (bundled on a protected `safeStorage` backend): "Save this now. It will
  not be shown again unless you ask for it from Settings on this device." ·
  **otherwise** (bundled on an unprotected backend): "This device cannot store
  it. Save it now; it cannot be shown again." The web new-key screen uses its
  own sentence in §11.3/§11.4; the "shown again from Settings" promise must
  never be shown on a device that does not actually store the key. · "Secret
  Keys start with WSK1 and look like
  WSK1-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XX." · re-type confirmation: "Type
  these groups from your Secret Key to confirm you saved it: [three randomly
  chosen groups]" (the same re-type pattern as the Recovery Key save-once
  flow) · button "Turn on Secret Key" (disabled until the re-typed groups
  match).
- Ordering: the key is shown and re-type-confirmed **before** the enable
  request is sent; if the app closes before the server commit, nothing changed
  on the server (the new key was never active). See §7.3 and §8.5.
- Loss warning (same weight as the Recovery Key warning): "If you lose your
  Secret Key and your password and you have no Recovery Key, your encrypted
  messages cannot be recovered — not by you and not by the server operator."
- Success: "Secret Key is on. Other devices will be signed out and will need
  the new Secret Key."
- Enable failed: "Nothing was changed. You can keep signing in without a
  Secret Key."
- Enable ambiguous: "We could not confirm whether the change was saved. Try
  signing in with your new Secret Key. If that fails, your old credentials
  still work. Keep the new key until you have confirmed which one works."

### 11.2 Settings → Security → Secret Key — [13.3c, not yet built]

- Status: "Secret Key: On (this session)" / "Secret Key: Off (this session)" /
  "Secret Key: Not checked on this device" + "Check status". The status is the
  session's knowledge (§7.2), never a server-served flag; a saved local record
  alone must not show "On".
- Buttons: "Turn on Secret Key" (off) · "Change Secret Key" / "Turn off Secret
  Key" / "Show Secret Key" (on, where stored) · "Check status" (unknown)
- Prerequisite (off, no Recovery Key): "Set up a Recovery Key before turning
  on a Secret Key." + "Set up Recovery Key"
- Recovery status row: "Recovery Key: Set up on [date]" / "Recovery Key: Not
  set up"
- Loss warning when on and no Recovery Key: "You have a Secret Key but no
  Recovery Key. If you lose your Secret Key and your password, your encrypted
  messages cannot be recovered by anyone."
- Storage note (bundled, protected backend, saved): "This device saved this
  username's Secret Key using the operating system's secure storage. Signing
  out does not remove it." + button "Forget Secret Key on this device"
- Storage note (bundled, unprotected backend): "This device cannot store a
  Secret Key securely, so nothing is saved here and you will enter it each
  time you sign in." (no save attempt; no weak fallback; no Forget button)
- Storage note (web): "This browser never stores your Secret Key. You will
  enter it each time you sign in and when an action needs it."
- Enable/rotate/disable confirmation (password + TOTP if enrolled): "Enter
  your current password and verification code." (For enable: "Enter your
  password and verification code to turn on a Secret Key."; for rotate/disable
  the equivalent.)
- Rotate confirmation: "Your previously saved Secret Key will stop working."
- Rotate success: "Secret Key changed. Other devices will need the new Secret
  Key."
- Rotate save-once screen: the same "Your Secret Key" card and re-type
  confirmation as §11.1, shown before the rotate request is sent; button
  "Change Secret Key" (disabled until the re-typed groups match).
- Rotate failed: "Nothing was changed. Keep using your password and your old
  Secret Key."
- Rotate ambiguous: "We could not confirm the change. Keep both keys. Try the
  new one first; if it fails, use the old one."
- Disable confirmation: "Your account will no longer have this extra protection
  against a copied database."
- Disable success: "Secret Key is off. Other devices will need your password
  only."
- Disable failed: "Nothing was changed. Keep using your Secret Key."
- Disable ambiguous: "We could not confirm the change. Try your password alone;
  if it fails, use your Secret Key too."
- Show: "Enter your password and verification code to show your Secret Key."
  After success: the key in the save-once card; "Close" hides it. No stored
  record: "Your Secret Key is not stored on this device. It can only be shown
  on the device where the bundled app saved it; enter it when asked, or use
  your Recovery Key."
- Format wrong-kind on the login field: §3 table. Wrong-kind on the Recovery
  Key screen: §3.

### 11.3 Web login and credential prompts

- **Login field (13.3b):** "Secret Key (optional)"; placeholder
  `WSK1-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XX`. Always present for every
  account, with or without a Secret Key.
- **Hint (13.3b):** "Only enter a Secret Key if you turned one on for this
  account."
- **Visible warning (13.3b; 2026-12-17 follow-up 5):** shown as body text next
  to the field on the web login screen and on any web prompt that asks for the
  Secret Key: "This page is supplied by the server, so the server can see the
  Secret Key you type here. It protects your account data in a database dump;
  it does not protect you from a malicious server." The warning is always
  visible when the field is shown — not a tooltip, an icon, a collapsed
  footnote or a link.
- **Honest label (13.3b):** "This browser never stores your Secret Key. You
  must type it at every sign-in."
- **Generic failure (13.3b):** "Username, password or Secret Key is wrong."
- **Local format error (13.3b):** §3.
- **Web new-key screen (13.3d — built; forced recovery card):** the visible
  warning above is always shown next to the new Secret Key; in addition:
  "This browser will not save it. You need it at your next sign-in. Consider
  changing it later in the desktop app."
- **Web credential prompts (13.3c — not yet built):** when a web action
  needs the current password (change password, recovery key set/replace/remove,
  identity rotation), the form re-asks for the current password and, if the
  account has one, the Secret Key (optional field with the same hint); a wrong
  combination shows "Current password or Secret Key is incorrect." Bundled
  uses its stored key when available and asks only when it does not have one.
- **Web Settings (13.3c — not yet built):** shows "Secret Key: On (this
  session)" when the current login used a real Secret Key, "Off (this
  session)" when it used the zero slot, and "Not checked on this device"
  otherwise (e.g. a page reload with a still-valid session, when the in-memory
  slot knowledge was lost). It does not ask the server for a flag, does not
  store anything, and does not offer enable/rotate/disable/show. It shows the
  honest label and instructions to change it in the bundled app: "To turn a
  Secret Key on or change it, use the Wire desktop app. This web app can only
  sign in with your Secret Key; it never stores it." **Enable and rotate exist
  only in the bundled client** (decided 2026-12-17, follow-up 5); the web
  Settings only shows status text and those instructions. **Recovery is the
  explicit exception: recovery (including the forced new Secret Key screen,
  §11.4) is allowed on the web (13.3d — built).**

### 11.4 Recovery (11.4 baseline shipped; Secret Key forced-new-key additions shipped in 13.3d)

The 11.4 baseline (new Recovery Key screen, atomic replacement and
post-recovery sign-in) is shipped. The Secret Key additions below are built in
13.3d on web and bundled.

- **New Recovery Key screen (before `/complete`; shipped in 11.4):**
  - Heading: "Save your new Recovery Key".
  - Body: the new key is shown only once; the old key stops working when the
    finish button is pressed; nothing changes while the card is open.
  - Save-once card with the same re-type confirmation as §11.1 (three randomly
    chosen groups, ids `recovery-new-key-checks` / `recovery-new-key-text`).
  - Button: "Save key and finish recovery" (a wrong retype is refused). Only
    then is `/complete` sent; leaving the card sends nothing.
  - This screen appears for **every** recovery (§8.5); the new record is
    installed in the same transaction as the new password and identity re-wrap.
- **Forced new Secret Key screen (when `/complete` returns `secret_key_required`; 13.3d built):**
  - Heading: "This account had a Secret Key. Create a new one."
  - Body: "Your old password and Secret Key stop working when you finish recovery. Nothing has changed yet." The 409 leaves the ticket and the
    pending new Recovery Key intact; nothing has been committed.
  - Save-once line: "Save it now; it cannot be shown again." This forced card
    makes no "shown again from Settings" promise: 13.3c Settings/show is not
    built on this branch. On a protected bundled backend the new key is still
    saved after the committed retry (§10.2); on the web it is never saved.
  - Format hint: "Secret Keys start with WSK1 and look like WSK1-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XX."
  - Loss warning (same weight as the Recovery Key warning): "If you lose your Secret Key and your password and you have no Recovery Key, your encrypted messages cannot be recovered — not by you and not by the server operator."
  - Re-type confirmation: "Type these groups from your Secret Key to confirm you saved it:" followed by 3 distinct groups chosen at random from the 8
    (`pickSecretKeyCheckGroups`), labelled "Retype Group N from the key above"
    in inputs `recovery-secret-key-check-<n>`. Matching ignores case, spaces
    and dashes; the button stays disabled until all three groups match. A
    mismatch shows "Those groups do not match the Secret Key above. Check them and try again." and sends no request.
  - Button: "Create new Secret Key" (disabled until the re-typed groups
    match). Only then is the retry `/complete` sent, with the same pending
    `new_recovery_key` record and `new_secret_key: true`; the same generated
    new Secret Key is reused for retries and for "Start recovery again" (§8.2).
    No `/complete` is sent while the card is merely displayed or typed in.
  - **Web recovery (13.3d — built):** recovery, including this forced new
    Secret Key screen, is allowed on the web; it is the explicit exception to
    "enable and rotate are bundled-only" (§11.3). On the web the §11.3 warning
    is always visible next to the new key, and the card adds: "This browser will not save it. You need it at your next sign-in. Consider changing it later in the desktop app." The web card makes zero Electron/storage calls
    and never stores the key. Pinned by
    `tests/recovery-secret-key-ui-browser.test.mjs` — test `recovery Secret
    Key UI: web forces a new key, re-types 3 groups, and retries with the same
    Recovery Key`.
  - **Leaving, restarting, and feedback:** neither "Start recovery again" nor
    "Back to sign in" sends a retry; Back to sign in clears the pending new
    Recovery Key/new Secret Key from memory (zeroing the slot), and old
    credentials still work. Start recovery again keeps the pending pair in
    memory so the same new Recovery Key and same new Secret Key are reused; an
    aborted forced retry reaches the ambiguous sign-in card and keeps the
    pending pair for such a restart. Pinned by tests `recovery Secret Key UI:
    web leaving the forced card sends no retry and old credentials still work`
    and `recovery Secret Key UI: web aborted forced retry keeps pending keys
    and reuses them on restart`.
  - **Ambiguous forced failure:** a lost response, 5xx or invalid response
    after the forced retry shows "We could not confirm the change. Your new password, Recovery Key and Secret Key may already be active. Keep all of them and try the new ones first." and sends the user to sign in; it never
    says "Nothing has changed". The pending new Recovery Key/new Secret Key
    stay in memory for a same-session recovery restart. If the commit
    happened, the new password and new Secret Key sign in and the old
    credentials do not. Pinned by test `recovery Secret Key UI: web lost
    response after forced commit shows the exact ambiguous copy`.
  - **Local failure after commit:** if the server committed but this device
    could not unlock the identity under the new password/Secret Key, the card
    shows "Your password, Recovery Key and Secret Key were changed, but this device could not unlock your messages. Sign in again with your new password and Secret Key.", clears the pending state and sends the user to
    sign in; the old credentials no longer work. Pinned by test `recovery
    Secret Key UI: forced local identity failure uses the three-secret
    message after commit`.
  - **Ticket expiry before the forced retry:** if the forced retry returns
    `invalid_ticket`, no forced request was committed (the retry is only
    possible after the 409); the card keeps the candidate key visible
    read-only, disables retype inputs and the confirm button, enables "Start
    recovery again" and "Back to sign in", shows the server's "This recovery
    has expired or was already used. Start again." message, and never uses the
    ambiguous copy; old credentials still work. Pinned by test `recovery
    Secret Key UI: forced retry after ticket expiry is definitive, not
    ambiguous`.
  - **Bundled storage after success:** on a protected backend,
    `finalizeRecoverySecretKey` stores the new key once after the successful
    forced commit, replacing the old saved record; on a refused or failed
    store it clears the old saved record so the spent old key is not left
    behind. No store/clear occurs before confirmation. Pinned by tests
    `recovery Secret Key UI: bundled protected storage saves the new key only
    after success and replaces the old one` and `recovery Secret Key UI:
    bundled unprotected storage refuses the new key and clears the old one`.
  - **No Secret Key on the account:** the baseline recovery runs unchanged —
    one `/complete`, no forced card, no `new_secret_key` — and the forced
    screen only appears after the account's own 409. Pinned by test `recovery
    Secret Key UI: accounts without a Secret Key recover unchanged and never
    see the forced card`.
- After a successful `/complete`: the app signs the user in. There is **no**
  post-recovery "Set up a new Recovery Key" dialog and no "I understand I will
  have no way back" acknowledgement; the old Recovery Key was replaced in the
  same transaction that spent it (shipped in 11.4). There is also no
  post-commit forced Secret Key step: the 13.3d forced card sits before the
  forced retry `/complete`.
- If the ticket expires or the outcome is ambiguous before a successful commit
  (shipped 11.4 behaviour): the UI tells the user the new password and Recovery
  Key may already be active and sends them to sign in; the old key/password
  apply only if nothing committed. For the 13.3d forced retry, `invalid_ticket`
  before any retry is sent is definitive (above), while a network/5xx after
  the forced retry is sent is ambiguous and keeps the pending new Secret Key
  and new Recovery Key in memory for a same-session restart.
- Wrong-kind: see §3.
- Existing recovery copy changes (shipped 11.4): the "Recover your account" and
  "Choose a new password" copy and the new "Save your new Recovery Key" card
  say the new key is saved **before** the change is applied, instead of
  "afterwards". The post-recovery forced dialog and its acknowledgement copy
  are removed. The rest of the Recovery Key copy and the loss warnings are
  unchanged.

### 11.5 Login with a saved Secret Key (bundled) — [13.3b]

- Indicator: "Using the Secret Key saved for this username on this device"
- Actions: "Use a different Secret Key" · "Forget saved Secret Key"
- After a failure with a saved key: "Use a different Secret Key" and "Sign in
  without the saved Secret Key". The latter clears this username's saved
  record and retries blank; before clearing, the text says "This removes the
  saved Secret Key for this username from this device." There is no automatic
  deletion on a failed attempt.
- If another device disabled the key, the same path lets the user sign in
  without it.

---

## 12. Loss and honest labels

The loss statement is stated in the UI (the 13.3d forced recovery card;
onboarding and Settings are 13.3c, not built) and must be covered by the 13.3
browser tests as each surface lands (the forced-card occurrence is asserted in
`tests/recovery-secret-key-ui-browser.test.mjs`):

> If you lose your Secret Key and your password and you have no Recovery Key,
> your encrypted messages cannot be recovered — not by you and not by the
> server operator.

Settings always shows whether a Recovery Key exists next to the Secret Key
state, so the user can see the combination that loses data. A Secret Key does
not replace the Recovery Key; it raises protection while the Recovery Key
remains the recovery path. Existing guarantees for DM/group encryption,
recovery, and the server's inability to read message content from stored data
alone are unchanged; for groups, membership is decided by the server and group
confidentiality against an active server is not guaranteed
(`docs/SECURITY_CLAIMS.md`). The Secret Key adds no server-side decryption
path and stores no escrow.

### No window without a recovery path (2026-12-17; Recovery Key half shipped 11.4)

The Recovery Key half of follow-ups 4a/4b is **shipped for all accounts in
ROADMAP 11.4**; 13.2b shipped the server/service parts of 4c (forced new
Secret Key, enable prerequisite, DELETE guard, rotation preserving the flag,
event kinds, service-level re-type confirmation callback); 13.3a added the
bundled Secret Key storage/IPC layer dark; 13.3b added the login surface and
13.3d the forced-recovery screen. The 13.3c enable/rotate/disable/Settings
screens remain. Tests are in §13 and §15.

- **Enable and rotate:** the new Secret Key is generated client-side, shown
  and re-type-confirmed before the request is sent. If the app closes before
  the server commit, nothing changed on the server; the new key was never
  active. There is no state in which the server holds a password or wrapper
  that depends on a Secret Key the user never saw or saved (§7.3, §8.5).
- **Recovery (shipped 11.4, all accounts):** the `/complete` request carries
  `new_recovery_key` and the server CAS-replaces the old record in the same
  transaction that spends it and sets the new password. The client shows and
  re-type-confirms the new Recovery Key before sending `/complete`; the
  delete-now/create-later window described in §8.5 is closed. **Shipped
  (13.3d):** for a Secret Key account the forced new Secret Key is shown and
  re-type-confirmed before the retry commit.
- **Identity rotation (shipped 11.4, all accounts):** the request carries
  `new_recovery_key` bound to the new identity public key; a rotation with an
  existing record is rejected without it, and the old record is replaced in the
  same transaction as the identity update. If the rotation rolls back, the old
  identity and old Recovery Key record remain valid (§8.4, §8.5). **Remaining
  (13.3c):** gating the requirement on `secret_key_enabled = 1` and the product
  rotation UI.
- **No delete-and-warn residual remains:** the no-SK rotation path now also
  replaces the record atomically (11.4).

---

## 13. ROADMAP 13.1 / 13.2 / 13.3 PR split

Each PR keeps `npm run test:docs`, `node scripts/build-sw-manifest.mjs
--check`, and the full test suite green (the docs claims/facts tests are
updated in the same commit as the code they describe). The split is ordered so
that each merged commit runs the app.

### 13.1 — Secret Key format + scheme-3 derivation primitives (no account switch) — BUILT

Delivered in this PR: `public/js/crypto/secret-key.js`; the additive
`deriveCredentialsV3` / `deriveCredentialsNodeV3` functions and `SCHEME3_*`
constants; the WSK1 rejection in `recovery-key.js` and the
`ERR_RECOVERY_KEY_WRONG_KIND` mapping in `recovery-service.js`; frozen
vectors in `tests/fixtures/secret-key-vectors.json` with
`tests/secret-key-format.test.mjs`, `tests/secret-key-vectors.test.mjs` and
`tests/secret-key-unused-guard.test.mjs`; updated `docs/facts.json`,
`docs/CRYPTO_CONSTANTS.md` and this status note. No account, store, flow or
schema uses scheme 3 yet.

Scope:

- New `public/js/crypto/secret-key.js`: constants, generation, formatting,
  parsing, CRC-16, Crockford base32, typed error codes, wrong-kind detection
  (one-way import of `parseRecoveryKey`); `recovery-key.js` gains the `WSK1`
  prefix → `ERR_RECOVERY_KEY_WRONG_KIND` check; `recovery-service.js` maps
  that code to its message.
- Scheme-3 derivation added additively: `deriveCredentialsV3` (browser) and
  `deriveCredentialsNodeV3` (Node) implementing §5.1 with the new labels and
  `KDF_MIX_INFO`; existing `deriveCredentials`/`deriveCredentialsNode`
  (scheme 2) remain untouched and are what the running app uses.
- Frozen known-answer vectors + independent oracle: client WebCrypto
  derivation vs Node `crypto` oracle (and the draft vectors of §5.3) in
  `tests/secret-key-vectors.test.mjs`; format/parser tests in
  `tests/secret-key-format.test.mjs`, including the wrong-kind cases and the
  recovery-key parser's `WSK1` rejection.
- `docs/CRYPTO_CONSTANTS.md` updated for the new constants/labels when they
  exist in code; `docs/facts.json` entries for the new constants (they become
  real code constants in this PR); `docs/SECRET_KEY_DESIGN.md` status note:
  format + derivation primitives built, account switch and UI not yet.
- Run `npm run test:docs`. Because `public/js/crypto/` is touched, check
  `docs/SECURITY_CLAIMS.md` and `.claude/skills/group-e2ee-sender-keys/` in the
  same commit (CLAUDE.md (b)); this PR adds primitives and should not change a
  stated guarantee, so no new claim is made until 13.2/13.3 pin it with named
  tests.
- Rebuild `public/sw-manifest.js` with `node scripts/build-sw-manifest.mjs`
  (new file under `public/js`) and pass `--check`.

Must not break:

- Existing scheme-2 `deriveCredentials` / `deriveCredentialsNode` outputs,
  labels and wrappers; the running login/registration/recovery flows.
- Recovery Key format, parser, vectors, `WRC1` container, labels, and the
  existing `tests/recovery-key*.test.mjs` / recovery login tests.
- DM/group key schedules and envelopes (`Wire-E2EE-DM-v2-*` and group labels),
  `docs/DM_ENVELOPE_V3.md` kept-names rule.
- `docs/claims` and `docs/facts` checks.

### 13.2a — Scheme 3 live + clean break (BUILT; client uses zero slot only)

Delivered in this PR as two commits on the branch, each green on its targeted
tests: (1) everything on scheme 3 (active switch; old code may remain but is
unused), then (2) removal of the dead scheme-1/2 code and migrations (no
behaviour change versus commit 1). The active switch:

- Derivation: final scheme-3 constants and functions in
  `utils/credentials.js` and `public/js/crypto/credentials.js` (§5.4), with the
  frozen 13.1 vectors passing unchanged for both zero and non-zero slots
  (`tests/secret-key-vectors.test.mjs`). No fixture edits.
- Server: `services/auth.service.js` (`authenticateUser`, `registerUser`),
  `controllers/auth.controller.js` (`getKdfParams`, `login`, `register`,
  `verifyTwoFactor`), `controllers/me.controller.js` (`getOwnKdfParams`,
  `changePassword`, `saveIdentityKey`, `rotateIdentityKey`, non-scheme-3
  refusal), `controllers/settings.controller.js`,
  `controllers/admin.controller.js`, `controllers/recovery.controller.js`,
  `services/recoveryLogin.service.js`, `services/recoveryKey.service.js`,
  `services/user.service.js` (`changeCredentialsV3`), `controllers/me.controller.js`
  (`readRecoveryKeyAccount`, `verifyRecoveryKeyActionAuth`), and
  `utils/setupWizard.js`, `database/seed.js`, `scripts/admin-cli.mjs`,
  `scripts/smoke.mjs`: every account path uses `auth_scheme = 3`, v3 identity
  wrappers, `validateIdentityV3`, scheme-3 kdf-params and zero-slot
  derivations. Login accepts `auth_key` only; raw password registration is 400
  `raw_password_rejected`; raw-password login goes through the dummy-bcrypt
  generic 401.
- Schema and startup guard: `database/tables/users.tabels.js` and
  `database/migrations.js` (`VALID_COLUMNS`) define `auth_scheme INTEGER NOT
  NULL DEFAULT 3 CHECK (auth_scheme = 3)` and `secret_key_enabled INTEGER NOT
  NULL DEFAULT 0 CHECK (secret_key_enabled IN (0, 1))`. `database/schemeGuard.js`
  (`assertScheme3Database`, called by `config/database.js` `initDatabase`
  before any pragma, backup or migration) refuses a pre-scheme-3 database with
  the exact message `this database predates scheme 3; copy it, then reset it`
  and leaves it untouched; there is no auto-repair. A fresh database (no
  `users` table) and the current schema boot normally.
  `tests/database/scheme3-startup-guard.test.mjs` pins the refusals (legacy
  copy, missing columns, missing CHECKs, non-3 row) and both boot cases.
- Absent Secret Key feature in 13.2a: no Secret Key UI, endpoint, event kind
  or `new_secret_key_created` field; `secret_key_enabled` was 0 for every new
  account (register, admin create, seed), never read/set/returned by
  application code, and absent from the inspected API responses. 13.2b adds
  the server/service layer and 13.2c the kill-switch split (`tests/secret-key-absence.test.mjs`
  pins new accounts at 0 and the production surface; `tests/secret-key-unused-guard.test.mjs`
  pins that only `recovery-service.js` and tests import `secret-key.js` and
  that `secret-key-service.js` has no production importer).
- Stale local unlock state: a scheme-2 unlock key stored in the web
  IndexedDB/remember-me store or in Electron `safeStorage` fails the v3
  unwrap; the failure is ignored/purged and the user signs in again
  (`tests/stale-unlock-key-web.test.mjs`,
  `electron-client/tests/unlock-key-stale-state.test.mjs`).
- Clean break: the cleanup commit deleted `services/credentialMigration.service.js`,
  `services/credentialAdmin.service.js` and its `/admin/credentials/*` routes,
  `POST /api/auth/migrate-credentials`, the scheme-2 pin helpers,
  `migrateLegacyAccount`, every `migrate_first` branch, dead v1/v2 identity
  helpers, `database/backup.js` upgrade/F12 backups, the scheme-2 triggers,
  the `auth_migration_tickets` table and the legacy-login columns, plus
  obsolete scheme-1/2 tests. Recovery Key, TOTP, DM/group crypto, 2FA email,
  sessions, the startup guard,
  `auth_scheme` and `secret_key_enabled` stay.
- Docs updated in the same commits: `docs/CRYPTO_CONSTANTS.md`,
  `docs/facts.json`, `docs/SECURITY_CLAIMS.md`, `docs/FAKE_SALT_SECRET_DESIGN.md`,
  `docs/RECOVERY_KEY_DESIGN.md`, `docs/SECRET_KEY_DESIGN.md`,
  `docs/PROD_CHECKS.md`, `docs/RELEASE_RUNBOOK.md`,
  `docs/ELECTRON_BUNDLED_CLIENT_DESIGN.md` and the sender-keys skill.
- Tests migrated to the shared scheme-3 helper
  `tests/helpers/scheme3.mjs`; obsolete files deleted with reasons listed in
  the PR report. The recovery Key/TOTP/DM/group guarantees in
  `docs/SECURITY_CLAIMS.md` remain pinned by their surviving tests.

Must not break (verified at both commits): zero-slot registration, login,
email/TOTP 2FA, forced password change, password change, recovery (including
the 11.4 atomic Recovery Key record replacement), Recovery Key
set/replace/remove, identity creation/restore/unlock/rotation, token
revocation, admin create/seed, rate limits, must-change-password restrictions,
non-enumeration and fake-salt behaviour, one generic credential error, no
raw-password acceptance, recovery container/format (`WRC1`), DM/group
envelopes and the existing recovery-key/settings limiter budgets.

### 13.2b — Secret Key server enforcement + client service layer (BUILT; dark by default, NO UI)

Built in this PR, behind `SECRET_KEY_UPGRADE_ENABLED` (default `false`):

- **Server:** `services/secretKey.service.js` (`changeSecretKey`), controller
  handlers and `POST`/`PUT`/`DELETE /api/me/secret-key` in
  `routes/me.routes.js` behind `secretKeySettingsRateLimiter`; schema
  triggers in `database/credentialSchema.js`; the four event kinds
  (`secret_key_enabled`, `secret_key_rotated`, `secret_key_disabled`,
  `secret_key_recovery_reset`) in `SECURITY_EVENT_KINDS` with the existing
  per-kind cap 20; recovery `/complete` enforcement (`new_secret_key`, 409
  `secret_key_required`, 400 `secret_key_not_enabled`, ticket untouched on
  refusals) in `services/recoveryLogin.service.js`; Recovery Key DELETE guard
  (409 `recovery_key_required` while on) in `services/recoveryKey.service.js`;
  identity rotation preserving the flag and replacing a record under the 11.4
  rule. Raw password fields are refused, TOTP is verified before state checks,
  and the success response is the session shape with `auth_scheme: 3` and no
  flag.
- **Client service layer:** `public/js/crypto/secret-key-service.js`
  (`enableSecretKey`, `rotateSecretKey`, `disableSecretKey`, local format
  validation, round-trip self-check, re-type confirmation callback,
  best-effort purge of cached unlock keys after a committed change, no
  storage/logging, no global auth mutation); real-slot threading from
  `public/js/core/auth.js` (`login`, `initializeIdentity` now pass
  `secretKeyBytes` into the existing `public/js/crypto/identity-service.js`
  slot option); forced-new-Secret-Key support in
  `public/js/crypto/recovery-service.js` (`secretKeyBytes`,
  `reuseRecoveryKey`, `confirmSecretKey`, `new_secret_key: true` only on a
  confirmed forced retry). `secret-key-service.js` is imported only by tests;
  `secret-key.js` is additionally imported by `recovery-service.js` for the
  forced flow (pinned by `tests/secret-key-unused-guard.test.mjs`).
- **Not in 13.2b (13.3):** any UI, login/Settings wiring, saved-SK storage,
  `/api/me/reauth`, `GET /api/me/secret-key`, "Show Secret Key again",
  security-event labels, flag flip, or production import of
  `secret-key-service.js`. (13.3a later shipped the bundled storage/IPC layer
  dark; 13.3b added the login surface and 13.3d the forced-recovery UI; see
  §13.3.)

Tests (all green): `tests/secret-key-server.test.mjs`,
`tests/secret-key-service.test.mjs` (3), `tests/secret-key-client.test.mjs`
(23), `tests/secret-key-e2e.test.mjs` (1), `tests/secret-key-absence.test.mjs`
(3) and `tests/secret-key-unused-guard.test.mjs` (3); 13.2c adds
`tests/secret-key-flag-parsing.test.mjs` and
`tests/secret-key-writer-guard.test.mjs`; see `docs/SECURITY_CLAIMS.md` for the
named guarantees.

### 13.2c — Kill-switch semantics, strict flag parsing, state machine and writer inventory (BUILT)

Built in this PR:

- **Flag semantics (`SECRET_KEY_UPGRADE_ENABLED` = kill switch for new
  exposure only).** `routes/me.routes.js` keeps only `POST` (enable) and `PUT`
  (rotate) inside `if (constants.SECRET_KEY_UPGRADE_ENABLED)`; `DELETE`
  (disable) is always mounted with the same `authenticate`,
  `secretKeySettingsRateLimiter` and `disableSecretKey` handler.
  `controllers/me.controller.js` `handleSecretKeyChange` also returns 404 for
  non-disable modes when the flag is off, as defence in depth. Login,
  kdf-params, recovery `/start` and `/complete` (two-sided `new_secret_key`),
  identity rotation, Recovery Key DELETE guard, events and session handling
  are unchanged in both flag states, and an existing `secret_key_enabled = 1`
  account keeps working with the flag off. Pinned by
  `tests/secret-key-server.test.mjs` — tests `secret-key server: flag off
  mounts only DELETE /secret-key (POST/PUT 404; 401 anonymous; post-auth 409
  not_enabled without a key)` and `secret-key server: toggling the flag off on
  an existing database keeps Secret Key login/recovery/disable working;
  POST/PUT stay 404`, and by `tests/secret-key-absence.test.mjs` — test
  `13.2b flag-off Secret Key: new accounts store secret_key_enabled 0 and
  every API response carries no Secret Key state`.
- **Strict parsing (`utils/envFlags.js`).** Dependency-free helper used by
  `server.js` after `dotenv`/`prepareFirstRunSecrets()` and before
  `require('./config/constants')`, and re-read by `config/constants.js`:
  unset/empty/whitespace-only or exact `false` after trim → `false`; exact
  `true` after trim → `true`; any other value is FATAL naming the variable and
  accepted values, never echoing the value. Near-miss variable names (uppercase
  name with non-alphanumerics removed starts `SECRETKEYUPGRADE` but is not
  `SECRET_KEY_UPGRADE_ENABLED`) are FATAL naming the offending name and the
  correct name; unrelated variables are ignored. Pinned by
  `tests/secret-key-flag-parsing.test.mjs` (all five tests; real child
  processes for accepted values, bad values, near-misses and startup).
- **Ordering state machine.** `tests/secret-key-server.test.mjs` — test
  `secret-key state machine: many orderings of recovery setup/replace/remove,
  /complete, identity rotation, enable/rotate/disable, and account deletion
  preserve the flag=>recovery invariant and leave refusals byte-unchanged`
  runs six account orderings covering setup/replace/remove, recovery
  `/start`+`/complete` in both flag states (including refused flag-0
  `new_secret_key` and refused flag-1 missing key), identity rotation,
  enable/rotate/disable, idempotent Recovery Key removal and admin account
  deletion (including refused non-admin/wrong-key attempts). After every step
  it reads raw SQL and asserts the global invariant `secret_key_enabled = 1`
  implies a `recovery_keys` row (and tracked row equality); every refused step
  asserts account/identity/recovery rows byte-identical via `SELECT *`, the
  event/attempt snapshot unchanged, and tracked state unchanged. There is no
  concurrent delete-vs-enable race test; §7.3 and §14.1 record the
  single-synchronous-connection + same-transaction reasoning.
- **Writer inventory.** `tests/secret-key-writer-guard.test.mjs` scans
  production JavaScript for writes to `recovery_keys` or
  `users.secret_key_enabled`, requires an explicit allowlist entry
  (file + function + operation + expected count + reason), and fails on any
  new writer or on a count change inside an allowed function. The allowlist is
  `controllers/me.controller.js` (`rotateIdentityKey`: UPDATE and INSERT
  `recovery_keys`), `services/recoveryKey.service.js` (`upsertRecoveryKey`:
  INSERT, `deleteRecoveryKeyRow`: DELETE), `services/recoveryLogin.service.js`
  (`completeRecovery`: UPDATE), and `services/secretKey.service.js`
  (`changeSecretKey`: UPDATE `users.secret_key_enabled`). Pinned by tests
  `secret-key writer guard: allowlist entries are explicit (file + function +
  operation + count + reason)`, `secret-key writer guard: production writer
  inventory matches the allowlist exactly`, and `secret-key writer guard:
  positive control — a planted writer fails the allowlist and a count change
  inside an allowed function fails too`.
- **Docs/claims:** `.env.example`, this document (§7.2/§7.3/§8.2/§13/§14),
  `docs/SECURITY_CLAIMS.md` and the group-e2ee skill updated in this PR; no
  flag flip and no UI at 13.2c landing (13.3a/13.3b/13.3d later shipped the
  storage layer, login surface and forced recovery; 13.3c remains).

### 13.3 — Secret Key product surface (client, storage, recovery forced key, web typed entry) — 13.3a BUILT (storage/IPC); 13.3b BUILT (login surface); 13.3d BUILT (forced recovery); 13.3c NOT BUILT

**13.3 status: the 13.3a bundled storage/IPC substrate, the 13.3b login
surface and the 13.3d forced-new-Secret-Key recovery UI are BUILT; the 13.3c
Settings/onboarding/enable/rotate/disable/show UI and its tests remain
unbuilt.** `electron-client/secret-keys.js`,
`bundledSecretKeySenderIsTrusted` in `electron-client/security-policy.js`, the
three `identity:*secret-key` channels and erase cleanup in
`electron-client/main.js`, the preload methods, and the build-file entry are
covered by `electron-client/tests/secret-keys.test.mjs`,
`electron-client/tests/secret-keys-wiring.test.mjs`, the existing
`electron-client/tests/build-files-whitelist.test.mjs` /
`build-files-bundled-assets.test.mjs` guards, and the static `public/` guard
`tests/secret-key-storage-guard.test.mjs`. 13.3a landed dark (no UI, login/
Settings wiring, `public/` edit or `public/sw-manifest.js` rebuild); 13.3b and
13.3d add the renderer callers.

**13.3 split (13.3b wording decisions; 13.3d status updated):**

- **13.3a (built):** bundled storage/IPC layer dark (above).
- **13.3b (built):** login surface only — always-present optional Secret Key
  field on the bundled and web login forms, local parsing (empty/valid/
  malformed/Recovery Key), the same slot threaded through login → email
  verification / 2FA → identity init, in-memory zeroing, the bundled saved-key
  login indicator/actions, the §11.3 web warning/label/hint and §11.5 copy.
- **Unreported fix in `renderVerification` (13.3b):** on `main` it referenced
  the undeclared `twoFactor` (a parameter only of `renderTwoFactor`), so
  submitting an email-verification code threw before `verifyEmail`; 13.3b
  validates the six-digit email code directly. Covered by
  `tests/secret-key-ui-browser.test.mjs` — test `secret key UI: a web login
  with a Secret Key carries the slot through email verification to identity
  init`.
- **13.3c (not built):** Settings Secret Key section, onboarding,
  enable/rotate/disable/show, web credential prompts, storage-dependent "shown
  again from Settings" copy on those screens, and the lost-response tests for
  enable, rotate and disable copy.
- **13.3d (built):** recovery forced-new-Secret-Key screen (`auth.js`),
  web recovery as the explicit exception to bundled-only enable/rotate, the
  409 retry, the new `secret-key-login.js` helpers (generate/format/pick/verify
  groups, `finalizeRecoverySecretKey`) and the browser suite
  `tests/recovery-secret-key-ui-browser.test.mjs` from that 409 through
  signing in with the new Secret Key on the web and bundled storage save/clear
  cases. The 13.2b absence guard is extended by one narrow entry so
  `public/js/core/auth.js` may match `secret_key_required` for the forced card;
  `secret_key_not_enabled` stays server-only and `new_secret_key` stays out of
  `auth.js` (`tests/secret-key-absence.test.mjs`).

Scope (the server and client service layer are already in 13.2b; 13.3a/13.3b/
13.3d have landed; this is the product work, with 13.3c still unbuilt):

- Client UI (13.3c, not built): password change and recovery-key
  set/replace/remove credential prompts carrying the slot (calling the 13.2b
  service helpers), identity rotation while a Secret Key is on (generates the
  new Recovery Key wrapping the new identity private key, shows it and
  requires the re-type confirmation before sending the rotation; follow-up
  4a), unlock-key cache clearing/re-persist, loss warnings, Settings Secret Key
  section + Recovery Key status + forget/show, onboarding offer after the
  Recovery Key step, visible web warning on those screens, local format
  errors, security-event labels for the new kinds. **Built:** the 13.3b login
  UI (optional field, saved-key UX, slot through 2FA/email verification to
  identity init) and the 13.3d forced recovery card (409 retry, save-once and
  re-type of 3 groups before the retry commit, wiring `confirmSecretKey`).
- Bundled UI wiring: built for login (13.3b: read/save/forget) and forced
  recovery (13.3d: save after success, clear old on refusal); **still 13.3c:**
  Settings/lifecycle actions — "Forget on this device" in Settings, save after
  enable/rotate, clear on disable. **Automatic storage on a protected backend,
  no opt-in checkbox**; on an unprotected backend nothing is stored and the key
  is typed every launch/login; the storage/IPC layer
  (`electron-client/secret-keys.js`, protected-backend-only checks, v10
  pruning, per-origin/per-username records, never on web) exists from 13.3a
  (§10.2).
- Recovery (built 13.3d): forced-new-Secret-Key UI and 409 handling (the new
  Recovery Key was already shown and re-type-confirmed before `/complete` in
  11.4), order (new Recovery Key → new Secret Key if forced), same pending
  Recovery Key/Secret Key on retry and restart, old key invalid, other devices
  need new key, `new_secret_key: true` retry, ticket-expiry copy, ambiguous and
  local-failure copy; no post-recovery forced Recovery Key dialog and no
  acknowledgement. Pinned by `tests/recovery-secret-key-ui-browser.test.mjs`.
- Web: typed SK for login (built 13.3b) and forced recovery (built 13.3d),
  always field present, **visible warning that the server can see the typed
  key**, every-login label, generic errors, never stored (no localStorage/
  sessionStorage/IndexedDB/cookies); **still 13.3c:** web credential prompts
  for password change/recovery-key actions, and web Settings status text +
  instructions to use the bundled app only (no enable/rotate/show).
- Tests: 13.3a shipped `electron-client/tests/secret-keys.test.mjs` and
  `electron-client/tests/secret-keys-wiring.test.mjs` plus
  `tests/secret-key-storage-guard.test.mjs`; 13.3b shipped
  `tests/secret-key-ui-browser.test.mjs` (11 tests); 13.3d shipped
  `tests/recovery-secret-key-ui-browser.test.mjs` (9 tests, listed below);
  the baseline recovery suites (`tests/recovery-login-ui-browser.test.mjs`,
  `tests/recovery-login-client.test.mjs`,
  `tests/recovery-login-server.test.mjs`) and forced client tests in
  `tests/secret-key-client.test.mjs` stay green. Keep every named test in
  `docs/SECURITY_CLAIMS.md` passing and add new claims in the same commit
  (plus the skill); update `docs/RECOVERY_KEY_DESIGN.md` "what is still NOT
  built", `docs/ELECTRON_BUNDLED_CLIENT_DESIGN.md` /
  `docs/ELECTRON_SECURITY_AUDIT.md` storage inventory, `docs/
  MANUAL_TEST_CHECKLIST.md` if it lists security settings,
  `docs/SECRET_KEY_DESIGN.md` (status, deviations and review status),
  `docs/facts.json`; rebuild `public/sw-manifest.js`.
  - Shipped 13.3a storage titles:
    - `secret key storage: nothing is stored on an unprotected backend and the key is typed every launch`
    - `secret key storage: a protected backend stores automatically and Forget on this device clears only the local record`
    - `secret key storage: pruneUnprotectedRecords removes records when the backend is no longer protected`
  - Shipped 13.3b login-surface tests include `secret key UI: the web login
    shows the visible server-can-see warning and requires the Secret Key every
    login`, the TOTP/email-verification slot-carrying tests, the bundled
    saved-key/override tests, the "stores only after the whole login" tests,
    and the server-loaded Electron zero-call test (full list in the file).
  - Shipped 13.3d forced-recovery tests:
    - `recovery Secret Key UI: web forces a new key, re-types 3 groups, and retries with the same Recovery Key`
    - `recovery Secret Key UI: web leaving the forced card sends no retry and old credentials still work`
    - `recovery Secret Key UI: web lost response after forced commit shows the exact ambiguous copy`
    - `recovery Secret Key UI: web aborted forced retry keeps pending keys and reuses them on restart`
    - `recovery Secret Key UI: forced local identity failure uses the three-secret message after commit`
    - `recovery Secret Key UI: bundled protected storage saves the new key only after success and replaces the old one`
    - `recovery Secret Key UI: bundled unprotected storage refuses the new key and clears the old one`
    - `recovery Secret Key UI: forced retry after ticket expiry is definitive, not ambiguous`
    - `recovery Secret Key UI: accounts without a Secret Key recover unchanged and never see the forced card`
  - Required later tests, **NOT written yet**:
    - **13.3c:** Settings/onboarding/enable/rotate/disable/show browser tests,
      web credential prompts, lost-response browser tests for enable, rotate
      and disable asserting exact §11.2 ambiguous wording and never claiming
      success or "nothing changed", and real-keyring bundled E2E (§14.1).

Must not break:

- The recovery flow for all accounts: the old single-use ticket, unchanged
  identity, loss warnings and the "old Recovery Key is spent" facts must stay
  true; the post-recovery forced Recovery Key dialog and its acknowledgement
  are removed and must not reappear.
- `safeStorage` rules: `basic_text`/unprotected refusal, v10 prefix checks,
  prune behaviour, trusted-sender/origin checks; the unlock-key record and
  behaviour.
- Web no-storage and the web honest label; non-enumeration (generic error,
  no flag, same `/start`, login field always present).
- Recovery container `WRC1` and its labels; DM/group envelopes; existing
  scheme-3 zero-slot login/registration/password-change/recovery tests from
  13.2.
- No Secret Key material in logs, URLs, analytics, or static assets.

### Review gate (owner decision 10; not a code PR unless review requires changes)

Before the **first real user** — not before dev use — do the internal
checklist (§15): known-answer vectors + independent oracle already landed in
13.1; a fresh audit of the construction, format, atomic upgrade, recovery
contract, non-enumeration and client storage; and a light external review of
the construction. Record the outcome in this doc and `docs/SECURITY_CLAIMS.md`.
Until then, the Secret Key is dev-only; no external review is claimed.

---

## 14. What is not grounded in current code (proposed / unverified)

Everything in this section is a design choice or a limitation, not an existing
behaviour. The decisions of 2026-12-17 that settle earlier open points are in
§14.1. The 08b/08c docs must not be read as claiming these are built:

- **Scheme 3 (13.2a), the Secret Key server state machine and client service
  layer (13.2b), the kill-switch/parsing/guard work (13.2c), the bundled
  storage/IPC layer (13.3a), the login surface (13.3b) and forced recovery
  (13.3d) are built; 13.3c Settings/onboarding/enable/rotate/disable/show,
  web credential prompts and the flag flip are not (13.3c).**
  Constants, labels, KDF names and the clean-break shape
  are live code (§5.4, §6, §13.2a). 13.2b ships the endpoint paths, error
  codes, event kinds (`new_secret_key` is the shipped recovery field;
  `new_secret_key_created` was never built), `secret_key_recovery_reset`,
  schema triggers and the client service functions while the feature stays
  dark by default; the wire names below are therefore canon for 13.3c, not
  proposals. Existing anchors include the scheme-3 derivation, the Recovery
  Key format/container, `safeStorage` handling for the unlock key, the generic
  non-enumeration patterns of `/api/auth/kdf-params`/`/api/auth/login`/
  recovery, the recovery transaction and identity rotation cited by symbol,
  and the account/identity/recovery-key endpoints cited in this doc.
- **Frozen vector values** (§5.3) and the example Secret Key (§3): the vectors
  were frozen in 13.1 (`tests/fixtures/secret-key-vectors.json`) and pass
  unchanged in 13.2a; the example Secret Key is still illustrative, not a
  fixture.
- **Server cannot verify the Secret Key, the slot, or the new Recovery Key
  record.** The upgrade's `secret_key_enabled` flag is client-attested; a
  modified client can enable or rotate without using a key (the server sees
  only the new salt, wrapper and `authKey`), and recovery's forced-new-key
  contract is a 409 + `new_secret_key: true` client attestation. `new_recovery_key` is
  client-supplied: the server checks shape, public-key binding, reuse and CAS
  replacement, not that the record actually wraps the identity private key or
  that its key is fresh. There is no cryptographic proof of Secret Key or
  Recovery Key use on the server, and this doc does not claim one; the
  client-side round-trip self-check is the check there is.
- **The 409 `secret_key_required` reveals SK presence to a valid Recovery
  Key + 2FA + ticket holder.** This is unavoidable for forced new keys; it is
  not an unauthenticated oracle, but it is a residual. The **400**
  `secret_key_not_enabled` (flag 0 with `new_secret_key` present at all) is
  visible only to a valid ticket holder, and the rotation
  `recovery_key_record_required` error is the pre-existing 11.4 record rule
  visible only to an authenticated client after the current-credential check
  (§9). The zero-slot attempt never sends the field, so it cannot trigger the
  400.
- **A database dump reveals the opt-in flag** (`users.secret_key_enabled`),
  the only SK-specific metadata; scheme 3 is universal, so the KDF fields do
  not distinguish SK from no-SK accounts. It does not reveal the key. The dump
  attacker can still guess passwords for no-SK accounts (PBKDF2 600000), and
  for SK accounts only if they somehow obtain the Secret Key; the Secret Key is
  not a password-quality substitute.
- **"Show Secret Key again" works only where a local record exists** (bundled
  app, protected backend, same origin/device, after `/reauth`). The server
  cannot show it; the web cannot show it; another device cannot show it. This
  matches decision 8 ("allowed only behind password (+2FA)") but is narrower
  than "show it anywhere".
- **Settings status without a server flag**: the On/Off display is inferred
  from the slot used for the session's successful login or from a
  re-authentication check; a device that has neither cannot know and shows
  "Not checked". This follows decision 6 literally (no flag served), but the
  UI cannot always show a definitive state without asking the user for
  credentials. An owner who wants a server-served status for the authenticated
  owner only would relax decision 6's wording; the baseline does not.
- **Identity rotation never deletes a Recovery Key record.** Since 11.4 the
  atomic replacement rule applies to every record-bearing rotation (with or
  without a Secret Key): a record-bearing rotation requires
  `new_recovery_key` and CAS-replaces it in the same transaction; a record-less
  rotation has nothing to delete and may install one. A flag-1 account always
  has a record in 13.2b (schema trigger + DELETE guard), so 4a is satisfied by
  the 11.4 rule without a separate gate.
- **External review policy/budget** is not specified by the code or repo; the
  gate is a process commitment (before the first real user), not a CI check.
- **DELETE-with-body is shipped as designed.** `DELETE /api/me/secret-key`
  carries the re-wrap body through the existing `express.json()` parser; there
  is no method-override or alias route. Field names are canon and pinned by
  tests (`expected_identity_public_key`, `new_secret_key`,
  `new_recovery_key`, `recovery_key_record_required`, `recovery_key_reuse`).
- **Old-scheme tests and docs were cleaned in 13.2a**; no scheme-1/2 test is
  claimed to keep passing through 13.2. 13.2b updates the 13.2a absence
  claims and adds named tests; `docs/SECURITY_CLAIMS.md` and the skill change
  in the same commit.

### 14.1 Accepted debt and decided limits (2026-12-17)

Decided by the owner's five follow-ups, recorded verbatim in
`docs/FORWARD_SECRECY_AND_SECRET_KEY_DECISION.md` ("Follow-up decisions
(2026-12-17)"). These are design decisions for the Secret Key part; 13.2a
built scheme 3 with the zero slot, 13.2b builds the server enforcement and
client service layer behind the flag, 13.2c makes the flag a kill switch for
new exposure only and adds the strict parser/guards; 13.3a adds bundled
storage/IPC, 13.3b the login UI and 13.3d the forced-recovery UI. The remaining
UI/storage items below are 13.3c.

- **Email-2FA baseline for enable/rotate (accepted debt).** TOTP only; an
  email-2FA-only account relies on its password and authenticated session,
  following the existing `verifyRecoveryKeyActionAuth` convention (TOTP when
  enrolled; email-2FA-only accounts are not asked for a code, as
  `disableEmail2FA` also checks the password only). Consequence: an attacker
  with the password AND a live session can turn a Secret Key on and lock the
  owner out of new devices — the same power as changing the password, so not a
  new capability. Accepted; enforcing email 2FA for these actions would be
  separate hardening.
- **Recovery Key prerequisite: enable and rotate, not disable.** Disabling
  lowers protection and must not trap an account that is on without a
  Recovery Key.
- **Bundled storage is automatic only on a protected `safeStorage` backend**,
  with "Forget on this device"; on Linux without a keyring nothing is stored
  and the key is typed on every launch/login; no weak fallback (same rule as
  the unlock key: `isUnprotectedStorageBackend`, `pruneUnprotectedRecords`).
  The web never stores it. There is no opt-in checkbox.
- **13.3a bundled storage is verified in-process only; real-keyring E2E is NOT
  VERIFIED (accepted testing limit).** 13.3a adds the storage layer and IPC
  dark and tests them with injected/fake `safeStorage` plus main/preload
  wiring against the existing Electron mock (`electron-client/tests/
  secret-keys.test.mjs`, `secret-keys-wiring.test.mjs`); the real-OS-keyring
  round trip through a bundled-mode E2E session was **not** run, and no E2E
  harness change was made. A real `safeStorage` E2E check remains open. Those
  tests also pin the protected-backend refusal, v10 pruning and trust gate.
- **13.3b login surface real-keyring E2E is NOT VERIFIED (same accepted
  limit).** The bundled login tests in `tests/secret-key-ui-browser.test.mjs`
  use a fake `electronAPI`; the real-keyring harness
  (`electron-client/e2e/run-e2e-test.js`, sessions E/F) runs real Electron
  bundled mode under a throwaway gnome-keyring but only registers/logs out
  ordinary accounts. It has no Secret Key-enabled account and 13.3c's enable
  UI does not exist yet, so exercising real `safeStorage` would require
  enabling `SECRET_KEY_UPGRADE_ENABLED`, creating a Recovery-Key-backed
  account, enabling the Secret Key through `secret-key-service.js`/API, and
  extending the CI keyring session list; no such scenario was added in 13.3b.
  Exact human verification steps (throwaway HOME, userData and keyring only):
  1. On a machine with a real protected backend (Linux
     `gnome-keyring`/libsecret, macOS Keychain, Windows DPAPI), build the
     bundled app from this branch and launch it with a fresh throwaway
     `--user-data-dir` and HOME against a local server started with
     `SECRET_KEY_UPGRADE_ENABLED=true`.
  2. Register an account, set up a Recovery Key, and enable a Secret Key using
     the 13.3c Settings flow once available; on a 13.3b-only build, call
     `enableSecretKey({ password, token, userId, code, confirmSecretKey })`
     from `public/js/crypto/secret-key-service.js` in the bundled renderer
     (pass the session token/user id, the current TOTP code if enrolled, and a
     `confirmSecretKey({ keyText })` callback that shows the generated key and
     returns it re-typed). Note the Secret Key and sign out.
  3. On the login form, type the username and confirm the §11.5 saved-key
     indicator appears with its actions. Sign in with the saved key and
     confirm the account unlocks; quit and relaunch, then repeat to prove the
     record survives restart. Inspect `identity-secret-keys.json` under the
     throwaway userData: only `<origin>::<username>` base64 ciphertext keys
     may appear, never the typed key.
  4. Type a different Secret Key to override the saved one and sign in; confirm
     the record is replaced only after the full login succeeds. Then force a
     failed login with the saved key: confirm the record is neither deleted nor
     overwritten, both §11.5 fallback actions appear, the clearing note is
     shown before clearing, and "Forget saved Secret Key" / "Sign in without
     the saved Secret Key" remove the record and retry the zero-slot login.
  5. Launch with `--password-store=basic` (Linux) and repeat login: confirm no
     record is written, the key is required every launch/login, and the
     bundled app does not claim the key is saved. Finally verify the web login
  shows the §11.3 warning/label and writes nothing to browser storage.
- **13.3d forced-recovery real-keyring E2E is NOT VERIFIED (same accepted
  limit).** The forced-recovery browser suite
  (`tests/recovery-secret-key-ui-browser.test.mjs`) runs the web flow against
  the real server and a real Chromium browser; its bundled protected-save and
  unprotected-refusal cases use a fake `electronAPI`, not a real
  `safeStorage` keyring. The real-keyring E2E gap is the same open item as
  13.3a/13.3b above; no new keyring scenario was added for 13.3d. The web
  forced card is covered end to end (no Secret Key stored, no Electron calls).
- **13.3d makes no "shown again from Settings" promise.** The forced card says
  "Save it now; it cannot be shown again." because the 13.3c Settings/show flow
  is not built on this branch; this matches the §11.4 copy and does not claim
  the 13.3c re-show capability.
- **The saved record persists across sign-out**, unlike the unlock key; the
  "Forget on this device" button is the removal path.
- **Web scope:** the Secret Key is typed at every login with a visible warning
  that the server can see it; enable and rotate exist only in the bundled
  client; web Settings shows status and instructions only.
- **No window without a recovery path:** the Recovery Key half is **shipped
  in 11.4 for all accounts** (one path): identity rotation and recovery
  `/complete` atomically replace the Recovery Key record (4a/4b record part),
  the new Recovery Key is shown and re-type-confirmed before the commit, and
  the post-recovery forced dialog and acknowledgement are gone. **13.2b
  shipped:** enable requires a record, DELETE is refused while the flag is on
  (so a flag-1 account always has one), rotation preserves the flag and
  replaces the existing record atomically, recovery forces a new Secret Key
  and records `secret_key_recovery_reset`, and all four Secret Key event kinds
  are allowlisted/capped. **Built (13.3d):** the recovery forced-new-Secret-Key
  screen that shows, re-type-confirms and saves the new Secret Key before the
  forced retry commit; **still 13.3c:** the enable/rotate screens that do the
  same before their commits (4c), Settings saved-key management and onboarding.
- **No delete-and-warn residual remains:** the 11.4 atomic replacement applies
  to a record-bearing rotation whether or not the account has a Secret Key.
- **Kill switch for new exposure only (13.2c, accepted scope).** With
  `SECRET_KEY_UPGRADE_ENABLED=false`, only `POST` (enable) and `PUT` (rotate)
  are unmounted/404; `DELETE` (disable) and every existing-account path
  (Secret Key login, recovery `/start`+`/complete`, identity rotation,
  Recovery Key guard, events, sessions) stay mounted and behave identically.
  Existing `secret_key_enabled = 1` accounts are therefore not locked out by
  turning the flag off, and toggling the flag never rewrites account rows; the
  switch only stops **new** exposure until 13.3c's enable/rotate UI exists.
  Pinned by the flag-off,
  flag-toggle and state-machine tests in `tests/secret-key-server.test.mjs`
  (§7.2, §13.2c).
- **No concurrent delete-vs-enable race test (13.2c, accepted testing
  limit).** The invariant and refused-step byte-equality are tested over
  sequential orderings, including account deletion before/after enable; the
  concurrent case rests on better-sqlite3's single synchronous connection and
  check/write-in-one-transaction design (§7.3), not on a race stress test.
  Multi-process writers to one database file are not tested.
- **Strict parsing covers only the Secret Key kill switch (13.2c).** Other
  boolean environment flags keep their existing loose parsers and were
  deliberately not changed here; those typos remain silent-default debt and
  are listed in the PR report. Only `SECRET_KEY_UPGRADE_ENABLED` rejects
  non-boolean values and near-miss names at startup (§7.2, §13.2c).
- **Writer inventory is a static allowlist guard, not a SQL sandbox.**
  `tests/secret-key-writer-guard.test.mjs` scans production JavaScript for
  literal writers of `recovery_keys` and `users.secret_key_enabled` and fails
  on new writers or changed counts; the schema triggers remain the database
  backstop for anything a regex cannot see. Its positive control plants a
  rogue writer and a count change in a temporary copy, so a broken scanner
  fails the guard test.

---

## 15. Review checklist (owner decision 10)

Before the first real user (not required for dev use), and in parallel with
13.1–13.3 as the code lands:

1. **Construction and vectors**
   - Recompute §5.3 from scratch in a second implementation (the test oracle
     is `node:crypto` vs WebCrypto; the external reviewer receives the
     construction, labels and vectors, not the code only).
   - Verify `authKey` and `wrapKey` both change when the slot changes; verify
     zero-slot and SK-slot outputs are stable; verify scheme-2 outputs cannot
     be reproduced with scheme-3 labels; grep the tree for duplicate labels
     (`Wire-KDF-Mix-v1`, `Wire-Auth-v3`, `Wire-Identity-Wrap-v3`,
     `PBKDF2-SHA-256+HKDF-SHA-256+SK-v1`) — each must have one definition.
   - Verify the labels and `KDF_NAME` are in `docs/CRYPTO_CONSTANTS.md` and
     `docs/facts.json`, and that every constant repeated in docs is pinned.
2. **Format and parser**
   - Known-answer format/parse round trips, CRC and zero-pad checks, all-zero
     rejection, ASCII-only normalisation (no Unicode look-alike repair), typed
     errors, wrong-kind rejection in both directions, no QR anywhere.
   - Confirm the Recovery Key is unchanged: vectors, `WRC1`, 55 chars,
     labels, container fields; `tests/recovery-key*.test.mjs` still pass.
3. **Server and transaction**
  - Atomic upgrade: forced failure in the identity update rolls back the user
     row; CAS on old hash, old flag and old public key; fresh salt required;
     token_version bump; sockets disconnected; events in the same
     transaction; no flag served; non-enumeration tests; recovery 409 before
     ticket consumption and ticket still usable after; any `new_secret_key`
     property on a no-SK account (400 `secret_key_not_enabled`); rate limits;
     TOTP guard; raw-password rejection;
     must-change-password restrictions; clean-break deletions leave no live
     scheme-1/2 route.
   - Atomic Recovery Key replacement: **shipped in 11.4** — `/complete`
     without `new_recovery_key` (when a record exists) is refused without
     consuming the ticket; a reused auth key or mismatched public key is
     refused; a stale/mid-flow record change cannot both consume the ticket
     and leave a record-less account; a failed commit leaves the old password
     and old Recovery Key valid; a successful commit has no point where the
     account has no record, and only the existing `recovered` event is written;
     rotation with a record rejects a missing/invalid record after the
     current-credential check, replaces the old record atomically (adjusted
     public-key trigger), and rolls back both identity and record on failure;
     no-SK rotation uses the same atomic replacement. **13.2b shipped:** the
     four Secret Key event kinds and their allowlist/cap (20 per kind);
     rotation preserves the flag and needs no separate gate because a flag-1
     account always has a record; DELETE is refused while on. Pinned by
     `tests/secret-key-server.test.mjs`, `tests/secret-key-service.test.mjs`
     and `tests/secret-key-e2e.test.mjs`.
   - Verify no response, log, event or error includes the Secret Key or any
     derived value.
4. **Client and storage**
   - **13.2b shipped (service layer):** `tests/secret-key-client.test.mjs`
     (23) and `tests/secret-key-e2e.test.mjs` pin local validation,
     round-trip self-check, re-type confirmation callback, forced retry,
     unlock-key purge and no storage/logging. 13.3b/13.3d pin the login and
     forced-recovery browser behaviour (`tests/secret-key-ui-browser.test.mjs`,
     `tests/recovery-secret-key-ui-browser.test.mjs`); the bullets below
     remain the acceptance list for the 13.3c UI/storage work.
   - **13.3d forced recovery (shipped):** the forced card appears only after
     the account's 409, shows the new key once with the loss warning and web
     warning, requires re-typing 3 distinct groups before enabling the retry,
     reuses the same new Recovery Key/salt and new Secret Key on retry and
     restart, sends no retry when left, treats forced `invalid_ticket` as
     definitive, shows the exact ambiguous copy on a lost forced response (new
     credentials work, old do not), shows the three-secret message on local
     failure after commit, stores the new key after success on bundled
     protected storage and clears the old record when that store is refused,
     and makes zero Electron/storage calls on web. Pinned by
     `tests/recovery-secret-key-ui-browser.test.mjs`; real-keyring E2E remains
     open (§14.1).
   - Both paths (zero slot and key) in login, 2FA/email verification, identity
     init/restore, password change, recovery-key actions, identity rotation
     and recovery.
   - Loss/rollback/ambiguous-outcome handling; round-trip self-check before
     commit; no auto-delete of a saved key on first failure; clear on
     forget/disable/erase; unlock-key invalidation/re-persist.
   - Closed mid-flow for enable, rotate and recovery-with-SK: the new Secret
     Key is shown and re-type-confirmed before the commit; closing the app
     before the commit leaves the server unchanged; after the commit the
     shown/confirmed key is the one that works; an ambiguous outcome never
     discards the pending key before the outcome is known.
   - Recovery client: the new Recovery Key is shown and re-type-confirmed
     before `/complete`; after success there is no forced Recovery Key dialog
     and no "no way back" acknowledgement; ticket expiry changes nothing and
     the old Recovery Key stays valid; the stale/expired copy is correct.
   - Web: static and runtime checks that nothing persists the Secret Key;
     visible server-can-see warning as body text (not hidden); every-login
     label; generic error; optional field always present; enable/rotate exist
     only in the bundled app and web Settings has status/instructions only.
   - Bundled: `basic_text`/unprotected refusal (same rule as unlock key),
     v10 prefix, trusted-sender/origin checks, per-origin/per-username
     records, erase-data clearing; automatic storage with no opt-in on a
     protected backend; nothing stored (and typed every launch/login) on an
     unprotected backend; `pruneUnprotectedRecords` on load/read; "Forget on
     this device" clears the local record only.
   - Loss warning shown wherever the key is created and in Settings; Recovery
     Key status shown next to it.
5. **Docs and claims**
   - `docs/SECURITY_CLAIMS.md` and the skill updated in the same commit as the
     code (CLAUDE.md (b)); every new guarantee has a named test; no line
     numbers; `SECRET_KEY_DESIGN.md` status and deviations updated;
     `RECOVERY_KEY_DESIGN.md`, `FAKE_SALT_SECRET_DESIGN.md`,
     `CRYPTO_CONSTANTS.md`, `ELECTRON_BUNDLED_CLIENT_DESIGN.md` /
     `ELECTRON_SECURITY_AUDIT.md` and `docs/facts.json` reflect what exists;
     `docs-claims`/`docs-facts` pass; `sw-manifest --check` passes.
6. **External review**
   - Light external review of the construction (HKDF usage and labels, 16-byte
     slot, zero-slot sentinel, both-outputs dependency, recovery/rotation
     semantics, non-enumeration residual, client storage boundary).
   - Record reviewer, date, findings and disposition in this doc and
     `docs/SECURITY_CLAIMS.md`; fix findings before the first real user.

---

## 16. Grounding index (what existing code this design builds on)

Cited by file and symbol (or existing test title); no line numbers, per
CLAUDE.md (c).

- **Scheme-3 derivation and constants (13.2a):** `public/js/crypto/credentials.js`
  (`KDF_ITERATIONS`, `KDF_SALT_BYTES`, `KDF_NAME`, `IDENTITY_VERSION`,
  `KDF_MIX_INFO`, `AUTH_INFO`, `WRAP_INFO`, `SECRET_KEY_SLOT_BYTES`,
  `deriveCredentials`); `utils/credentials.js`
  (`deriveCredentialsNode`, `IDENTITY_KDF_NAME`, `isValidAuthKey`,
  `isValidKdfSalt`, `isValidIterations`, `fakeKdfSalt`, `validateIdentityV3`,
  `newKdfSalt`).
- **Account login/registration/kdf:** `controllers/auth.controller.js`
  (`getKdfParams`, `login`, `register`); `services/auth.service.js`
  (`authenticateUser`, `registerUser`); `routes/auth.routes.js`; fake-salt
  rule in `docs/FAKE_SALT_SECRET_DESIGN.md`.
- **Identity:** `public/js/crypto/identity.js` (`encryptIdentityPkcs8`,
  `decryptIdentityPkcs8`, `encryptIdentityPrivateKey`,
  `decryptIdentityPrivateKey`, `createEncryptedIdentity`,
  `assertKnownIdentityFormat`, `restoreIdentityFromServer`,
  `deriveIdentityUnlockKey`, `decryptIdentityPrivateKeyWithDerivedKey`);
  `public/js/crypto/identity-service.js` (`createIdentity`,
  `restoreIdentity`, `restoreIdentityWithUnlockKey`, `prepareCredentialChange`,
  `initializeIdentity`);
  `public/js/crypto/account-kdf.js` (`MIN_PASSWORD_LENGTH`,
  `fetchPublicKdfParams`, `fetchOwnKdfParams`, `deriveOwnAuthKey`,
  `check`);
  `controllers/me.controller.js` (`getIdentityKey`, `saveIdentityKey`,
  `rotateIdentityKey`, `changePassword`, `getOwnKdfParams`).
- **Account changes and events:** `services/user.service.js`
  (`createUser`, `changeCredentialsV3`); `services/securityEvents.service.js`
  (`SECURITY_EVENT_KINDS` allowlist: `recovery_key_set`,
  `recovery_key_replaced`, `recovery_key_removed`, `recovered`,
  `recovery_2fa_failed`, `password_changed`, `identity_rotated`, plus the four
  13.2b kinds (`secret_key_enabled`, `secret_key_rotated`,
  `secret_key_disabled`, `secret_key_recovery_reset`);
  `SECURITY_EVENT_CAP_PER_KIND` = 20; `SECURITY_EVENT_READ_LIMIT` = 50);
  `database/credentialSchema.js` `user_security_events` kind CHECK (shape-only:
  length 1–40 and `[a-z0-9_]`); `controllers/me.controller.js`
  (`readRecoveryKeyAccount`, `verifyRecoveryKeyActionAuth`);
  `routes/me.routes.js`; `middleware/rateLimiter.js`
  (`recoveryKeySettingsRateLimiter`, `recoveryCompleteRateLimiter`).
  Existing event tests: `tests/security-events-server.test.mjs` (`security
  events: identity rotation is recorded in its transaction`; `security events:
  the service allowlist rejects unknown and malformed kinds`; `security
  events: the per-kind cap keeps the newest 20 and cannot evict another kind`).
- **Secret Key server + client service (13.2b):**
  `services/secretKey.service.js` (`SECRET_KEY_MODES`, `changeSecretKey`);
  `controllers/me.controller.js` (`readSensitiveActionAccount`,
  `verifySensitiveActionAuth`, the three Secret Key handlers, Recovery Key
  DELETE guard); `routes/me.routes.js` (`POST`/`PUT`/`DELETE
  /api/me/secret-key`; from 13.2c only `POST`/`PUT` are kill-switch-gated and
  `DELETE` is always mounted);
  `config/constants.js` (`SECRET_KEY_UPGRADE_ENABLED`);
  `middleware/rateLimiter.js` (`secretKeySettingsRateLimiter`);
  `database/credentialSchema.js` (the insert and update triggers for
  `secret_key_enabled`); `services/recoveryKey.service.js`
  (`deleteRecoveryKey` flag guard); `services/recoveryLogin.service.js`
  (`validateCompletePayload`, `completeRecovery` `new_secret_key`);
  `public/js/crypto/secret-key-service.js` (`enableSecretKey`,
  `rotateSecretKey`, `disableSecretKey`,
  `clearLocalUnlockKeyAfterSecretKeyChange`); `public/js/core/auth.js`
  (`login`, `initializeIdentity` pass `secretKeyBytes` into the existing
  `public/js/crypto/identity-service.js` slot option);
  `public/js/crypto/recovery-service.js`
  (`beginRecoveryEnrolment`, `removeRecoveryKey`, `prepareRecoveryLogin`,
  `submitRecoveryLogin` forced retry). Named tests:
  `tests/secret-key-server.test.mjs`, `tests/secret-key-service.test.mjs`,
  `tests/secret-key-client.test.mjs`, `tests/secret-key-e2e.test.mjs`,
  `tests/secret-key-absence.test.mjs`, `tests/secret-key-unused-guard.test.mjs`;
  the claims are in `docs/SECURITY_CLAIMS.md` ("Secret Key server enforcement
  and client service (13.2b, flag off by default)").
- **Secret Key kill switch, parser and guards (13.2c):**
  `utils/envFlags.js` (`SECRET_KEY_UPGRADE_FLAG`,
  `parseStrictBooleanEnv`, `nearMissSecretKeyUpgradeEnvNames`,
  `readSecretKeyUpgradeEnabled`); `server.js` (pre-constants validation call);
  `config/constants.js` (`readSecretKeyUpgradeEnabled` before the secret
  checks); `routes/me.routes.js` (only `POST`/`PUT` gated; `DELETE` always
  mounted); `controllers/me.controller.js` (`handleSecretKeyChange`
  non-disable 404 guard); `docs/SECRET_KEY_DESIGN.md` §7.2/§7.3/§8.2/§13.2c;
  `.env.example`; `docs/SECURITY_CLAIMS.md` (kill-switch and parser claims).
  Named tests: `tests/secret-key-server.test.mjs` (flag-off, flag-toggle and
  state-machine tests), `tests/secret-key-absence.test.mjs`,
  `tests/secret-key-flag-parsing.test.mjs`,
  `tests/secret-key-writer-guard.test.mjs`.
- **Recovery Key (unchanged):** `public/js/crypto/recovery-key.js`
  (`RECOVERY_KEY_BYTES`, `RECOVERY_KEY_TEXT_LENGTH`, `RECOVERY_FORMAT_VERSION`,
  `RECOVERY_WRAP_INFO_LABEL`, `RECOVERY_AUTH_INFO_LABEL`,
  `RECOVERY_AAD_PURPOSE`, `RECOVERY_CONTAINER_MAGIC`, `RECOVERY_ENTRY_*`,
  `recoveryKeyCrc16`, `parseRecoveryKey`, `formatRecoveryKeyText`,
  `buildRecoveryContainer`, `parseRecoveryContainer`, `deriveRecoveryKeys`,
  `wrapRecoveryContainer`, `unwrapRecoveryKey`);
  `public/js/crypto/recovery-service.js` (`recoveryKeyTextError`,
  `beginRecoveryLogin`, `verifyRecoverySecondFactor`, `prepareRecoveryLogin`,
  `submitRecoveryLogin`, `prepareRotationRecoveryKey`, `submitIdentityRotation`,
  `beginRecoveryEnrolment`, `submitRecoveryKeyEnrolment`,
  `removeRecoveryKey`, `fetchRecoveryKeyStatus`);
  `services/recoveryLogin.service.js` (`completeRecovery`); `services/
  recoveryKey.service.js` (`getRecoveryKeyStatus`, `getRecoveryKeyRow`,
  `upsertRecoveryKey`, `deleteRecoveryKey`, `validateNewRecoveryKeyPayload`); `controllers/
  recovery.controller.js`; `docs/RECOVERY_KEY_DESIGN.md`.
  Existing guarantees are pinned by `tests/recovery-login-server.test.mjs`
  (`recovery login: the identity public key cannot be changed by recovery`),
  `tests/recovery-login-client.test.mjs` (`client recovery login: prepare
  builds the new key record locally and sends NOTHING`)
  and `tests/recovery-login-ui-browser.test.mjs` (`recovery login UI: fresh
  profile recovers with the key, shows the new key before /complete, keeps
  history`).
- **Recovery flow and the 2026-12-17 atomic-record anchors (shipped in 11.4):**
  `services/recoveryLogin.service.js` (`validateCompletePayload`,
  `completeRecovery` — one transaction; CAS-replaces the row via
  `new_recovery_key`); `controllers/recovery.controller.js`;
  `public/js/crypto/recovery-service.js` (`prepareRecoveryLogin`,
  `submitRecoveryLogin`) and the recovery cards in `public/js/core/auth.js`
  (`renderRecoveryNewPassword`, `renderRecoveryNewKey`); the old forced-step
  symbols were removed from `public/js/core/security-events.js` and
  `public/js/settings/settings-security.js`; identity rotation atomic
  replacement in `controllers/me.controller.js` (`rotateIdentityKey`). Current
  behaviour is pinned by `tests/recovery-login-server.test.mjs` (`recovery
  login: no second factor completes in one transaction and spends the key`;
  `recovery login: replacing the Recovery Key mid-flow keeps the newer record
  and refuses the stale ticket`; `recovery login: a failed replacement write
  rolls back password, wrapper, ticket and old record`),
  `tests/recovery-key-server.test.mjs` (`recovery server: identity rotation
  atomically replaces the recovery record with one bound to the new key`;
  `recovery server: rotation rollback leaves identity and recovery record
  untouched`; `recovery server: a failed replacement write during rotation
  rolls back the identity too`) and `tests/recovery-login-ui-browser.test.mjs`
  (`recovery login UI: fresh profile recovers with the key, shows the new key
  before /complete, keeps history`; `recovery login UI: leaving before
  confirming the new key keeps the old password and old key valid`; `recovery
  login UI: TOTP second factor cannot be skipped, wrong code keeps the flow,
  new key confirms before commit`). History and the remaining proposals are in
  §8.5 and §13.
- **Schema:** `database/migrations.js` (`VALID_COLUMNS.users`,
  `auth_scheme`, `secret_key_enabled`), `database/schemeGuard.js`
  (`assertScheme3Database`, `SCHEME_GUARD_MESSAGE`),
  `database/tables/users.tabels.js`, `database/credentialSchema.js`
  (`trg_identity_keys_version_monotonic`,
  `trg_recovery_keys_public_key_write_once` (11.4: public_key may move only to
  a key present in `identity_keys` for the same user), tables `identity_keys`,
  `recovery_keys`, `recovery_attempts`, `user_security_events`,
  `identity_key_rotations`); `database/seed.js`;
  `scripts/admin-cli.mjs`.
- **Client auth and storage:** `public/js/core/auth.js` (`login`, `register`,
  `initializeIdentity` call sites, `renderLogin`, `persistUnlockKey`,
  `attemptAutoUnlock`, `clearPersistedUnlockKey`, `logout`, the recovery card
  and new-key card); `public/js/core/security-events.js` (the forced-step
  helpers were removed in 11.4; only the security-events notice remains);
  `public/js/settings/settings-security.js` (`createRecoveryEnrolmentFlow`,
  `submitRecoveryKeyEnrolment`; the forced dialog was removed in 11.4);
  `electron-client/identity-unlock-keys.js` (`createUnlockKeyHandlers`,
  `unlockKeyRecordId`, `clearUnlockKeysForOrigin`; store
  `identity-unlock-keys.json`; `pruneUnprotectedRecords` on load/read);
  `electron-client/security-policy.js` (`isUnprotectedStorageBackend`,
  `hasV10Prefix`, `pruneUnprotectedRecords`); `electron-client/main.js`
  (unlock-key IPC wiring and erase-data path; `hasUnprotectedStorage`);
  `electron-client/preload.js`.
- **Web threat boundary and login markup:** `docs/SECURITY_CLAIMS.md`
  ("Threat-model boundary: a malicious server supplies the web client");
  `public/js/core/auth.js` (`renderLogin`; the recovery card and the
  "Forgot password? Use your Recovery Key" button). The web client is
  server-supplied; the proposed visible warning and every-login rule in
  §10.1/§11.3 are copy and client behaviour, not a new server guarantee.
- **Docs context:** `docs/FORWARD_SECRECY_AND_SECRET_KEY_DECISION.md` (the
  verbatim 2026-12-16 decision and alternatives, plus the verbatim
  2026-12-17 follow-up decisions);
  `docs/FORWARD_SECRECY_DECISION_PENDING.md` (decision record);
  `docs/RECOVERY_KEY_DESIGN.md`; `docs/FAKE_SALT_SECRET_DESIGN.md`;
  `docs/DM_ENVELOPE_V3.md` (kept v2 names); `docs/SECURITY_CLAIMS.md`;
  `docs/CRYPTO_CONSTANTS.md`; `docs/ELECTRON_BUNDLED_CLIENT_DESIGN.md`;
  `docs/ELECTRON_SECURITY_AUDIT.md`; `docs/MANUAL_TEST_CHECKLIST.md`.
