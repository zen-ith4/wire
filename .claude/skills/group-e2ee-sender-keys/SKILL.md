---
name: group-e2ee-sender-keys
description: Design, implement, review, audit or debug end-to-end encrypted GROUP chat using the Sender Keys model with pairwise-wrapped, AAD-bound Key Distribution Messages (KDMs) and per-message ECDSA signatures, as used in the Wire app (Node/Express + SQLite + Socket.IO server, browser Web Crypto client). Use whenever the user mentions group E2EE, sender keys, KDM, key rotation on member add/remove, multi-device group keys, AES-GCM nonce/counter reuse, message signing or sender authentication in groups, TOFU key pinning for group members, "waiting for encryption key" placeholders, "message could not be verified", or wants to add or security-audit encrypted groups in a messenger with a zero-knowledge server, even if they don't say "Sender Keys" explicitly.
---

# Group E2EE with Sender Keys (Wire model, protocol 2 + signatures)

A small design for encrypted group chat where the **server is a dumb relay** and never sees plaintext or key material. It reuses the existing 1:1 E2EE layer: pairwise X25519 identities already exist, so groups only add "distribute one symmetric key + one signing key per sender device".

Verified against the Wire repo (`zen-ith4/wire`, main at `998fa50`, 2026-11-24). **If code and this skill disagree, the code is right.** The repo's own `docs/archive/SECURITY_CLAIMS.md` and `docs/archive/GROUP_E2EE_MULTIDEVICE_DESIGN.md` (sections 6-7) are the authoritative claims; cite them.

Read this file first. Open references only when needed:
- `references/protocol.md` - exact wire formats, key schedule, AAD layouts, tables, endpoints, state machines.
- `references/pitfalls.md` - bugs that were actually hit, the regression tests that pin them, and the **audit checklist**. Read before changing anything in key ids, counters, mailbox, rotation, signing or trust.
- `references/implementation-map.md` - which file does what, plus the test map.

## Core idea in 8 lines

1. Every member **device** generates its own random 32-byte **root secret** and its own **ECDSA P-256 signing key pair** per group per epoch. Together they are one "Sender Key".
2. From the root, HKDF derives two independent subkeys: an AES-256-GCM `encKey` and an HMAC `idKey`. The root is never used directly.
3. The Sender Key is sent to every member (including the sender itself) as a **KDM**: `root(32) || signPub(65)` encrypted under the pairwise key for that recipient, with AAD binding group, sender, recipient, epoch and version.
4. The server stores KDMs as opaque `wrapped_key` strings in a per-recipient mailbox. It only checks membership and epoch.
5. A group message is encrypted **once** with `encKey` (AAD-bound), then **signed** with the device's signing key (encrypt-then-sign), and stored as a JSON envelope. Receivers look up the key by `senderKeyId`, **verify the signature first**, then decrypt.
6. Membership change (add OR remove) bumps `key_epoch`; every remaining member's client rotates: new Sender Key, new KDM fan-out to the *current* members.
7. Peer identity keys are TOFU-pinned and shared with DMs. A changed peer key is neither wrapped to nor unwrapped from until the user accepts it.
8. A missing key is an expected state (placeholder + drain + retry). An unverifiable message is a **permanent** state (static placeholder, never retried).

## Trust and threat model (state this honestly to users)

The server is assumed to be an **active adversary** against confidentiality and integrity of message content. Out of scope: metadata, a compromised endpoint, and a server that serves modified client JavaScript (the web client is code the server delivers).

**Gives:** message confidentiality from the server/DB; per-message sender authentication (a member holding another member's Sender Key cannot sign as them; attribution = owner of the *verified* key, which must equal the server's `sender_id`); KDM relabel resistance (AAD); cross-group replay resistance (group id and key id are signed and in the AAD); reply-target swap resistance (signed); replay-by-re-post resistance (per-device seen-set); removed member gets no key for new epochs; no history backfill for newcomers by design; change-of-identity-key alarm after first contact.

