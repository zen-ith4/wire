# Forward Secrecy and Secret Key: decision document

**Status: DECIDED 2026-12-16; follow-up decisions 2026-12-17 — stage 13 = option A (Secret Key); option B (forward secrecy) = "not now", not "no". Design: docs/SECRET_KEY_DESIGN.md. Implementation status (2026-12-19): 13.1 primitives, 13.2a scheme-3 clean break, 13.2b Secret Key server enforcement + client service layer, and 13.2c kill-switch/strict-parsing/state-machine/writer guards are built (dark behind `SECRET_KEY_UPGRADE_ENABLED`, default `false`, no UI; 13.2c makes the flag gate only new enable/rotate while disable and existing accounts keep working); the 13.3 product UI/storage remains.**

This document is the roadmap 08 decision gate. It sets out the choice between four
options for stage 13: **(A) Secret Key**, **(B) forward secrecy through a rotating
signed prekey**, **(C) both**, or **(D) neither**. The owner decisions of 2026-12-16
are recorded in the Decision section below. The analysis in §1–§5 is kept as the basis
for the decision; where the analysis or a proposed default differs from an owner
decision (for example scheme 3 for Secret Key accounts only vs all accounts, 32 vs 16
random bytes, bundled-only vs typed on web, or the optional QR exception), the
Decision section governs. It changes nothing by itself: no code, wire format, crypto,
schema or test is modified here. Every statement about future work is marked
**proposed**; every statement about current behaviour cites the file and symbol (or
named test) it was read from. There are no line-number citations. The threat ratings
in §1.3 and the cost ratings in §3 assess the **proposed** designs in §2; they are not
claims about current behaviour or guarantees about a future implementation. The owner's five follow-up decisions of 2026-12-17 are recorded in the new "Follow-up decisions (2026-12-17)" section below and are applied to docs/SECRET_KEY_DESIGN.md; nothing was implemented by them (code, wire format, crypto, schema and tests unchanged).

Scope for forward secrecy (B) is the bundled Electron client only, as recorded in
`docs/FORWARD_SECRECY_DECISION_PENDING.md` (2026-12-12 and 2026-12-14 notes) and in
`docs/TLS_PINNING_DESIGN.md` (bundled mode only). The web client — and the
default-mode Electron window, which also loads the server-served client — is served
by the server it talks to, so a malicious server can replace its code; see
`docs/SECURITY_CLAIMS.md`, "Threat-model boundary: a malicious server supplies the web
client" and "What is not protected". Nothing in this document claims protection for
any server-loaded client against its server. Decision 5 keeps that boundary: an
account that already has a Secret Key may type it on the web to log in, with the
honest label that it protects against a database dump, not against a malicious
server; the web client never stores it (`docs/SECRET_KEY_DESIGN.md`).

---

## Decision (2026-12-16)

**Decided. Stage 13 = option A (Secret Key). Option B (forward secrecy) = "not now",
not "no"; the return conditions are those in §4.** The owner's decisions, recorded
verbatim:

1. Stage 13 = Secret Key (option A). FS (B) = "not now" with return conditions
   already listed; not "no".
2. Secret Key OPTIONAL per account (opt-in). Format: scheme 3 for ALL new accounts,
   clean break, no scheme-1/2 migration (no deployed users). ONE code path: account
   without Secret Key uses a 16-byte all-zero slot.
3. Secret Key enters derivation BEFORE HKDF split, so BOTH `authKey` and `wrapKey`
   depend on it (otherwise a dump attacker can still guess `authKey` offline and log
   in). Propose exact construction (e.g. master = HKDF over password-KDF output with
   16-byte slot as salt or IKM part; fresh domain-separation labels;
   `Wire-Auth-v1`/`Wire-Identity-Wrap-v1` style infos derived from that master),
   justify it, and say which existing functions change (`deriveCredentials` etc.)
   without changing them now.
4. Size/format: 128 random bits, Crockford base32 (26 chars) + CRC-16, groups of 4;
   visually DISTINCT from the Recovery Key (different prefix/grouping) and separate
   HKDF info strings; typed-entry parser rejects wrong kind with a clear message. No
   QR (roadmap rule 8 stays).
5. Clients: bundled client offers it prominently after the Recovery Key step, not
   forced. Web: an account WITH a Secret Key can log in on web by typing it, honest
   label ("protects against a database dump, not against a malicious server"); web
   NEVER stores it. Bundled stores it per username via safeStorage ONLY when the
   backend is protected (same rule as the unlock key: refuse `basic_text`); otherwise
   it is typed each login.
6. Non-enumeration: server never serves a "has Secret Key" flag.
   `/api/auth/kdf-params`, `/login` and recovery `/start` stay indistinguishable for
   accounts with and without it (fake salt path unchanged). Login form always has an
   optional Secret Key field (or reveals it after first failure); the error is one
   generic message ("username, password or Secret Key is wrong"). Specify this and
   proposed test names.
