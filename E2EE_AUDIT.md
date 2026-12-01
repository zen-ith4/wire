# E2EE Audit — Wire v1.3.6

**Scope:** read-only audit of the end-to-end encryption core. No files were modified.
**Method:** read every crypto module under `public/js/crypto/`, the server-side crypto/auth layers, the design doc, and the pinning tests. Findings below are verified against source line numbers.

**Verdict:** The client-side crypto is *well-engineered and mostly correct*. Primitives are sound, key separation is real, and the fail-closed trust seam is genuinely trustworthy. The weaknesses that remain are almost all **design-level properties the project accepts** (no forward secrecy, TOFU-at-first-contact, bounded replay windows), not implementation slips. The single most important deployment risk is that **group E2EE ships disabled** (`GROUPS_ENABLED=false` by default) and the DM attachment file path is partially dead code.

---

## 1. Crypto primitives & key derivation — solid

| | |
|---|---|
| ECDH | X25519 |
| KDF | HKDF-SHA-256, `L = 256`, `salt = 32 zero bytes` |
| AEAD | AES-256-GCM, 12-byte nonce, 16-byte tag |
| Signature (groups) | ECDSA P-256 / SHA-256, 64-byte raw sig |
| Storage wrapping | WebCrypto import of non-extractable keys; identity key wrapped with a local wrap key |

All key material derives from X25519 + HKDF with **domain-separated** `info` strings, so keys never collide across contexts:

- `Wire-E2EE-v1` (DM v1)
- `Wire-E2EE-DM-v2-a2b` / `Wire-E2EE-DM-v2-b2a` (DM v2, directional)
- `Wire-E2EE-Group-KDM-v2` (KDM wrap)
- `Wire-GroupKey-enc-v2` / `Wire-GroupKey-id-v2` (group sender-key subkeys)

Verified distinct; none is a prefix of another (`tests/dm-v2.test.mjs`). `salt = 32 zero bytes` is **not a weakness**: the IKM is an X25519 output (uniformly distributed), and RFC 5869 §3.1 says salt only matters to boost low-entropy IKM. Domain separation is `info`'s job.

**Strength:** no hand-rolled crypto — everything goes through WebCrypto.

---

## 2. DM v2 envelope (messages/dm-v2.js, dm-v2-wire.js) — strong

**Directional keys.** Two AES-GCM keys per pair, derived from `directionLabel(from,to) = from < to ? 'a2b' : 'b2a'`. A ciphertext made for alice→bob can only be opened with the `a2b` key; a server that relabels `senderId`/`recipientId` to reflect it as bob→alice produces an AAD no one derives. Reflection is a cryptographic impossibility, not a policy.

**AAD binds:** `dm-msg-v2, version, fromUserId, toUserId, senderKeyFp (SHA-256 of sender pk), direction, iv, replyToId`. Order is positional and format-stable. Consequences:
- `senderKeyFp` in the AAD gives key-change detection for free — if the server swaps a peer's identity key, the derived key changes and the GCM tag fails.
- `iv` is bound, making it the right anti-replay key (see below).
- `version` is in the AAD → downgrade to v1 fails cryptographically (layer 3).

**`msgId` is intentionally NOT in the AAD.** The server assigns the real message id *after* the client encrypts, so binding it would cost a round trip. Instead the client mints a random 8-byte `msgId`. Not a global anti-replay guarantee — see §4.

**Replay protection is keyed on the AAD-bound `iv`, not on `msgId`** (dm-v2-wire.js `classifyDmV2Iv`). This is the correct choice: the server controls `msgId` (free to swap) but cannot change the `iv` without breaking decryption. Store is bounded — 2000 ivs per conversation, 50 conversations, FIFO eviction, per device.

**Downgrade prevention (3 layers, strongest last):**
1. Server floor `users.dm_e2ee_min_version` (default **2** for new accounts; triggers reject lowering it) — advisory, server can lie.
2. Client pin in `localStorage` (`wire.dm.v2.pins`, keyed `endpoint|ownId|peerId`) — sending v1 to a peer pinned at ≥2 throws `DmDowngradeRefusedError`; receiving v1 still decrypts but shows a one-time notice.
3. Key separation + version-in-AAD — the only layer with teeth, needs nothing from the server.