**Does NOT give:** metadata privacy; protection against deletion, omission or reordering (no gap detection); post-compromise security; per-message forward secrecy; protection against key substitution at *first contact* (TOFU; safety numbers close it only if compared out of band; group-member safety-number display is a separate item); a receive-side epoch/membership cut-off (a message validly signed by a removed member's *own old key* is attributed to her; the server is the membership gate); integrity of unsigned server columns (reactions, edits, names); availability.

## Non-negotiable rules (each one fixed a real bug or closes a documented attack)

**Keys and ids**
1. **senderKeyId is a PRF of the key AND commits to the signing public key.** Derive `idKey = HKDF(root, info "Wire-GroupKey-id-v2")`, then `id = hex(HMAC(idKey, encodeFields("group-sender-key-id-v2", groupId, ownerUserId, epoch, signPub)))`. Use length-prefixed fields, never `|` joins. Never derive the id from `(group, owner, epoch)` alone: two devices of one account would mint the same id for different keys and overwrite each other.
2. **Never use the root directly.** `encKey = HKDF(root, info "Wire-GroupKey-enc-v2")`. Enc and id subkeys are independent, so publishing the id reveals nothing about the AES key.
3. **Sending keys are device-local.** A key received via KDM (even your own self-KDM from another device) is stored `isMine=0`, decrypt/verify-only, and never obtains a private signing key. Only a key generated on this device may encrypt or sign. Otherwise two devices share a key with independent counters, which means (key, nonce) reuse, which breaks AES-GCM.
4. **Never overwrite an existing key under the same id.** Owner, group, epoch and `signPub` of a stored id are immutable (`SenderKeyConflictError`). On load, re-derive the id from the stored metadata and refuse a row that no longer matches.

**Nonces and replay**
5. **Nonce = 4 random bytes drawn per process (memory only, redrawn at unlock) + 8-byte big-endian counter.** The counter is reserved under a Web Lock and persisted *before* encrypting. The random prefix keeps nonces distinct even if a restored or cloned profile replays an old counter. The receiver cannot know the prefix: it reads the iv and only checks that the last 8 bytes equal the envelope counter. Attachments take a counter from the same sequence. Never use random 96-bit IVs for the whole nonce under a long-lived shared key.
6. **Replay seen-set** keyed by `(senderKeyId, full 12-byte nonce)`, claimed with a message reference (`msg:<id>`). Same ref again = same message, different ref = replay (reject). Claim **only after** the signature, owner and reply checks and AES-GCM authentication passed, so a forgery or a re-post cannot burn the genuine message's nonce. Cap per key (about 100k) with oldest-first soft eviction; document the window.

**Signing and verification**
7. **Sign every message** over canonical length-prefixed bytes with a domain label: `"wire-group-msg-sig/v1", groupId, senderKeyId, counter, iv, decoded ciphertext bytes (never base64), replyToId (text, or raw-empty for none), attachment slot`. ECDSA P-256 / SHA-256, raw 64-byte r||s. Sign the *decoded* bytes because base64 is not canonical, and re-encode base64 fields at the parse boundary: `atob()` accepts missing padding and embedded whitespace, so echoing the wire spelling gives one ciphertext several normalised forms.
8. **Verify BEFORE decrypting and BEFORE claiming the nonce.** Then check the server's claims, still before the claim: verified owner must equal the server's `sender_id`; a non-null server `reply_to_id` that differs from the signed one is a swap (a null server value with a signed target is allowed).
9. **Accept a signing public key only from a KDM that unwrapped under the pairwise key of the claimed sender.** The owner is that sender, never a field the server can relabel.
10. **Fail closed** on every structural problem: wrong lengths, point prefix not `0x04`, point not on the curve, bad reply id type, signature length. `verifyMessage` never throws; it returns false.
11. **Unverified is permanent.** Render a static placeholder built only from a CSS class (no interpolated data), never retry. Only "key not arrived" is retried. A structurally malformed envelope is dropped per message (typed errors: `MissingSenderKeyError` retriable, `UnverifiedMessageError` permanent, `ReplayedMessageError`, plain `Error` for malformed).
12. **Group attachments**: bind the file into the signature before ever enabling sending: slot = `SHA-256(iv || ciphertext) || plaintextLength(8-byte BE)`, 40 bytes. Receivers bound the download by the **signed** size. Wire ships sending off by default and the operator enables the composer controls with `GROUP_ATTACHMENTS_UI_ENABLED=true` in `.env` (reported by `GET /api/me`; the shipped client constant stays false, so no page code can turn it on) — receiving is always on; one test fails if any module other than the send module calls the encrypt function.

**KDM wrapping and distribution**
13. **KDM AAD**: `encodeFields("group-kdm-v2", groupId, fromUserId, toUserId, epoch, version)`. The senderKeyId is not in it (it is derived after unwrap; including it would be circular).
14. **Domain separation everywhere.** The DM directional schedule (labels unchanged since the v2 era: `Wire-E2EE-DM-v2-a2b` / `-b2a`, now carrying only the v3 envelope; the DM v1 envelope and its `Wire-E2EE-v1` session key are deleted); group KDM wrap `Wire-E2EE-Group-KDM-v2`; local at-rest wrap `Wire-E2EE-Group-SenderKeyWrap-v1`. Never derive two purposes from the same (secret, salt, info). Group KDM keys must not equal DM keys.
15. **Self-KDM**: the sender is just another recipient. No special-casing in the fan-out, so a second tab or device can decrypt your own messages. For your own user id, use the *local* identity public key, never the server's.
16. **Persist new keys only after the server confirmed the KDM batch (201)** (`deferPersist`, commit/discard). This replaces the old "delete the key if the POST fails": nothing is on disk until the POST succeeded, so a crash mid-POST leaves nothing half-distributed. If the process dies between 201 and persist, the next send mints another key (harmless: ids are per key).
17. **Drop a superseded own private signing key only after** the new key is durably stored, the POST returned 201, under the sender-key lock. Old rows keep root and public key so history still verifies.
18. **Ack only after the key is durably stored locally.** A KDM that fails to consume (malformed, legacy, unpinned peer) is left unacked and summarised in one console line per drain, not one per row.
19. **Cross-tab lock around "ensure key"** (`navigator.locks`, re-check inside the lock). Per-device mailbox receipts via a random per-browser-profile `device_id` (a cursor, not a credential; mandatory).

**Trust (TOFU)**
20. **Consult the TOFU pin on every KDM wrap/unwrap**, before any key is derived, through one gate (`peer-key-gate.js`), and derive from the exact bytes the gate evaluated (no second fetch). A peer whose key changed is skipped on send (shown "not receiving"), not allowed to fail the whole distribution; after the user accepts, force one rotation (`ensureSenderKeyForGroup(..., {force:true})`) so they get the current key. Group and DM share one pin store, so accepting in one accepts in both.
21. **Member-controlled strings reach the DOM only via `textContent`** (usernames in the key-trust banner, placeholders).

**Storage and server**
22. **Persist Sender Key material wrapped at rest**: IndexedDB holds AES-GCM ciphertext under a local wrap key (self-ECDH + HKDF, distinct info). The signing private key is also wrapped, with AAD `encodeFields("group-sig-priv-v1", senderKeyId, ownerUserId)`. Import CryptoKeys non-extractable (the signing key is generated extractable only to be exported once, wrapped, then re-imported non-extractable); zero raw buffers after use; clear all caches, the nonce prefix and the signing keys on identity lock/logout.
23. **Server validates inside one transaction** (`submitKdmBatchChecked`): sender is a current member, `epoch` equals the sender's current `key_epoch` (else 409 "Stale epoch"), every recipient is a current member, all-or-nothing. Drain only for groups the caller *currently* belongs to; on removal delete KDMs addressed to that user and evict their sockets from the group room.
24. **Gate stale clients explicitly**: endpoints that carry KDMs or ciphertext require `X-Wire-Group-Proto >= 2` and answer `426 {code:"update_required"}` otherwise; group management stays reachable so the old client can show the explanation.
25. **Bound the device registry**: validate `device_id` (`^[A-Za-z0-9_-]{8,64}$`), cap ids per user (evict least recently seen with its receipts), rate-limit new ids once past a grace count, TTL-prune. Otherwise one account can grow receipts without limit.
26. **Per-message error isolation** on bulk history decrypt: one junk row (any member can post arbitrary "ciphertext") must not drop the page. IndexedDB is per browser profile, not per account: filter key rows by `ownerUserId` and treat un-unwrappable rows as "no key".

## Lifecycle cheat-sheet

- **First send on a device** (no `isMine` row with a *usable signing key* for the group, or its epoch != my `key_epoch`): lock -> generate root + signing pair in memory -> derive id -> wrap per member incl. self (skipping pin-changed peers) -> `POST /groups/:id/kdms {epoch, recipients}` -> on 201 commit (persist, then drop superseded signing keys); on failure discard.
- **Receive KDM** (socket `group:kdm-delivered` is only a "you have mail" ping with no key material): `GET /groups/kdms?group_id&device_id` -> per row unwrap with the pairwise key of `from_user_id` and the KDM AAD -> check `root(32)||signPub(65)`, `0x04`, on-curve -> derive id (owner = `from_user_id`) -> store `isMine=0` -> POST ack with ids actually stored.
- **Receive message**: parse -> structural checks -> load bundle (none: waiting) -> verify signature -> owner == server sender, reply target agrees -> AES-GCM decrypt with AAD -> claim nonce -> render. Any permanent failure: static placeholder.
- **Add/remove/leave**: server bumps every remaining member's `key_epoch` and emits `group:membership-changed`. Clients still in the group run ensure-key (no-op if already at epoch). Removed client wipes local keys for that group.
- **Invite links (R6.9)**: join via an invite link is an ordinary membership change — direct mode adds the member immediately, approve mode waits for an admin, then both run the same `addMember` + epoch bump + `added` emit as a hand-added member. Key delivery to the newcomer is therefore automatic (every client rotates and re-wraps including them); the server never hands existing Sender Keys to anyone through a link. Link tokens are SHA-256-hashed, 43-char codes with guarded-UPDATE consumption, and invalid/expired/used-up/revoked links are one indistinguishable failure. Client half (`public/js/chat/invite-join.js`): `?invite=` is stripped from the address bar at boot (`captureInviteEntry`), parked in sessionStorage, and presented exactly once at `startApplication` end (`processPendingInvite`) — cleared on use so a refresh can't re-join through a spent token; logged-out visits leave the token parked until login. The management UI (`group-management.js`) renders only for elevated members and never calls elevated endpoints otherwise — client gating is UX, the server stays the authority. The raw code is shown once at create time only (a full panel refresh would eat the one-time box before it is copied, so creates refresh the list underneath, not the slot). Toasts assign `textContent`, so names go into them as plain text — never with an HTML wrapper. Acceptance: `tests/ui/group-invites.playwright.mjs` steps `approve` / `direct` / `invalid` / `desc` / `phone`.
- **Reconnect gap**: socket events are not replayed. On reconnect: drain KDMs, reload groups (fresh `key_epoch`), re-run ensure-key for open groups, retry placeholders, sync missed messages.
- **Message that arrives before its KDM**: "waiting for key" placeholder, background drain, `retryPlaceholders()` when something was consumed.
- **Attachments (flagged off for sending)**: encrypt with the same encKey and a fresh counter-derived nonce, bind iv + ciphertext hash + plaintext length into the signature, fetch lazily with a signed-size bound, 20 MB auto-load budget per view.
- **Mentions (R6.2)**: an optional `mentions` array of user ids rides the v:2 envelope and one conditionally-appended signed field (present only when non-empty — no mentions means byte-identical signed bytes, so old clients keep working on plain traffic). The mention list is authenticated by the signature; a receiver without the extension fails verification on mention messages and shows the unverified placeholder, never misrenders. The server never sees mention ids. Cap 32 distinct ids; refuse, never truncate. Design of record: `docs/GROUP_MENTIONS_DESIGN.md`; tests: `tests/groups/group-mentions.test.mjs`.

## Known limits to disclose, not hide

- Cost grows with device count (each device mints its own key and signing pair on every rotation).
- No history for new members.
- Old clients (no `X-Wire-Group-Proto`, or pre-signing) are refused with 426; pre-signing KDMs and messages are unusable and test groups must be recreated (no migration code).
- Replay window after seen-set eviction (about 90k messages by one key): a hostile *server* re-posting under the original `sender_id` is accepted once. Scheduled rotation would close it.
- No epoch/membership cut-off on receive (see above).
- TOFU first contact; the server can still withhold the key-change alarm itself.
- Receipts and device tables are pruned by TTL only; seen-set rows live as long as their key.
- Identity key is password-portable: login scheme 2 derives `master = PBKDF2-SHA256(password, salt, 600k)`, then `authKey` (sent to the server, bcrypt-hashed) and `wrapKey` (wraps the X25519 private key, stored server-side) via HKDF with distinct labels. The server never sees the password, but password + wrapped blob = identity, so password strength is the root of trust.
- A hostile role served by a hostile members API is untested.
- Disappearing messages (R6.3): expiry is stamped server-side at insert from the conversation timer — never in the envelope — and edits never re-stamp, so a client cannot claim an early or late expiry. The server never decrypts to delete: it removes ciphertext rows, reactions and files, emitting the EXISTING deletion events so clients without timer awareness converge. But a hostile server can *delay or refuse* deletion (availability is out of scope), and the mere fact that messages were scheduled to expire is metadata it can observe; server-side deletion is authoritative, client-side hiding is a convenience.

## When adapting to another stack

Keep the invariants, not the code: (a) key-derived ids that commit to the signing key, (b) device-local sending and signing keys, (c) durable monotonic nonce counters with mutual exclusion plus a random per-process prefix, (d) per-device mailbox cursors, (e) epoch bump on every membership change, (f) server treats key material as opaque but checks membership and epoch, (g) verify before decrypt and before claiming the nonce, (h) AAD on every wrap and every ciphertext, (i) one TOFU pin store consulted on every wrap. If porting beyond browsers, replace Web Locks/IndexedDB with an equivalent atomic counter store. If the user needs forward secrecy or post-compromise security, say Sender Keys alone don't give it and suggest MLS (RFC 9420) instead of patching this scheme.