7. Enabling/disabling/rotating ("upgrade"): requires current password + 2FA if
   enabled; PREREQUISITE: a Recovery Key must already exist (else refuse). The change
   is ONE atomic transaction: new authKey hash + re-wrapped identity (CAS on old hash
   and public key, like `completeRecovery`) + `token_version+1` so other devices sign
   out and must enter the new Secret Key. Never leave `authKey`/wrap disagreeing
   (lockout); describe failure/rollback and a client-side round-trip self-check (like
   recovery-service's) BEFORE the server commit.
8. Recovery (11.3) interaction: if the account had a Secret Key, completing recovery
   FORCES creation of a NEW Secret Key (new password + new Secret Key; old password
   and old Secret Key both invalid; other devices must enter the new one). Mirror the
   11.4 new-Recovery-Key pattern: the new key is shown and re-type-confirmed BEFORE
   the commit, and there is no post-recovery forced step. The recovery container
   needs NO new entry (it wraps identity independently under `recoveryWrapKey`).
   "Show Secret Key again" in
   Settings is allowed only behind password (+2FA).
9. Loss: password + Secret Key + no Recovery Key = E2EE lost (state plainly); UI
   warning as strong as the Recovery Key one; Settings show whether a Recovery Key
   exists.
10. Review: before FIRST REAL USER (not "never"): internal checklist with
    known-answer vectors and an independent oracle (second implementation in tests,
    e.g. `node:crypto` vs WebCrypto), plus light external review of the construction.
    Not required before that for dev use.

Where the analysis or a proposed default differs from an owner decision, the decision
governs:

| analysis / proposed default | owner decision |
| --- | --- |
| §2.1 makes scheme 3 the scheme for Secret Key accounts (two schemes coexist) | scheme 3 for ALL new accounts, clean break, one zero-slot code path (decision 2) |
| §2.1 proposes `Wire-Auth-v2` / `Wire-Identity-Wrap-v2` output labels | fresh `Wire-Auth-v3` / `Wire-Identity-Wrap-v3` labels; v1 is in use by scheme 2 (decision 3 requires fresh labels) |
| §2.1 uses 32 random bytes (256-bit) | 128 random bits, 16-byte slot (decisions 2, 4) |
| §2.1/§5 Q1 scope the Secret Key to the bundled client | optional per account; bundled client offers it; web can type it to log in and never stores it (decisions 2, 5) |
| §2.1 and the Appendix mention an optional QR exception to roadmap rule 8 | no QR; rule 8 stays (decision 4) |
| §2.1/§5 Q3 regenerate a fresh Secret Key during recovery | forced only if the account had a Secret Key (decision 8) |
| §5 Q5 external review is light and does not block | known-answer vectors + independent oracle + light external review before the FIRST REAL USER (decision 10) |
| §5 Q6 default clean break | accepted, with one zero-slot code path (decision 2) |
| §1/§2 not-enumeration wording | server serves no "has Secret Key" flag; `/api/auth/kdf-params`, `/login`, recovery `/start` stay indistinguishable (decision 6) |

The implementation-ready design — exact construction, scheme-3 request/response
shapes, atomic upgrade transaction, failure matrix, UX copy, proposed tests, stage 13
PR split and review requirements — is `docs/SECRET_KEY_DESIGN.md` (status: DESIGN
ONLY, NOT BUILT). Nothing in that document or in this decision changes code, wire
format, crypto, schema or tests now.

## Follow-up decisions (2026-12-17)

The owner recorded five follow-up decisions on 2026-12-17. They refine the 2026-12-16 Decision above; where they differ from it, the follow-ups govern. They are recorded verbatim below and applied to `docs/SECRET_KEY_DESIGN.md` (DESIGN ONLY, NOT BUILT); nothing was implemented by them — code, wire format, crypto, schema and tests are unchanged.

1. Email-2FA baseline accepted for enable/rotate (TOTP only; email-2FA-only accounts rely on password + session). Add it to the debt list and state the consequence: an attacker who has the password AND a session can turn the Secret Key on and lock the owner out of new devices. This is the same power as changing the password, so it is not a new capability.

2. Recovery Key prerequisite applies to enable and rotate, NOT disable. Add security-event kinds `secret_key_enabled`, `secret_key_rotated`, `secret_key_disabled` to the design of user_security_events (allowlist in services/securityEvents.service.js and the kind CHECK in database/credentialSchema.js are the anchors; say an additive migration is needed in 13.2, and that the per-kind cap of 20 applies).

3. Bundled storage of the Secret Key is automatic ONLY on a protected safeStorage backend, with a "Forget on this device" button. On Linux without a keyring (backend basic_text etc.) NOTHING is stored and the user types it on every launch/login. No weak fallback, ever; same rule as the unlock key (isUnprotectedStorageBackend, pruneUnprotectedRecords).

4. NO window without a recovery path. Design (proposed) this atomic rule:
   a. While a Secret Key is on, an identity rotation request MUST carry the NEW Recovery Key record (version, iv, ciphertext, recovery_auth_hash; public key is the new identity's) and the server REJECTS the request without it. The old record is replaced in the SAME transaction (never "delete now, create later"). **ROADMAP 11.4 shipped the record-replacement half for all accounts** (`new_recovery_key:{recovery_auth_key, record, identity_public_key}` on `/api/me/identity-key/rotate`; a record-less rotation needs no key); only the Secret-Key-gated requirement remains proposal.
   b. Recovery (11.3 completeRecovery) had the same flaw (the record was deleted and a new key was created afterwards; the app could be closed in between). **ROADMAP 11.4 shipped the atomic rule for all accounts, one path**: `/complete` requires `new_recovery_key`, the server replaces the old record in the same transaction, and the client generates the new key, SHOWS it and requires the re-type confirmation BEFORE sending `/complete`; the post-recovery forced step was removed. See `docs/RECOVERY_KEY_DESIGN.md` and `docs/SECURITY_CLAIMS.md` ("Recovery Key login (11.3/11.4)").
   c. For every flow that creates a Secret Key (enable, rotate, recovery with SK) the new Secret Key is generated client-side, SHOWN, and confirmed by re-typing BEFORE the server commit; if the app closes before the commit nothing changed on the server. There must be no state in which the server holds a password/wrap that depends on a Secret Key the user never saw or saved. Write the failure matrix rows for "closed mid-flow" for each of the three flows.

5. Web: an account with a Secret Key can log in on the web only by typing it, EVERY login (web never stores it). The web entry UI shows a visible warning that the server can see the typed Secret Key (it is server-supplied code), i.e. it protects against a database dump only. Enable and rotate exist ONLY in the bundled client; the web Settings only shows status text and instructions to use the bundled app. Add the warning to the UX copy list.

| # | Follow-up decision | Where applied in docs/SECRET_KEY_DESIGN.md |
|---|---|---|
| 1 | Email-2FA baseline accepted for enable/rotate | §7.1 and §14.1 (accepted debt) |
| 2 | Recovery Key prerequisite applies to enable and rotate, not disable | §7.1, §7.3, §13.2 |
| 3 | Bundled storage automatic only on a protected safeStorage backend; nothing stored on Linux without a keyring | §10.2, §11.2, §13.3, §14.1 |
| 4 | No window without a recovery path | §7.3, §8.2, §8.4, §8.5, §12, §13.2, §13.3, §14.1, §15 |
| 5 | Web login by typing the Secret Key at every login | §10.1, §11.3, §13.3, §14.1 |

These follow-ups change nothing by themselves: everything in docs/SECRET_KEY_DESIGN.md remains **proposed / DESIGN ONLY, NOT BUILT** at the 2026-12-17 design stage; no code, wire format, crypto, schema or test was changed by this record. **Update: ROADMAP 11.4 later shipped the Recovery Key half of follow-up 4 for all accounts** (atomic `new_recovery_key` replacement on recovery `/complete` and rotation, shown/re-typed before the commit); see `docs/RECOVERY_KEY_DESIGN.md` and `docs/SECURITY_CLAIMS.md`. **Update: ROADMAP 13.2b shipped the Secret Key server enforcement and client service layer** behind `SECRET_KEY_UPGRADE_ENABLED` (default `false`, no UI): `POST|PUT|DELETE /api/me/secret-key` with the state machine, schema triggers, the Recovery Key prerequisite and DELETE guard, recovery `/complete` `new_secret_key` enforcement with ticket untouched on refusal, four lifecycle events, and the client service layer (local self-check, re-type confirmation callback, forced recovery retry); pinned by `tests/secret-key-server.test.mjs`, `tests/secret-key-service.test.mjs`, `tests/secret-key-client.test.mjs`, `tests/secret-key-e2e.test.mjs`, `tests/secret-key-absence.test.mjs` and `tests/secret-key-unused-guard.test.mjs`. **Update: ROADMAP 13.2c** made the flag a kill switch for new exposure only (while false, only `POST` enable and `PUT` rotate are 404; `DELETE` disable and existing-account login/recovery/rotation/sessions keep working), added strict `true`/`false` parsing with fatal near-miss names, the ordering state machine and the writer-inventory guard; pinned by `tests/secret-key-server.test.mjs`, `tests/secret-key-absence.test.mjs`, `tests/secret-key-flag-parsing.test.mjs` and `tests/secret-key-writer-guard.test.mjs`. The visible show/re-type screens, saved-key UI wiring, web typed entry, `/api/me/reauth`, status endpoint and the flag flip are the 13.3 product surface; **Update: ROADMAP 13.3a** built the bundled-client Secret Key storage + IPC layer dark (`electron-client/secret-keys.js`, three `identity:*secret-key` channels, preload methods, erase cleanup; no UI, no `public/` change), pinned by `electron-client/tests/secret-keys.test.mjs`, `electron-client/tests/secret-keys-wiring.test.mjs` and `tests/secret-key-storage-guard.test.mjs`; see `docs/SECURITY_CLAIMS.md` ("Secret Key bundled storage and IPC (13.3a, dark)").

---

## 1. Threat model and what each option does

### 1.1 The five threats

| id | threat | what the attacker has | what the attacker wants |
|---|---|---|---|
| T1 | Database dump + offline password guessing | a copy of the server's database (users, wrapped identity keys, message rows, KDM rows) and unlimited offline time | recover account message history without access to a user's device |
| T2 | Live malicious server | control of the server process and protocol (not of the user's device) | read or tamper with messages, substitute keys, withhold or roll back data, downgrade the protocol |
| T3 | Compromised device | a user's device, unlocked or with its local storage and keys | read that user's history and current conversations |
| T4 | Password leaks later, while old backups/dumps exist | an old database dump (or old backup) plus the password, obtained after the fact | read history that was already stored in the old dump |
| T5 | Server-supplied client code | a malicious server that sends modified JavaScript to a web client (or the default-mode Electron window) | exfiltrate keys or plaintext from the browser |

T5 is out of scope for every option here for the reason above; it is in the table so
the boundary is explicit rather than implicit. T1 is the stated target that motivates
the Secret Key. T2 is only partly addressable by any client-side protocol change (a
server can always withhold, omit, reorder or roll back data it holds); T3 is mostly
outside forward secrecy while a client keeps local history.

### 1.2 Current state (verified against code)

**Credentials and login**

- `public/js/crypto/credentials.js` — symbol `deriveCredentials`: the account password
  is stretched with PBKDF2-HMAC-SHA-256 using the account salt and `kdf_iterations`,
  then HKDF-SHA-256 with a zero salt and two domain labels produces `authKey`
  (`Wire-Auth-v1`, a 43-character base64url credential) and `wrapKey`
  (`Wire-Identity-Wrap-v1`, used to unwrap the identity private key). The same file
  exports `KDF_ITERATIONS`, `KDF_SALT_BYTES`, `KDF_NAME` and `IDENTITY_VERSION`.
- `services/auth.service.js` — symbol `registerUser` stores `password_hash` as
  bcrypt of the client-derived `authKey`, plus `auth_scheme` (currently 2),
  `kdf_salt` and `kdf_iterations`. `authenticateUser` accepts, for a scheme-2
  account, only an `auth_key` (raw-password login is refused as an anti-downgrade
  rule), verifies it with `comparePassword`, and runs `compareAgainstDummyHash` for
  unknown or deactivated accounts.
- `controllers/auth.controller.js` — symbol `getKdfParams`: for an active scheme-2
  account it returns `{scheme: 2, salt, iterations}`; for an unknown or inactive name
  it returns the same shape with `fakeKdfSalt(username)`; an active scheme-1 account
  returns `{scheme: 1}`.
- `utils/credentials.js` — symbol `fakeKdfSalt`: HMAC-SHA-256 keyed by the independent
  `KDF_FAKE_SALT_SECRET` over a fixed label and the lowercased username, truncated to
  the salt length and base64-encoded. `validateIdentityV2` in the same file requires
  the identity wrapper's `salt` and `kdfParams.iterations` to equal the account's
  stored `kdf_salt` and `kdf_iterations`.
- `database/migrations.js` — symbol `VALID_COLUMNS`: `auth_scheme` integer column,
  `kdf_salt`, `kdf_iterations`; the code creates accounts at scheme 2. There is no
  secret-key column, no secret-key field in any request, and no scheme 3.
- `tests/recovery-login-server.test.mjs` — test `recovery login: unknown user, no
  record and a wrong key are one identical generic 401`; `tests/recovery-login-timing.test.mjs`
  — test `recovery start: unknown user, no record and wrong key are indistinguishable
  by timing`. These are the existing non-enumeration invariants a Secret Key must not
  break.

**Identity, devices and history**

- `public/js/crypto/identity.js` — symbol `encryptIdentityPkcs8`: the identity
  private key (PKCS#8) is encrypted with AES-GCM under a key derived from the
  password through `deriveWrapKey` → `deriveCredentials`, with a fresh IV; the
  wrapper carries `salt`, `iv`, `kdf`, `kdfParams {iterations, hash: 'SHA-256'}` and
  `version` (currently 2). `restoreIdentityFromServer` and
  `deriveIdentityUnlockKey` are the restore and remember-me unlock paths.
- `database/tables/users.tabels.js` — table `identity_keys`: one row per user
  (`UNIQUE(user_id)`) holding `public_key`, `encrypted_private_key`, `kdf`,
  `kdf_params`, `salt`, `iv`, `version`. The private key exists on the server only
  in wrapped form; every device restores the same identity from it.
- `controllers/me.controller.js` — symbols `saveIdentityKey`, `rotateIdentityKey`,
  `getIdentityKey`, `getIdentityKeyHistory`; `services/identityKeyHistory.service.js`
  — symbol `getIdentityKeyHistory`. Rotation replaces the key and archives the old
  **public** key only; the old private key is not kept.
- `database/tables/groupKeyDistributions.tabels.js` (schema comment): "identity keys
  are portable per-account, so one wrap decrypts on every device of that user";
  delivery of group key material is tracked per device in `group_kdm_receipts`.
- Message history is the server-side ciphertext: `database/tables/directMessages.tabels.js`
  holds `content` as a v3 envelope JSON and `database/tables/groupMessages.tabels.js`
  holds the Sender-Key envelope. A client fetches rows and decrypts them with the
  unlocked identity; there is no durable plaintext message store in the client (the
  persistent local stores hold unlock keys, peer pins, sender keys and replay/revision
  counters). So a device that can unlock the identity can read the stored history,
  and a second device with the password restores the same identity and reads it too.
  This is why T3 is largely outside forward secrecy while local history is retained:
  the device that is compromised already has (or can fetch and decrypt) the visible
  history.

**Direct messages**

- `public/js/crypto/messages/dm-v2.js` — symbol `deriveDmV2Key`: the message key is
  X25519(identity private key, peer identity public key) followed by HKDF-SHA-256
  with the directional labels `Wire-E2EE-DM-v2-a2b` / `Wire-E2EE-DM-v2-b2a` (constants
  `DM_V2_INFO_A2B`, `DM_V2_INFO_B2A`). This is static-static: both identity keys fix
  the key for every message in a direction; only the IV, AAD and payload change per
  message. `DM_V3_VERSION`, `validateDmV3Envelope` and `dmV3KeyMaterialBytes` show
  that v3 is the only accepted envelope version and that `keyMaterial` currently
  carries only `scheme: 'ecdh-v2'` with no ephemeral public key.
- `docs/DM_ENVELOPE_V3.md` — "Envelope (wire JSON)" and "AAD" sections: `keyMaterial`
  is versioned for future schemes ("forward secrecy will add an ephemeral public
  key"); its canonical bytes are `schemeVersion || schemeLen || scheme ||
  ephemeralPubLen || ephemeralPub`; the JSON slot currently carries `{scheme}`.
- `controllers/dm.controller.js` — symbol `isDmV3EnvelopeShape`: the server shape
  check accepts only `encryption.version === 3` and the `ecdh-v2` scheme with no
  extra `keyMaterial` keys; legacy v1/v2 envelopes are refused end to end.
- `public/js/crypto/messages/attachment-stream.js` — symbol
  `generateAttachmentKeyMaterial`: DM attachments use a random per-file key and
  nonce prefix delivered only inside the E2EE message envelope (`attachment_meta`),
  with the file bytes under that per-file key. Attachment history therefore shares
  the DM key's exposure.
- `docs/SECURITY_CLAIMS.md`, "What is not protected": post-compromise security and
  per-message forward secrecy are explicitly out of scope today.

**Groups**

- `public/js/crypto/groups/sender-key.js` — symbols `generateSenderKey`,
  `storeReceivedSenderKey`; `public/js/crypto/groups/kdm.js` — symbols
  `wrapSenderKeyForRecipient`, `unwrapKdm`, `kdmAad`; `public/js/crypto/keys/key-derivation.js`
  — symbols `GROUP_KDM_INFO`, `deriveSessionKeyFromPeer`; `public/js/crypto/keys/session.js`
  — symbol `getOrCreateGroupKdmKey`. Each sender key is a random root plus a P-256
  signing key pair; the KDM wraps the root and the 65-byte signing public key
  pairwise under a key derived from the two identity keys
  (`Wire-E2EE-Group-KDM-v2`). Group messages are AES-GCM under the sender key and
  signed by the sender key's P-256 key (`public/js/crypto/groups/signing.js` —
  symbols `signMessage`, `verifyMessage`).
- `services/groupKdm.service.js` — symbol `purgeKdmsForUser`: KDMs addressed to a
  user are deleted when that user leaves or is removed from the group; otherwise
  KDM rows remain as a durable mailbox (`markDelivered` records per-device
  receipts). A current member's database dump therefore holds KDMs addressed to
  them for the group's sender keys, and the identity private key unwraps them.
- Groups have no forward secrecy and no option below adds it; `docs/SECURITY_CLAIMS.md`
  "Group messages: sender authentication and KDM binding" and "Group KDM key
  continuity (TOFU)" describe the current properties, not forward secrecy.
  Group membership is decided by the server; group confidentiality against an
  active server is not guaranteed (`docs/SECURITY_CLAIMS.md`), so the
  database-dump facts above do not describe a live malicious server.

**Recovery Key (11.2/11.3)**

- `public/js/crypto/recovery-key.js` — symbols `buildRecoveryContainer`,
  `parseRecoveryContainer`, `wrapRecoveryContainer`, `unwrapRecoveryKey`,
  `RECOVERY_ENTRY_IDENTITY`, `RECOVERY_ENTRY_SIGNING`, `RECOVERY_ENTRY_PREKEY_WRAP`.
  The WRC1 container currently accepts only entry type 1 (the identity PKCS#8);
  types 2 (signing key) and 3 (prekey-wrapping key) are declared constants reserved
  for future FS work and are **not implemented**; an unknown entry with the
  must-understand flag is rejected (`ERR_CONTAINER_UNKNOWN_MUST_UNDERSTAND`).
- `public/js/crypto/recovery-service.js` — symbols `prepareRecoveryLogin` and
  `submitRecoveryLogin` (11.4 replaced `completeRecoveryLogin`): prepare derives a
  fresh salt, re-encrypts the **same** identity private key under the new password
  (`encryptIdentityPkcs8`), derives the new auth key with
  `deriveCredentials(newPassword, newSalt, KDF_ITERATIONS)`, generates and
  self-checks a new Recovery Key record bound to the same public key, and sends
  nothing; submit posts `new_auth_key`, new salt/iterations, the wrapper and
  `new_recovery_key` (no top-level public key).
- `services/recoveryLogin.service.js` — symbols `startRecovery`, `completeRecovery`:
  start is generic for unknown user / no record / wrong key; complete re-wraps the
  same identity (`public_key` is not in the `UPDATE`), consumes the ticket with a
  single-use compare-and-set, bumps `token_version`, and requires the account to be
  scheme 2.
- Tests: `tests/recovery-login-client.test.mjs` — test `client recovery login:
  prepare builds the new key record locally and sends NOTHING`;
  `tests/recovery-login-server.test.mjs` — test `recovery login: the identity public
  key cannot be changed by recovery`; `tests/recovery-login-ui-browser.test.mjs` —
  test `recovery login UI: fresh profile recovers with the key, shows the new key
  before /complete, keeps history`.
- Recovery is an independent path: it proves possession of the Recovery Key, not of
  the password, and after 11.4 it atomically replaces the Recovery Key (test above;
  there is no forced post-recovery step). It does not use or produce a Secret Key.

**Electron storage rule**

- `electron-client/security-policy.js` — symbols `isUnprotectedStorageBackend`,
  `hasV10Prefix`, `pruneUnprotectedRecords`; `electron-client/identity-unlock-keys.js`
  — symbol `createUnlockKeyHandlers`; `docs/ELECTRON_BUNDLED_CLIENT_DESIGN.md` §4.
  Only the derived identity unlock key (remember-me) may be stored through
  `safeStorage`, and on Linux a `basic_text` or `unknown` backend is refused, a
  `v10` ciphertext is never persisted and existing `v10` records are deleted. The
  web client's remember-me cache is IndexedDB (`public/js/crypto/keys/unlock-key-store.js`),
  which has no OS-level key protection.

**Scope and trust boundary**

- `docs/FORWARD_SECRECY_DECISION_PENDING.md` — 2026-12-12: forward secrecy applies
  only to the bundled Electron client; the web client is out of scope because the
  server supplies its code; server/client separation is planned after the roadmap.
  2026-12-14: roadmap 10.2 shipped SPKI certificate pinning for the bundled client
  only; the server-loaded client keeps normal CA validation.
- `docs/TLS_PINNING_DESIGN.md` — "Scope: bundled mode only" and the server-loaded
  default mode has no pinning.
- `docs/SECURITY_CLAIMS.md` — "Threat-model boundary: a malicious server supplies
  the web client" and "What is not protected".

### 1.3 Threat-model table

Each cell is an assessment of the proposed designs in §2, not of current behaviour:
it says whether the option **closes** the threat, **limits** it, or **does not
help**, with the one-line reason. "Closes" means the stated threat's goal is
prevented for the stated attacker given the implementation preconditions in §2;
"limits" means it removes part of the attack or raises a cost without preventing
the goal; "does not help" means no material change.

| threat | A — Secret Key | B — FS via rotating signed prekey | C — both | D — neither |
|---|---|---|---|---|
| **T1** database dump + offline password guessing | **closes** — the Secret Key is never in the dump and is 256-bit; deriving `authKey`/`wrapKey` (and even checking a bcrypt guess) needs both password and Secret Key. | **limits** — v4 DM rows and attachments need the sender's discarded ephemeral key or a recipient SPK private key, neither in the dump; but v3 rows, group KDMs/messages and the identity key itself remain reachable from identity + guessed password, and the account can still be taken over. | **closes** — A puts the identity key out of reach of a password-only attacker; B additionally keeps v4 message keys safe if the identity key leaks later. | **does not help** — the static-static identity key is wrapped under a password-derived key, so dump + guessed password unwraps it and reads DM and group history. |
| **T2** live malicious server | **limits** — for the bundled client the server never sees the Secret Key or `wrapKey`; it still controls delivery, rollback, metadata, and server-supplied client code, and replays an observed `authKey` only as a session credential. | **limits** — a pinned signing key stops SPK substitution for a known peer; the server can still withhold prekeys (forcing v3 until a v4 is seen), roll back a marker, omit/reorder messages, and at first contact supply a whole fresh identity + signing key that TOFU accepts. | **limits** — as B plus A's KDF; withholding, rollback and server-supplied client code remain. | **does not help** — the server can supply its own key at first contact, withhold, roll back, and serve modified code; static-static keys are all it needs for a dump attack. |
| **T3** compromised device | **does not help** — the unlocked device holds the Secret Key, the identity and the visible history; A targets dumps and offline guessing, not an endpoint. | **limits** — future v4 messages after SPK rotation/EK discard are not readable from old message keys, but the device also keeps the encrypted local history and the current SPK/identity, so past history and the live conversation are exposed; small gain while local history is kept. | **limits** — same as B; A adds nothing against an endpoint. | **does not help** — the device holds the identity key and can read the history. |
| **T4** password leaks later, old backups/dumps exist | **closes** — for an old dump the later-leaked password alone does not derive `authKey`/`wrapKey`; the Secret Key is not in the dump (unless it also leaked with a device/keyring, which is T3, not T4). | **limits** — old v4 ciphertext stays closed once EK and old SPK private keys are gone, but v3 rows, groups and any local history stay readable from identity + leaked password. | **closes** — old dumps lack the Secret Key, and B protects v4 rows if the identity key is later exposed as well. | **does not help** — old dump + later password unwraps the identity and opens the stored history. |
| **T5** server-supplied client code (web and default-mode Electron) | **does not help** — the code is served by the server; a typed Secret Key or QR can be read by modified code. Only the bundled client is in scope. | **does not help** — same boundary; the bundled-only scope applies. | **does not help** — same boundary. | **does not help** — same boundary. |

Groups are not in any forward-secrecy cell: none of A, B, C or D adds forward
secrecy for group messages, and group rows remain labelled as having none.

---

## 2. Options

### 2.1 Option A — Secret Key

**What it is (proposed).** A device-held random secret, separate from the password
and from the Recovery Key, that is mixed into the account's key derivation. It is
never sent to the server. Both the authentication credential and the identity
wrapping key depend on it, so a database dump alone no longer lets an attacker test
password guesses or unwrap the identity key.

**Derivation change (proposed).** A new auth scheme (scheme 3) with new domain
labels, so scheme-2 values can never be mistaken for scheme-3 values:

1. `master = PBKDF2-HMAC-SHA-256(password, accountSalt, kdf_iterations)` as today;
2. `PRK = HKDF-Extract(salt = SecretKey, ikm = master)` (the Secret Key is the
   HKDF salt/key; the extract step makes the output unpredictable without it);
3. `authKey = HKDF-Expand(PRK, "Wire-Auth-v2", 32)` and
   `wrapKey = HKDF-Expand(PRK, "Wire-Identity-Wrap-v2", 32)`.

The exact construction is an implementation detail to be settled in the stage 13
spec, but two requirements are decision-level: **both** `authKey` and `wrapKey`
must depend on the Secret Key, and the new labels must be distinct from the current
`Wire-Auth-v1` / `Wire-Identity-Wrap-v1` labels. Feeding `authKey` too matters
because `authKey` is itself a bearer credential: if the Secret Key only protected the
identity wrapper, an attacker who guessed the password could still compute the
current scheme-2 `authKey`, verify it against the stored bcrypt hash, log in, take
over the account (send messages, change credentials, rotate the identity) even
though old ciphertext stayed unreadable. With the Secret Key in both derivations,
guessing the password alone no longer produces a valid `authKey`, so the login
takeover and the history read both fail together.

**Auth scheme change (proposed).** `auth_scheme` becomes 3 for Secret Key accounts;
the server stores `bcrypt(authKey)`, `kdf_salt`, `kdf_iterations` and the new
identity wrapper, and never sees the Secret Key. `getKdfParams` returns scheme 3 for
real and fake names alike (see non-enumeration below); registration and login accept
the scheme-3 `auth_key` shape; `validateIdentityV2` gains a scheme-3 wrapper variant
(new KDF name and version); recovery complete validates the scheme-3 wrapper and
accepts the scheme-3 `new_auth_key`. Clean break is acceptable here because there
are no deployed users on this roadmap branch: all accounts use scheme 3, and no
scheme-1/2 migration path is part of this option. If a migration is ever required,
it is a separate project that needs the old credentials and a Secret Key setup step.

**Format and entropy (proposed).** 32 random bytes from the platform CSPRNG (256
bits), shown as a human-transcribable text key using the same Crockford base32 with
CRC-16 checksum format as the Recovery Key (`docs/RECOVERY_KEY_DESIGN.md`), with its
own labels and its own generation. Justification: 256 bits makes offline guessing
infeasible even beside a weak password; a checksummed, grouped text form is typable
on a new device and catches transcription errors; reusing the Recovery Key's text
format avoids a second entry/validation UX and its tests. It is **not** derived from
the password or the Recovery Key; generating, displaying and storing them together
would make them one secret and is warned against in the UI. A 43-character base64url
form is the main alternative if the owner prefers shorter text and accepts harder
typing; a passphrase is rejected because its entropy would be user-chosen and too
low for this role.

**Storage and entry (proposed).** One Secret Key per account, stored **per device**,
never on the server:

- Bundled Electron client: stored through `safeStorage` alongside the remember-me
  unlock key and subject to the same rules: on Linux a `basic_text` or `unknown`
  backend, or a `v10` ciphertext, must never be persisted; the backend check and the
  `v10` refusal are the existing `isUnprotectedStorageBackend` / `hasV10Prefix`
  rules. If secure storage is unavailable, the Secret Key is **not** written:
  the user types it at each login. There is no weak fallback. Today
  `docs/ELECTRON_BUNDLED_CLIENT_DESIGN.md` §4 says `safeStorage` encrypts the
  derived unlock key **only**; storing the Secret Key is a proposed extension of
  that rule with the same backend and `v10` checks, and that design document plus
  `docs/SECURITY_CLAIMS.md` must be updated in the same commit when A ships
  (CLAUDE.md doc rules).
- Entering it on a new device: **typed by the user** by default; entry validates the
  checksum before submitting. A client-side QR (an already-trusted device renders
  the Secret Key locally; the scan happens locally and nothing is uploaded,
  generated by, or routed through the server) is a possible convenience, but
  `docs/RECOVERY_KEY_DESIGN.md` records roadmap rule 8: the only QR in the product
  is the server-generated TOTP enrolment QR and there is no client QR library. A
  Secret Key QR therefore needs an explicit owner exception and a new client
  dependency; it is not assumed here.
- The Secret Key is not the login password: the client collects it locally, derives
  `authKey`, and sends only `authKey` on the wire, exactly as today.
- Logout and "Forget server data" clear the record with the other per-device
  secret state (the unlock key store already has a per-origin clear path,
  `clearUnlockKeysForOrigin` in `electron-client/identity-unlock-keys.js`).

**Login on a device without it.** The user must enter the Secret Key (typed, or
scanned client-side only if the owner allows the QR exception) before the client can
derive `authKey`; without it, login is not possible. Wrong Secret Key produces a wrong `authKey`, which the server rejects
with the same generic invalid-credentials response as a wrong password; there is no
"wrong secret key" error and no endpoint that reports whether a Secret Key is
configured. The recovery path is the way back when the Secret Key is unavailable
(see below). The client asks for the Secret Key based on the scheme advertised by
`/api/auth/kdf-params` (always scheme 3 under a clean break), not on a per-account
"has a Secret Key" flag.

**Interaction with the Recovery Key (proposed).** The Recovery Key remains an
independent recovery path and is **not** mixed into the KDF or the recovery
container under A:

- Recovery start proves possession of the Recovery Key, not the password or the
  Secret Key; recovery complete generates a **fresh Secret Key** on the client,
  generates a fresh salt and new password, re-wraps the **same** identity under the
  new password + new Secret Key, and sends the new `auth_key`, salt/iterations and
  wrapper. The old Secret Key and the old password both stop working: the old
  `authKey` no longer matches the new password hash, and the old `wrapKey` no longer
  opens the re-wrapped identity. Recovery shows the new Secret Key once and requires
  saving it, alongside the atomically replaced new Recovery Key.
- Keeping the old Secret Key during recovery is rejected: recovery must work when
  the user's device (and therefore its stored Secret Key) is lost; requiring the old
  Secret Key would make recovery unusable in its main case. A manual "set a new
  Secret Key" step is unnecessary because recovery already generates one; it can be
  added later if a user wants to replace a Secret Key without recovering.
- A password change keeps the Secret Key: the client derives the new `authKey` /
  `wrapKey` from the new password and the same Secret Key and re-wraps the identity.
- Loss: if the user loses the Secret Key **and** the Recovery Key, the account is
  unrecoverable — the server holds only bcrypt(`authKey`) and a wrapper that needs
  both password-derived material and the Secret Key; the admin cannot reset or
  decrypt it. The UI and docs must say this in those terms, and both secrets should
  be stored separately (not in the same place). Losing only the Secret Key while an
  existing device still holds it (or while the Recovery Key is available) is
  recoverable: the device can still log in and set a new Recovery Key, and the
  Recovery Key path regenerates the Secret Key. Losing only the Recovery Key leaves
  password + Secret Key logins working, but there is no way back if both the
  password and the device are lost.

**Non-enumeration (proposed).** "Has a Secret Key" must not leak through
`/api/auth/kdf-params`, `/api/auth/login` or the recovery `/start` step:

- The Secret Key is mandatory for every account under A, so there is no per-account
  flag to leak. `/api/auth/kdf-params` returns scheme 3 + a salt + iterations for
  both real and unknown names; the unknown path continues to use `fakeKdfSalt` (the
  header of `docs/FAKE_SALT_SECRET_DESIGN.md` and `utils/credentials.js` —
  symbol `fakeKdfSalt` are the current behaviour; see the Appendix for the stale
  §2 text).
- Login remains a single `auth_key` check; wrong password and wrong Secret Key both
  fail identically, and the existing generic-401 and constant-work comparison rules
  (`authenticateUser`, `compareAgainstDummyHash`) continue to apply. The extra
  Secret Key derivation happens on the client, so server timing does not gain a
  secret-key-dependent branch.
- Recovery `/start` is unchanged: unknown user, no record and wrong key are the same
  generic 401 (test in §1.2), and recovery does not require or report the Secret
  Key. Do not add an endpoint that answers "does this account have a Secret Key?".
- If A is ever deployed alongside an unmigrated scheme-2 population, the scheme
  value itself would reveal account vintage through `/kdf-params`; the clean break
  avoids that. `getKdfParams` must not return a different scheme for a name that has
  no Secret Key.

**Bundled-only or web too (proposed).** The strong claim is bundled-only: on the
web client the server supplies the code, so a malicious server can read the Secret
Key at entry (and the password) and bypass the protection. Two deployable shapes:

1. **Bundled client only** (recommended default): Secret Key accounts log in from
   the bundled Electron client; the web client has no Secret Key entry and therefore
   cannot derive `authKey`. The server cannot tell which client sent an `authKey`, so
   this is a client-side separation (the web build cannot produce the credential)
   rather than an attestation. Cleanest claim, but web-only users cannot log in.
2. **Web also, typed each session**: the web client asks for the Secret Key at each
   login (never stored, or stored only in IndexedDB with the weaker browser
   boundary). This still raises the bar against a **passive** database/backup
   disclosure by an attacker who does not control the server at entry time, but it
   does **not** help against T5 and must be labelled as not protecting against a
   malicious server. The bundled claim is unaffected.

**What A does not do.** It does not give forward secrecy: the identity key is still
the one key for all DM history, so a later identity-key leak (T3 or a device/keyring
capture) still opens history; it does not protect group messages beyond closing the
dump path; it does not stop the server from withholding, rolling back or serving
server-supplied client code (T2/T5); and it does not protect a device that is compromised while
unlocked (T3). Its return is T1 (and the dump half of T4) closed fully, plus a
stronger login credential.

### 2.2 Option B — forward secrecy through a rotating signed prekey

**What it is (proposed).** DMs gain a per-message ephemeral X25519 key and each
recipient device publishes a rotating signed prekey (SPK). A sender mixes three
Diffie-Hellman terms, discards its ephemeral private key, and the recipient deletes
old SPK private keys after a grace period. This is X3DH-style forward secrecy
without a Double Ratchet and without a new session state machine. Groups are
unchanged (no forward secrecy). B is **not** a clean break: v3 rows and v3-only peers
remain, and v4 is an additive envelope version.

**3DH key mix (proposed).** For a message from sender `a` to recipient `b`'s device:

1. `DH1 = DH(IK_a, SPK_b)` — sender identity private × recipient signed prekey
   public: authenticates the sender to the recipient and ties the message to the
   recipient's SPK.
2. `DH2 = DH(EK_a, IK_b)` — sender fresh ephemeral private × recipient identity
   public: authenticates the recipient to the sender (only the holder of `IK_b`
   can compute it) and gives forward secrecy against a later **sender** identity key
   leak, because `EK_a` private is discarded.
3. `DH3 = DH(EK_a, SPK_b)` — sender fresh ephemeral × recipient signed prekey: the
   forward-secrecy term against a later identity-key compromise, because neither
   `IK_a` nor `IK_b` alone recomputes it; it needs `EK_a` private (discarded) or the
   old `SPK_b` private (rotated and deleted).

`ss = HKDF-SHA-256(ikm = DH1 || DH2 || DH3, salt = 32 zero bytes, info =
"Wire-E2EE-DM-v4-a2b" or "Wire-E2EE-DM-v4-b2a")`, then the existing AES-GCM envelope
under that key. All three terms are required. A recipient with `IK_b` and `SPK_b`
computes all three (using public `IK_a`, `EK_a`, `SPK_b`); a sender with `IK_a` and
`EK_a` computes all three (using public `IK_b`, `SPK_b`); the server, holding only
public keys, computes none. The property per term: DH1 ties sender identity + SPK
and is recomputed by a later **sender** identity leak (`IK_a` private plus public
`SPK_b`); DH2 ties recipient identity + sender freshness and is recomputed by a
later **recipient** identity leak (`IK_b` private plus public `EK_a`); DH3 is the
term that survives both identity leaks because `EK_a` private is discarded and old
`SPK_b` private keys are deleted. The union of all three is what gives recipient
authenticity plus forward secrecy against either identity key. The
directional labels above are proposed and must be distinct from the frozen v2/v3
labels and from the KDM label; `senderFp` stays the SHA-256 of the sender identity
public key and is still checked by the receiver.

**Signed prekey signature (proposed, mandatory).** Each SPK public key is signed by
the account's stable **signing key**, and the sender verifies that signature before
using the SPK. Without it a server could substitute its own SPK (and identity), and
messages would be encrypted to the server. The signature covers a domain label, the
account and device identifiers, the `prekeyId`, the SPK public key and the validity
window, so a signature cannot be replayed onto a different prekey or device. If the
signing key for a peer is not yet pinned (first contact), the sender TOFU-pins it
together with the peer identity key, as peer pins work today
(`public/js/crypto/keys/peer-trust.js`); a later signing-key change is treated as a
key change and is refused until the user re-confirms. At first contact the server
can still supply a whole fresh, internally consistent bundle (identity + signing
key + SPK); the signature stops substitution for an already-known peer, not a
first-contact MITM on a server that is already trusted with the identity key.

**Signing key: where it lives, what it is for.** The signing key is a stable root,
generated once when the account enables FS, and **never rotated**. It is kept out
of the critical path: it is not an input to the 3DH or to any message key, so its
compromise does not decrypt messages — it only lets an attacker sign fake SPKs
(which matters only if the attacker can also deliver them, i.e. controls the server
or the peer's key lookup). Proposed storage: the private signing key is wrapped
under the identity key so every device of the account can sign its own SPK, and the
same private key is carried in recovery container entry type 2
(`RECOVERY_ENTRY_SIGNING`, reserved today and not implemented). The public signing
key is served with the prekey bundle and pinned with the peer identity. Recovery
**must** restore the signing key from entry 2; a recovery container created before
FS has no entry 2, so after B ships the user must re-save the Recovery Key once to
include it. If recovery runs from an old container without entry 2, the account has
no old signing key: the client generates a new one, and peers who pinned the old
signing key must re-TOFU (with the usual key-change warning). In-flight messages
encrypted to the old SPK are lost either way.

**SPK lifecycle and parameters (proposed, tunable by the owner):**

- **Rotation interval**: e.g. 7 days. A device uploads a fresh SPK when the current
  one is older than the interval and replaces the current one.
- **Grace window**: current + previous. The server keeps the previous SPK (public
  part) and the device keeps the previous SPK private key for one further interval
  so messages sent to a just-replaced prekey still decrypt. A prekeyId outside
  current+previous is refused.
- **Sender cache TTL ≤ rotation interval**: a sender may cache a peer's bundle for
  at most the rotation interval and must check the bundle's validity window before
  use, refetching if it is expired; with the grace window above, a cached SPK stays
  usable through its current plus previous window and is not used after that. The
  exact TTL is an implementation parameter. The sender verifies the signing-key
  signature and the validity window on every bundle, cached or fresh.
- **No one-time prekeys (proposed)**: the signed prekey plus the per-message
  ephemeral already gives forward secrecy against a later identity-key compromise
  (DH3), which is the T1/T4 property this option is for. One-time prekeys would add
  a server-side inventory that must be consumed atomically, races when two senders
  take the last key, loss/replenishment policy and a much larger server surface;
  they mainly protect against compromise of the SPK private key during its lifetime,
  which is outside the T1/T4 model here. They can be revisited later as a separate
  change.

**Prekey table sketch (sketch only, not a schema commitment).** The server stores
only public material and the signature:

```text
prekeys (
  prekey_id          TEXT PRIMARY KEY,   -- opaque random id
  user_id            INTEGER NOT NULL,
  device_id          TEXT NOT NULL,
  spk_public_key     TEXT NOT NULL,      -- base64 raw 32-byte X25519 public key
  spk_signature      TEXT NOT NULL,      -- base64 signature by the account signing key
  signing_key_public TEXT NOT NULL,      -- or the account-level signing key table
  created_at         TEXT NOT NULL,
  not_before         TEXT NOT NULL,
  expires_at         TEXT NOT NULL,
  retired_at         TEXT                 -- set when replaced; deleted after grace
)
```

There is no private prekey, no signing private key and no Secret Key on the server.
An upload endpoint lets an authenticated device add/replace its own current SPK;
a lookup endpoint returns the recipient's current (+ previous during grace) public
bundle. The server never signs, never derives message keys and never sees a private
SPK.

**Late messages and the offline window.** A sender fetches the recipient's bundle
before encrypting and includes `prekeyId` in the envelope. If the recipient rotates
and the old SPK is deleted before the sender's message reaches the server, the
server refuses that `prekeyId`; the sender gets an error, refetches the current
bundle, re-encrypts under it (one retry) and resends. If the recipient has no valid
SPK (for example, offline longer than the SPK's lifetime plus grace), the sender
either cannot send an FS message or falls back to v3 with FS shown as off (the same
observable fallback as a withheld prekey; see downgrade). The offline recipient
window is therefore "as long as the recipient's current SPK stays valid plus the
grace window", with the intervals as parameters; this document does **not** promise
"one day" or any other fixed offline duration. A recipient who is offline across
expiry cannot receive a v4 message until they come online, rotate/upload a new SPK,
and the sender retries; messages sent meanwhile are v3 (readable on return, FS off)
or not sent, depending on the fallback policy chosen.

**"Delete after drain" is rejected.** One could try to keep an SPK until every
message addressed to it has been delivered and then delete it. The receiver cannot
know how many messages are pending: a sender may be offline, may fetch the bundle
and compose later, and delivery/read receipts do not record future sends or
messages not yet composed. Deleting on drain would either strand late messages or
force SPKs to live forever. Time-based rotation plus the grace window is the
proposal instead, and a late message whose SPK was deleted is handled by the
error/refetch path above.

**Envelope v4 and keyMaterial (proposed).** DM text and attachment metadata move to
envelope version 4; v3 rows remain readable and are not rewritten. The v4
`keyMaterial` carries `{scheme: "x3dh-spk-v1", prekeyId, ephemeralPublicKey}`
(proposed names), with a canonical byte encoding in the AAD that includes the
scheme, the prekeyId and the ephemeral public key; the new AAD labels are proposed
as `dm-msg-v4` / `dm-att-v4`. The existing v3 canonical bytes cover only `scheme`
and `ephemeralPub` (`dmV3KeyMaterialBytes`), so adding `prekeyId` is a v4 change,
not an extension of the v3 byte layout. `senderFp` remains SHA-256 of the sender
identity public key; attachments keep the per-file key inside the v4
`attachment_meta`. The server shape check (`isDmV3EnvelopeShape`) must accept v3 and
v4 and their respective keyMaterial fields; it still sees no plaintext. Because v4
is additive, a v3-only client cannot read a v4 row (unknown version → placeholder),
so v4 must only be sent when the peer's client supports it; v3 rows and v3-only
peers stay as they are. This is **not** a clean break.

**Local encrypted history on both sides (proposed).** After the sender discards
`EK_a`, it cannot re-derive the message key from its identity key and the server
rows: like the recipient, it must keep its own copy. Once the recipient deletes the
old SPK private key after grace, it too can no longer decrypt old rows from the
server. Therefore B requires an encrypted local history store on each device, for
both sent and received v4 messages (v3 rows stay readable from the server with the
identity key). The local-history key must **not** rely on the unprotected
`basic_text`/`v10` storage path: proposal is that on a device without OS-level
secure storage (Linux `basic_text` or `unknown`), FS and local history are disabled
with no weak fallback (the v3 flow remains available); the web client has no
safeStorage and is out of scope for B. This local history is also why B adds little
against T3: the history is kept by design, so a compromised device that also yields
the history key exposes it.

**New device and device transfer (largest cost of B).** The server no longer holds
anything a new device can use to decrypt old v4 history: the old `EK_a` is gone and
the old SPK private keys exist only on the devices that held them. A new device
therefore needs a **device transfer** (an encrypted export from an old device, or a
device-to-device transfer) to obtain old v4 history; without it, the new device reads
v3 rows, new messages, and no old v4 rows. Designing and testing that transfer is
the largest single cost in B, and it is **out of Option A's cost**: A leaves the
server-side wrapper and rows as they are, so a new device with the password + Secret
Key (or the Recovery Key) reads history exactly as today.

**Recovery under B (proposed).** Recovery restores the same identity and the
signing key from container entry 2 (if present; see above), and creates a **new**
SPK on the recovering device because SPK private keys are local-only. There is no
prekey-wrapping key: container entry type 3 (`RECOVERY_ENTRY_PREKEY_WRAP`) is not
needed by this design and stays reserved/unused. Messages in flight to the old SPK
are lost; old v4 history is available only from a device that holds local history
or via device transfer; peers whose pins include the old signing key accept the
restored signing key, while peers seeing a new signing key (old container, no entry
2) must re-TOFU.

**Downgrade protection (proposed).** Each device keeps a per-peer monotonic
"highest envelope version seen" marker: once a valid v4 from a peer has been
accepted, a later v3 envelope from that peer is treated as a downgrade (not
silently rendered as a normal message; the UI shows FS off/warning until v4
returns). Devices merge the marker with `max`; an optional account-level copy can
be synced through the server, authenticated under a separate HKDF label (proposed
`Wire-E2EE-FS-Marker-v1`) derived from the identity keys so the server cannot forge
a higher marker without the keys. Honest limits: the marker does **not** help at
first contact (there is no prior v4; a malicious server can present v3 until the
first v4); the server can roll back its copy of the marker to an older genuine
value; a new device starts without the local marker; and a malicious server that
withholds the peer's prekey can silently force v3 until the first v4 message
arrives. The UI must show, per conversation, whether forward secrecy is on (a
trusted client indicator, not a claim that every message was v4).

**UI (proposed).** Per-conversation indicator: "forward secrecy on" when the
conversation is using v4 and the marker is at 4; "off" for v3 fallback; a visible
warning if a v3 message arrives after a v4; an explanation of the offline/grace
window and of which device can read history; and the existing group "no forward
secrecy" labelling stays.

**Multi-device note (prerequisite, not designed here).** SPK private keys are
generated and kept on the device only (wrapped under OS-level secure storage, never
uploaded, and subject to the same no-weak-fallback rule as local history). Because
they are local-only, one message to an account with several devices cannot be read
by all of them from a single v4 envelope. The proposal is per-device fan-out (one
v4 copy per recipient device, each to its own SPK) or an explicit product decision
that only the device holding the current SPK reads v4 mail. Either way the SPK being
local-only means the device model changes; this is one of the reasons B is large,
and it is not designed in this document. A full per-device session/ratchet model was
considered and rejected (see §2.5).

### 2.3 Option C — both

A and B together, **A first, B later**. Ordering and why:

- A is independent of B, touches no DM envelope, and closes T1 (and the dump half of
  T4) immediately. B is the large project with the new envelope, SPK lifecycle,
  local history, device transfer and recovery container entry 2.
- Doing A first means the auth scheme, identity wrapper, login, recovery and
  non-enumeration rules are settled under scheme 3 before B adds a signing key and a
  new recovery entry; otherwise B would have to carry the scheme-3 work and the
  container-entry work at once.
- If B is later dropped or deferred, A still stands on its own and the docs/UI can
  keep saying "no forward secrecy"; C is not a single indivisible launch.
- Cost and risk are the sum of A and B; B's device-transfer and external-review
  costs are the same as in B alone. C does not add group forward secrecy.

### 2.4 Option D — neither

Keep static-static DMs and sender-key groups, do not add a Secret Key, and say so
plainly in the docs and UI: no forward secrecy; a database dump plus a password guess
opens stored DM and group history; a later password leak opens old dumps; a
server-side key substitution at first contact is not prevented. D is the honest
"do nothing and label it" baseline. It fails the stated T1 target and leaves T4 open;
it is cheaper than everything else. The current "What is not protected" wording in
`docs/SECURITY_CLAIMS.md` already describes this state truthfully. If the owner
chooses D, the label should be repeated in the login/security UI rather than only in
docs.

### 2.5 Rejected alternatives

- **Archive RFC option (a), ephemeral-static per message, sender-side only.** The
  archived RFC (tag `docs-archive-2026-12`, file `docs/archive/PHASE3_RFC.md`) proposed
  adding an ephemeral public key for the sender's side only. The recipient's static
  identity key still decrypts every message ever sent to it, so a database dump plus
  password guess still reads received history; the sender keeps plaintext while it
  shows the message. It does not close T1/T4 and adds no recipient FS. Rejected as
  insufficient; B's three-term mix with a signed prekey is the replacement.
- **Archive RFC option (b), X3DH + Double Ratchet via libsignal.** This is a new
  session storage model (per-device sessions, ratchet state, skipped-key handling), a
  per-device fan-out and message model, a new library dependency, an external review
  and months of work. B gets the main FS property with the existing one-shot key
  derivation, no ratchet state and an additive envelope; the ratchet can be a later
  project if PCS is ever required. Rejected now.
- **Hash ratchet over group Sender Keys.** Today a KDM wraps the sender key under a
  key derived from the long-term identity keys; a database dump plus password guess
  unwraps every KDM addressed to the victim and defeats any ratchet built on top.
  Making it work would require re-wrapping KDMs to SPKs (i.e. B for groups), plus a
  fresh review of group key management; per-message FS is not needed to close T1
  because A already does that. Group forward secrecy is therefore not part of any
  option, and the group code is not re-audited by this document.
- **One-time prekeys in B.** Rejected for now; see the SPK lifecycle above. They add
  server inventory/consumption state without addressing the T1/T4 property.
- **"Delete after drain" SPK deletion.** Rejected; see above.
- **Storing the Secret Key on the server or deriving it from the Recovery Key.**
  Rejected: either makes the server or a Recovery Key holder able to derive the
  credential, defeating the point of an independent device-held secret. The Secret
  Key is never sent to the server and is not in the WRC1 container under A.

---

## 3. Cost and risk

| dimension | A — Secret Key | B — FS via rotating signed prekey | C — both |
|---|---|---|---|
| Threat result | T1 closes; T4 (dump half) closes; T2/T3/T5 limited or unchanged; no FS. | T1/T4 limited to v4 DMs; T2 limited for pinned peers; T3 little gain; groups/v3 unchanged; no clean break. | A closes T1/T4; B keeps v4 keys safe if identity leaks later; groups still no FS. |
| Wire / crypto change | Auth scheme 3, new KDF labels and a scheme-3 identity wrapper; DM v3 untouched; recovery re-wrap uses scheme 3. | v4 DM envelope + attachment meta; new `keyMaterial` with `prekeyId`/`ephemeralPublicKey`; 3DH HKDF; SPK signature; local-history encryption; marker. | Both, additive; A has no envelope change. |
| Server / schema change | No Secret Key storage; `auth_scheme` 3, KDF params and wrapper validation; login/registration/recovery/identity validation branches; no new secret table. | SPK public table + upload/lookup endpoints, signing-key public storage, v4 envelope shape check, optional marker sync; no private prekeys; new DM fan-out model if per-device. | A then B; both sets. |
| New primitives / review | Existing PBKDF2/HKDF/AES-GCM and safeStorage; light review recommended (not a new primitive). | Adds ECDSA P-256 or Ed25519 signatures (P-256 is already used for group sender signing), X25519 3DH (same primitive), local-history AEAD, marker MAC; **external review required** before implementation. | A light; B external review gates B. |
| New device / transfer | None: type Secret Key once (or QR); password + Secret Key restores the same identity and reads history as today. | **Large**: old v4 history needs encrypted device transfer; in-flight messages to the old SPK lost; no prekey-wrapping key. | B's cost; A adds only Secret Key entry. |
| UX burden | Secret Key shown once at signup; entry on a new device; recovery shows a new Secret Key; loss warning; no per-message change. | Per-conversation FS indicator, downgrade warning, offline/grace explanation, encrypted local history, device transfer, keyring-required for FS; multi-device fan-out choice. | Sum of A and B. |
| Failure modes | Lost Secret Key + lost Recovery Key = unrecoverable; lost Secret Key alone recoverable via existing stored device or Recovery Key; no keyring in bundled client = typed each login (no storage). | No keyring → FS/history disabled (no weak fallback); new device without transfer loses old v4 history; offline past SPK lifetime → v3 fallback or no v4 send; server withholding prekeys forces v3 until first v4; recovery from a pre-FS container loses signing key → peers re-TOFU. | Sum; plus the order dependency (A's scheme 3 should land before B's container entry 2 and recovery changes). |
| Rollback / exit | Clean break: scheme 3 only; reverting before deployment is a code revert; after deployment, returning to scheme 2 would need a credential reset (no migration in scope). | v3 fallback remains and v3 rows stay; stop sending v4 to roll back; local history and transfer work remain; old v4 rows cannot be downgraded. | A rollback as above; B additive rollback as above. |
| Relative size | Moderate; first (stage 13). | Large; separate project with external review and device-transfer design. | Moderate first + large second; do not interleave. |

Notes to the table:

- **External review budget** is a decision input, not a cost the code can settle: B
  introduces a new signed-prekey protocol, a new envelope and a local-history key;
  it should not ship without an independent review. A reuses the existing primitives
  and the existing safeStorage rule; an external review is useful but lighter.
- **No deployed users** is why A can be a clean break and why B can define v4
  alongside v3 without a migration of existing v3 rows (v3 rows are read as-is).
- **Groups**: no row adds group forward secrecy; A's T1 benefit covers group history
  only because the identity key is no longer reachable from a dump + password guess.
- **T5**: none of the options changes the web-client boundary; bundled-only scope is
  part of the decision, not a deliverable of A or B.

---

## 4. Recommendation (basis for the 2026-12-16 decision)

**Recommendation at the time (not the decision; the Decision section records what was
chosen) — Stage 13 = Option A (Secret Key); Option B (forward secrecy) = "not now",
not "no".**

1. Do **A now**: it closes the stated T1 target and the dump half of T4 in one
   place, with no DM envelope change, no new message key schedule and no device
   transfer; the loss and recovery consequences are bounded and can be stated in the
   UI.
2. Do **not start B now**: with local history retained, B adds little against T3;
   its main T1/T4 gain overlaps A's; and its largest costs (per-device SPK model and
   encrypted device transfer, external review, new envelope and recovery entry) are a
   project of their own.
3. **Revisit B when any of these return conditions is true**: (a) a
   disappearing-messages / no-retained-history feature is required; (b) the threat
   model expands to a server-side dump where the Secret Key is also exposed, or to
   an identity-key leak after old ciphertext was stored, where old messages must
   stay secret; (c) a device compromise must not reveal retained history (i.e. the
   product stops keeping local history); or (d) the owner accepts the device-transfer
   cost and an external review budget.
4. If the owner chooses **C**, follow the order A first, then B as a separate
   project once the return conditions or budget are met; do not make A wait for B.
   **D** is not recommended because it leaves T1 open; if chosen, label it honestly
   in the UI and docs.
5. **If B is chosen now**, its prerequisites are: the stable signing key and
   recovery container entry type 2 (with a re-save step for old containers), the
   local-history key and no-weak-fallback rule, the downgrade marker and its honest
   limits, the per-device SPK/fan-out decision and encrypted device transfer, and an
   external crypto review before implementation. None of this is part of stage 13
   under this recommendation.

---

## 5. Open questions for the owner (answered 2026-12-16)

These were the questions put to the owner. The answers are in the Decision section,
which governs where a proposed default differs. The defaults are kept for the record.

1. **Clients for the Secret Key: bundled-only or also web?**
   Default: **bundled-only** for the strong claim; if web must keep working, the web
   client types the Secret Key each session (never stored) and docs/UI state that it
   protects only against a passive database/backup disclosure, not against a
   malicious server (T5).
2. **Format and entropy of the Secret Key.**
   Default: **32 random bytes (256-bit) from the CSPRNG, shown once as Crockford
   base32 text with CRC-16** (the Recovery Key text format, a separate secret with
   its own labels); typed on a new device; never entered on or sent through the
   server. Alternative: 43-character base64url if shorter text is preferred;
   passphrases are not recommended. A client-side QR is an alternative only with an
   owner exception to roadmap rule 8 and a QR library (see §2.1 and the Appendix).
3. **What recovery does with the Secret Key.**
   Default: **regenerate a fresh Secret Key during recovery** — same identity
   re-wrapped under the new password and new Secret Key, old password and old Secret
   Key both invalidated, new Secret Key shown once and required to be saved,
   alongside the atomically replaced new Recovery Key. Alternatives: keep the old Secret
   Key (recovery then needs it, so it fails when the device is lost) or a manual
   re-setup step (more UI state for no benefit).
4. **FS (B): "not now" or "no"?**
   Default: **"not now"** with the return conditions in §4; alternative: **"no"**
   (remove B from the roadmap and keep the static-static/no-FS label indefinitely).
   If "not now", state whether B is re-decided at the next planning gate.
5. **External crypto review budget.**
   Default: **external review required before B is implemented**; A gets a light
   review (the primitives and safeStorage rules already exist) and does not block on
   an external budget. Alternatives: no external review (then B is not approved), or
   external review for both A and B.
6. **Auth scheme clean break for A.**
   Default: **yes — scheme 3 for all accounts, no scheme-1/2 migration** (no deployed
   users; avoids revealing account vintage through `/api/auth/kdf-params`). Alternative:
   dual-scheme support with a migration; more work and an enumeration edge to close.
7. **If B is ever chosen: multi-device SPK policy and device transfer.**
   Default: **per-device SPKs with per-device fan-out, plus an encrypted device
   transfer for old v4 history, shipped before B is enabled**; alternative: only the
   device holding the current SPK reads new v4 mail (a product change), with device
   transfer deferred — acceptable only if stated plainly to users.

---

## Appendix: older documents that disagree with the current code

These are recorded rather than silently fixed; none changes the decision. Two items
recorded in the 08 draft (`docs/RECOVERY_KEY_DESIGN.md` header / "What is still NOT
built", and `docs/FAKE_SALT_SECRET_DESIGN.md` §2) were corrected in 08b and are no
longer disagreements.

- The archived RFC (tag `docs-archive-2026-12`, file
  `docs/archive/PHASE3_RFC.md`) is a v2-era draft: its "where DMs are today" table
  and AAD description refer to v2 envelopes and line numbers, it proposes option (a)
  as an ephemeral public key in a future v3 without a `keyMaterial` slot, it
  describes remember-me as IndexedDB-only, and it predates the Recovery Key and the
  Secret Key question. The core fact it states — static-static DMs and no forward
  secrecy — is still true in the current tree, and its option (c) ("do nothing") is
  this document's D. Its file/line citations and option list are outdated. There is
  no `FS_ROADMAP.md` document in the tree or the archive; the roadmap is the source
  for the stage numbering used here.
- `docs/RECOVERY_KEY_DESIGN.md` records roadmap rule 8: the only QR in the product is
  the server-generated TOTP enrolment QR, and there is no client QR library. The
  analysis in §2.1 mentioned an optional client-side QR for Secret Key entry as an
  exception to that rule; **decision 4 keeps rule 8 unchanged and chooses typed entry
  only**, so there is no Secret Key QR. This is a design constraint, not a code
  disagreement.
- `docs/SECURITY_CLAIMS.md` "What is not protected" and "Threat-model boundary"
  remain accurate for this decision: per-message FS and post-compromise security are
  out of scope today, and the web client is server-supplied. The web client may type
  an existing Secret Key to log in (decision 5), with the honest database-dump-only
  label; that does not upgrade what server-supplied code can claim against its
  server.