**Verified-binding for DM attachments (STEP 2A):** caption = v2 text envelope, attachment meta = v2 envelope under label `dm-att-v2` (only the AAD label differs, so a file can't be replayed as a message and vice-versa). `attachmentId` field dropped deliberately (it would repeat the `msgId` problem).

---

## 3. Trust model — TOFU, safety numbers, key-change alarm (keys/peer-trust.js, peer-key-gate.js)

**TOFU pins.** IndexedDB `wire-peer-trust`, keyed `(origin, ownUserId, peerId)`, never sent to the server. Every key the user has ever accepted is archived, not just the current one. `evaluatePeerKey` returns `first-contact` / `ok` / `reknown` / `changed`.

**Safety number.** `SHA-256('wire-safety-number-v1' || u32be(len) || keyA || u32be(len) || keyB)` over the two raw keys sorted bytewise (order-independent so both sides see the same value), shown as 60 decimal digits in 12 groups.

**Key-change alarm.** An unrecognised key blocks sending and *holds* messages rather than decrypting under the new key. Accepting releases held rows through the normal path (accept can't lose a message). Accept ≠ verify; `markPeerVerified` drops server-disclosed keys.

**The fail-closed gate is genuinely trustworthy** (`peer-key-gate.js`):
- Encrypt: `resolveDmPeerKey` fetches **once**, evaluates against the pin, and returns those exact bytes; the caller derives from the return value and fetches nothing. "A separate check followed by a separate fetch is not a race against a hostile server... it is a bypass."
- Decrypt: `getTrustedPeerKeys` chooses only from keys already in the pin; the server is asked only at first contact. A row sealed to a key the user didn't accept has no match and is refused.
- Own-KDM: the local identity public key is used and the server is never asked — a server substituting the account's own key couldn't read the Sender Key it distributes.

**Retired-key rule** (`mayTryRetiredKey`): a retired key may be tried only if its fingerprint is the pinned current key or is in `accepted`, or if there is no pin (first contact). This fixes two subtle regressions found by the test suite: (a) the pinned current key must stay usable after a peer rotates, and (b) first contact seeds the pin with the retired keys the server disclosed.

---

## 4. Credential / login scheme (account-kdf.js, credentials.js, utils/credentials.js) — strong

`master = PBKDF2-SHA-256(password, 16-byte salt, 600000 iters)` → `authKey = HKDF(master, "Wire-Auth-v1")` sent to the server; `wrapKey = HKDF(master, "Wire-Identity-Wrap-v1")` never leaves the browser. The server only ever receives `authKey`, treats it exactly like a bcrypt password, and cannot compute `wrapKey` (distinct HKDF `info` → independent outputs). This is the "server never sees the password" scheme and it is correctly implemented on both sides (server is a byte-identical Node twin; `tests/groups/group-hardening-f12` pins it).

Downgrade defense mirrors the auth-scheme pattern: a scheme-2 pin in `localStorage` (`wire.auth.scheme2.pins`); if a browser that already upgraded is asked for a raw password, `fetchPublicKdfParams` throws `DowngradeRefusedError`. The client also enforces a KDF floor at derivation time. Nonexistent usernames get a **deterministic fake salt** (only the server can compute it) so "unknown user" times like "known user".

---

## 5. Group E2EE (groups/*) — well-built, but disabled by default

Gated behind `GROUPS_ENABLED` (`config/constants.js:212`); the socket handler returns early and the route 404s when false. **In the default config group messages are not encrypted at all** — the crypto exists and is auditable but unreachable. When enabled:

**Sender keys.** Per-device per-group key; distributed pairwise via KDMs wrapped under the existing KDM session key (direction-blind, but the KDM AAD binds group/from/to/epoch, so reflection is caught). The 32-byte root is never used directly: `encKey`/`idKey` derived via HKDF with distinct infos; the public `senderKeyId` commits to the signing public key (a second KDM with a different signing key can't reuse the id).

**Deterministic nonces (the strongest part).** A sender key is shared across all tabs/sessions, so random IVs could collide. Instead nonces are `random4bytes(prefix) || counter`, where the counter is reserved under a **Web Lock** (`navigator.locks`, shared across same-origin tabs) and durably persisted *before* the lock releases. Encryption happens after reservation, so two tabs can't get the same counter. Prefix is redrawn on identity lock/unlock; decryption reads the prefix out of the ciphertext itself, so it's irrelevant to correctness. `acceptNonceOnce` keys the seen-set on the full 12-byte nonce and runs only *after* the GCM tag verifies, so a forgery can't burn a nonce.

**Per-message signing (Phase C).** Every group message is ECDSA-signed (P-256) with a key that exists only on the owning device, binding ciphertext + signature to the sender key id. `verifyMessage` fails closed (returns false on any malformed input, never throws into the thread). Attribution is the owner of the *verified* key, never the server's `sender_id`.

**Attachment verified binding (C1/C2/C4).** A group attachment is decrypted only when `SHA-256(iv||ct) == att_ct_hash`, the length is `len+16`, and the row's `attachment_iv` equals the signed iv — so a file can't be decrypted outside its signed message, or with tampered bytes.

---

## 6. Findings

### Severity: Design-level, accepted (documented honestly)

**F1 — No forward secrecy. (High, accepted)**
DM v1/v2 and group keys are static-static. A device seized today exposes the entire readable history, forever. The design doc (§9) recommends shipping (c) now and treating Double Ratchet as a separate project, honestly labeling "no forward secrecy." This is the single biggest remaining property gap; it's accepted rather than fixed.

**F2 — TOFU defeats an active server on first contact. (Medium, inherent)**
Without an out-of-band safety-number comparison, a malicious server that is first contact for a conversation is fully trusted. Safety numbers fix this *only* if two humans compare digits over a channel the server doesn't control. This is the stated threat-model ceiling, compounded by "the same server serves the JS" (§7.1 of the design doc) and XSS-in-origin. No client crypto closes this.

**F3 — Own-key rotation makes earlier own v2 rows unreadable. (Medium, accepted)**
Because v2 binds `senderKeyFp` and there is no escrow, rotating one's *own* identity key makes own history written under the old key undecryptable. Documented as not done.

**F4 — Group replay window has an eviction cost. (Low)**
The group seen-set is capped at 100 000 per key with *soft* pruning (attempted 1 in 64 claims, drops oldest ~10%). A hostile server can re-post an evicted nonce under a fresh message id and have it accepted once. Bounded; documented.

**F5 — DM replay store is per-device and windowed. (Low)**
FIFO at 2000/conversation, 50 conversations. A persistent hostile server can push entries out of the window. Bounded; documented.

### Severity: Implementation / configuration notes

**F6 — Group nonce prefix is memory-only with a 2⁻³² residual. (Low)**
`nonce-lock.js` F10: the 4-byte nonce prefix lives in memory only (a stored prefix would reproduce nonces on profile restore). Two processes that both reuse a counter value collide with probability 2⁻³² per pair. The counter itself is collision-free via the Web-Lock + durable persist; the prefix only matters on counter rollback. Acknowledged in code comments.

**F7 — KDM key is direction-blind. (Low, theoretical)**
A KDM's wrapping key is the direction-blind pairwise session key. A server could reflect a KDM row; the AAD stops the re-label and re-derivation yields an equivalent key, so impact is bounded. Fixing it (directional KDM keys) would invalidate every KDM ever sent — deliberately deferred.

**F8 — DM file-bytes path is partly dead / weaker than advertised.**
The live DM attachment flow uses the STREAM format + a per-file key inside the (v2-encrypted) meta, which binds the blob. But `attachment-crypto.js`'s own `encryptAttachmentForDm`/`decryptAttachmentForDm` are **dead code** (no importer) and use raw `AES-GCM` with **no AAD** — weaker than the live path. Documented as left in place.

**F9 — Server floor isn't proof against DB-file / DROP TRIGGER. (Low)**
The `dm_e2ee_min_version` triggers reject lowering on UPDATE/INSERT, but "the ratchet triggers do not protect against anyone holding the DB file or with DROP TRIGGER" (design doc). This is the same class of limitation as any DB-level policy; acceptable for an advisory floor but worth stating.

**F10 — Identity key at-rest protection is origin-scoped.**
The identity private key is wrapped with a local wrap key and stored as a non-extractable CryptoKey in IndexedDB. This protects at rest against disk-theft, but XSS in the origin compromises everything (including unwrapped keys). Documented; the real mitigation (pinned/native client) is out of scope.

---

## 7. Design-doc conformance

`docs/archive/e2ee-dm-hardening.md` is unusually self-auditing: sections 3.5 and 8.0 record the shipped state and explicitly supersede the Phase-0 text. The implementation matches the doc's claims:

- Directional keys + AAD layout implemented exactly (§3.1/3.3); the doc's "109 bytes" worst-case figure is corrected to 127 in the shipped code and pinned by a test.
- IV-as-replay-key, 3-layer downgrade, DM-att v2 envelope, retired-key rules all implemented as documented.
- Group crypto (sender keys, nonce-lock, signing, verified binding) matches `plan_prompt.md` / the group design docs.

One notable honesty check: the doc explicitly states what it does **not** defend (first-contact MITM, metadata, server-served-JS, forward secrecy) and the code does not silently claim any of those. The `DEVIATIONS FROM THE DESIGN DOC` block in `dm-v2.js` lists its own two departures rather than hiding them.

---

## 8. Overall assessment

The E2EE core is a high-quality, deliberately conservative implementation. Where it makes security-relevant choices, it **fails closed** and documents why (the peer-key gate, `verifyMessage`, the retired-key rule, nonce reservation order). Primitives are standard and correctly domain-separated; the directional-key + AAD + version-binding stack defeats the reachable server-side attacks (reflection, relabelling, downgrade on established conversations) cryptographically rather than by policy.

What's left is mostly the classic E2EE trade-off triangle, accepted honestly: **no forward secrecy**, **TOFU at first contact**, and **bounded replay windows**. The practical risks worth acting on are not cryptographic bugs but **configuration**: group E2EE ships disabled by default, and the DM attachment file path has dead/weaker code alongside the live one.

**If you want the highest-value next steps:** (1) decide on forward secrecy (honest "none" vs. a reviewed library), (2) flip `GROUPS_ENABLED` on and run the group suite against a real server (the author notes group E2EE has never been tested on a real server), and (3) remove or solidify the DM attachment dead code.
