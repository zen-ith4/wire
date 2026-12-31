# Protocol details (Wire group E2EE, protocol 2 + signatures)

Verified against `zen-ith4/wire` main `998fa50`. File paths are relative to the repo root.

## Field encoding (`public/js/crypto/groups/codec.js` `encodeFields`)
Used for every AAD, every HMAC input and every signed byte string. Each field is:
`1 type byte (0 = UTF-8 text, 1 = raw bytes) | 4-byte big-endian length | data`. Numbers are written as decimal text. No two different field lists can encode to the same bytes (unlike `a|b|c` joins).

## Primitives and domain labels
| Purpose | Construction | Label |
|---|---|---|
| Account login | `slot = 16 zero bytes` by default (13.2b ships the client service layer; 13.3b adds the login field that parses a typed key locally and threads the real 16-byte slot through 2FA/email verification to identity init; the web never stores it, and bundled may save it only after a full login); `master = HKDF-SHA256(salt=slot, IKM=PBKDF2-SHA256(password, 16-byte salt, 600000), info)`; `authKey = HKDF(master, salt=32 zero bytes, info)` | `Wire-KDF-Mix-v1`, `Wire-Auth-v3` |
| Identity wrap | `wrapKey = HKDF(master, salt=32 zero bytes, info)` wraps the X25519 private key (v3 wrapper, stored server-side) | `Wire-Identity-Wrap-v3` |
| DM directional (shared schedule) | X25519 ECDH -> HKDF-SHA256 (32 zero-byte salt) -> AES-256-GCM, non-extractable, one key per direction (lower id -> higher id = a2b); frozen since the v2 era, now carrying only v3 | `Wire-E2EE-DM-v2-a2b` / `-b2a` |
| DM v3 envelope | same directional key; AES-GCM with AAD = the v2 AAD fields plus canonical `keyMaterial` bytes; ciphertext payload starts `msgId(16) || revision(u32be) || flags(u8=0) || body` | `dm-msg-v3` / `dm-att-v3` |
| Group KDM wrap | same ECDH, own key | `Wire-E2EE-Group-KDM-v2` |
| Local at-rest wrap | ECDH(myPriv, myPub) -> HKDF | `Wire-E2EE-Group-SenderKeyWrap-v1` |
| Sender Key enc | `HKDF(root, salt=32 zeros, info)` -> AES-256-GCM, non-extractable | `Wire-GroupKey-enc-v2` |
| Sender Key id | `HKDF(root, salt=32 zeros, info)` -> HMAC-SHA256 key | `Wire-GroupKey-id-v2` |
| Message signature | ECDSA P-256 / SHA-256, raw r\|\|s (64 B), public key raw uncompressed (65 B, `0x04\|\|X\|\|Y`) | `wire-group-msg-sig/v1` |
| Recovery wrap (11.2) | `HKDF-SHA256(RecoveryKey32, 32-zero salt, info)` -> AES-256-GCM over the WRC1 container (identity PKCS#8 entry); client-only derive | `Wire-Recovery-Wrap-v1` |
| Recovery auth (11.2) | same HKDF, other info -> 32 B sent to server; stored only as SHA-256 hex | `Wire-Recovery-Auth-v1` |
| Recovery AAD (11.2) | `encodeFields("Wire-Recovery-Key-v1", version=1, userId, identityPublicKeyBytes)` | `Wire-Recovery-Key-v1` |

Since roadmap 12.2 every outgoing DM text, reply, edit, attachment metadata and caption is v3; since 12.3 v3 is the only DM envelope — v1/v2 are refused by client and server (old v2 rows render placeholders). All four HKDF infos for DM/group must stay pairwise distinct and none a prefix of another (`tests/dm-v3.test.mjs` — test `the four HKDF infos are distinct and none is a prefix of another`). The server never sees the password: only `authKey` is sent (bcrypt-hashed server-side). Login is scheme 3 only: there is no raw-password login/registration or scheme-1/2 migration path (raw-password registration is refused with `raw_password_rejected`, raw-password login gets 401), so a hostile server cannot downgrade the client to a raw-password login. Client policy: minimum password length 12.

Peer public keys come from the server but pass through the TOFU gate (see Trust). For the sender's own user id the local identity public key is used and the server is never asked.

## senderKeyId
`id = hex(HMAC-SHA256(idKey, encodeFields("group-sender-key-id-v2", groupId, ownerUserId, epoch, signPub)))`, where `idKey` is derived from the 32-byte root. It commits to the signing public key, so a second KDM carrying the same root with a different signing key yields a different id and can never alias or overwrite a stored key. Recipients compute it after unwrapping; nothing extra is transmitted. On load, the id is re-derived from the stored metadata; a row that no longer re-derives is kept decrypt/verify-incapable (`signKey: null`, permanently unverified), never used for sending. The legacy v1 id schemes (`SHA-256("group:owner:epoch")`, and the plain HMAC with `|`) are gone: pre-signing data is unusable and has no migration.

## Envelopes

**Group message** (`group_messages.content`, TEXT, CHECK length <= 90000, JSON):
```
{ "v":2, "alg":"AES-GCM", "senderKeyId":"<hex>", "counter":N,
  "iv":"<b64, 12 B>", "ciphertext":"<b64>", "reply_to_id": null | positive int,
  "sig":"<b64, 64 B>",
  // only when a file is attached (all three or none):
  "att_iv":"<b64, 12 B>", "att_ct_hash":"<b64, 32 B>", "att_len":"<decimal string>" }
```
- `iv = prefix(4 random bytes) || uint64_be(counter)`. Receiver requires `iv[4..12] == counter`, counter <= 2^53, and does not try to predict the prefix.
- AES-GCM AAD = `encodeFields("group-msg-v2", groupId, senderKeyId, counter, iv)`. Attachments use label `"group-att-v2"` (a message can never pass as a file or vice versa).
- Signed bytes = `encodeFields("wire-group-msg-sig/v1", groupId, senderKeyId, counter, iv, ciphertextBytes, replyToId-as-text-or-raw-empty, attachmentSlot)`. "No reply" is a raw empty field (type 1), a reply is decimal text (type 0), so they never collide. `ciphertextBytes` are the decoded bytes (never base64).
- Attachment slot = `SHA-256(attIv || fileCiphertext) || plaintextLength (8-byte BE)`, exactly 40 bytes; empty (0 bytes) when no file. `fileCiphertext` length must equal `plaintextLength + 16`.
- Envelope keys `att`, `attachment`, `attachments` are refused as `attachment-not-bound`.

**KDM** (`group_key_distributions.wrapped_key`, opaque to the server):
`{ "v":2, "alg":"AES-GCM", "iv":"<b64>", "ciphertext":"<b64>" }`
Plaintext = `root(32) || signPub(65)` = 97 bytes, AAD = `encodeFields("group-kdm-v2", groupId, fromUserId, toUserId, epoch, 2)`. A 32-byte plaintext is the pre-signing format (`LegacyKdmError`): never stored, never acked. Wrong length, first point byte != 0x04, or a point not on P-256 -> `KdmFormatError`. The KDM is decrypted with the pairwise key of the row's `from_user_id`, so a KDM that was not wrapped by that user fails before anything is parsed.

**Attachment file**: raw AES-GCM ciphertext bytes (not base64) under the Sender Key encKey with a counter-derived nonce stored as `attachment_iv`; message row has `attachment_path/name/size/mime/width/height/is_voice_message` but the real name/mime/voice flag travel only inside the encrypted/signed plaintext meta (the server stores neutral values and `is_voice_message = 0`). Sending is behind `GROUP_ATTACHMENTS_UI_ENABLED = false`.

## Client storage
IndexedDB `wire-group-crypto` (**version 4**): `sender-keys` (key `senderKeyId`; fields groupId, ownerUserId, epoch, isMine, `signPub` (b64), `wrappedKey{iv,ciphertext}`, `signKeyWrapped{iv,ciphertext}` only when `isMine=1`, `recipientList` (`[{userId, fingerprint}]`, sorted by userId, self included; absent on pre-15.1 rows), createdAt; indexes `by_group`, `by_group_mine`), `sender-key-counters` (`{senderKeyId, counter}`, not secret), `meta` (device id), `seen-counters` (replay set, id = senderKeyId + full nonce hex, index `bySenderKey`, soft cap 100,000 per key, pruned 1 in 64 claims, oldest first), and the 15.1 approval stores: `group-approvals-active` (key `['ownUserId','groupId','userId']`, index `by_owner_group`; fields `ownUserId`, `groupId`, `userId`, `fingerprint`, `approvedAt`, `source`) and `group-approval-history` (key `['ownUserId','groupId','userId','fingerprint']`, indexes `by_owner_group`, `by_owner_group_user`; fields `ownUserId`, `groupId`, `userId`, `fingerprint`, `firstApprovedAt`, `lastApprovedAt`, `removedAt`). Active records can be retired; history is separate and never rewritten by removal. Peer pins live in a separate DB `wire-peer-trust` / store `peer-pins`. The signing private key is wrapped with AAD `encodeFields("group-sig-priv-v1", senderKeyId, ownerUserId)` and restored only if it matches the stored public key (sign-and-verify probe).

## Server tables (SQLite)
- `group_members(group_id, user_id, role owner|admin|member, joined_at, role_changed_at, key_epoch DEFAULT 0, PK(group_id,user_id))`
- `group_key_distributions(id, group_id, from_user_id, to_user_id, wrapped_key, epoch, created_at)` + indexes `(to_user_id, group_id)` and `(group_id, epoch)`. (No `delivered_at` any more: delivery is per device.)
- `group_kdm_receipts(kdm_id, device_id, delivered_at, PK(kdm_id, device_id))`, FK cascade.
- `group_devices(user_id, device_id, created_at, last_seen_at, PK(user_id, device_id))` registry (cap default 20 ids/user, grace 5, 20 new/hour past grace, 90-day TTL; env `GROUP_DEVICE_CAP`, `_NEW_PER_HOUR`, `_GRACE`, `_TTL_DAYS`).
- `group_messages(id, group_id, sender_id, content, created_at, attachment_*, attachment_iv, is_voice_message, reply_to_id)`; `reply_to_id` has no FK so "original deleted" can render.
- `recovery_attempts(user_id PK, challenge_hash, challenge_method, challenge_expires_at_ms, email_challenge_id, ticket_hash, ticket_expires_at_ms, ticket_used_at_ms, recovery_auth_hash, created_at)` (11.3, in `database/credentialSchema.js`); one row per account mid-flow, stores SHA-256 hex of the challenge and of the ticket only, deleted on completion/account delete.
- `recovery_keys(user_id PK, version CHECK=1, iv, ciphertext, public_key, recovery_auth_hash, created_at)` (11.2, in `database/credentialSchema.js`); FK cascade; **atomically replaced** in the same transaction as recovery `/complete` and identity rotation (11.4; `public_key` moves to the new identity key on rotation under the adjusted `trg_recovery_keys_public_key_write_once` trigger); one row per user; stores only SHA-256(recoveryAuthKey) + the wrapped record — never the Recovery Key or wrap key.

## REST (`routes/groups.routes.js`)
Gated by `requireGroupProtocol` (`X-Wire-Group-Proto >= 2`, else `426 {code:"update_required", min_group_protocol}`): message list/send, `GET /limits`, group attachment upload/download, and all three KDM endpoints. Group management (create, members, rename, roles) is not gated.
- `POST /api/groups/:id/kdms` body `{epoch, recipients:[{user_id, wrapped_key}]}`: non-empty, string `wrapped_key` per recipient; **inside one transaction** the sender must be a current member (403), `epoch` must equal the sender's current `key_epoch` (409 `Stale epoch` + `current_epoch`), and every recipient must be a current member (400); all-or-nothing; then keyless `group:kdm-delivered` to those users. 201 `{count}`.
- `GET /api/groups/kdms?group_id=&device_id=`: undelivered rows for the caller, joined to *current* membership, per device via receipts. `device_id` is mandatory and must match `^[A-Za-z0-9_-]{8,64}$` (400 otherwise); a valid id is registered (429 + Retry-After when throttled).
- `POST /api/groups/kdms/ack {ids, device_id}` scoped to `to_user_id = caller`.
- Add member: owner/admin only; add at the group's current max epoch; if anyone was added -> `key_epoch + 1` for all; emit `group:membership-changed {type:'added', ...}`.
- Remove/leave: owner can't be removed by an admin; last owner can't leave while others remain (succession exists); delete member, purge their KDMs (`purgeKdmsForUser`), evict their sockets from `group:<id>` (`socketsLeave`); if none remain delete group; else bump epoch and emit to remaining + removed user.

Recovery enrolment (`routes/me.routes.js`, 11.2): `GET|PUT|DELETE /api/me/recovery-key` behind `authenticate` + `recoveryKeySettingsRateLimiter` (own namespace, 10/10min/user). PUT/DELETE re-prove the password and, when TOTP is enabled, a code via the shared `verifyTotpOrRecovery` guard (same lockout as disable-2FA). Enrolment is `(scheme 3, identity v3, no forced change)` only; the server stores SHA-256(recoveryAuthKey) + the wrapped record and never receives the key or wrap key. Recovery login (11.3/11.4) is the three unauthenticated endpoints `POST /api/auth/recovery/start|verify-2fa|complete` (own limiters, generic 401 for unknown user/no record/wrong key, TOTP preferred over email 2FA, one-use 30-minute ticket, completion CAS-replaces the recovery record with the required `new_recovery_key` in the same transaction and issues a normal session); identity is re-wrapped under the new password client-side, and the new Recovery Key is shown and re-typed before `/complete` (no post-recovery forced step). Identity rotation installs a `new_recovery_key` bound to the new public key in the same transaction when the account has a recovery record. **Secret Key (13.2b; 13.2c kill switch for new exposure only; 13.3b login surface; 13.3d forced recovery UI):** `SECRET_KEY_UPGRADE_ENABLED` (default `false`; parsed strictly, only unset/empty/exact `true`/exact `false` accepted, invalid values and near-miss names are fatal at startup) gates only `POST` (enable) and `PUT` (rotate) `/api/me/secret-key`, which are 404 while off. `DELETE /api/me/secret-key` (disable) is always mounted, and Secret Key login, kdf-params, recovery `/start`+`/complete`, identity rotation and sessions behave identically in both switch states, so existing accounts are never locked out. All three settings routes use own limiter 10/10min/user, refuse raw-password fields, verify TOTP before state checks, and enable/rotate CAS users on password_hash+flag and identity on public_key+old wrapper in one transaction with the event; `/complete` takes optional `new_secret_key` (account state 1 requires `true`, else 409 `secret_key_required` with ticket untouched; account state 0 with the property present is 400 `secret_key_not_enabled`; success rewrites credentials/recovery record and records `recovered` + `secret_key_recovery_reset`); `DELETE /api/me/recovery-key` is 409 `recovery_key_required` while the Secret Key is on and allowed after disable. The server cannot verify the new slot (client attestation); the client service (`secret-key-service.js`, tests only) does the local self-check/confirmation and forced retry. 13.3b ships the login surface (field, local parse before any request, slot threading, web warning/never-store label, bundled saved-key login); 13.3d renders the forced-new-Secret-Key recovery card only after the 409 (one-time key display with loss/web warning, 3-group retype, same pending Recovery Key/salt and new Secret Key on retry/restart, ambiguous/local-failure copy, web warning and zero web storage/Electron calls, bundled save-after-success or clear-old-on-refusal; pinned by `tests/recovery-secret-key-ui-browser.test.mjs`), while enable/rotate/disable/Settings, onboarding and web credential prompts remain 13.3c.

## Sockets (content events go to `user:<id>` rooms)
`group:new-message`, `group:message-deleted`, `group:reaction-update`, `group:membership-changed`, `group:kdm-delivered`, `group:updated`, plus ephemeral typing events in room `group:<id>`.

## Trust (TOFU) for group wraps
- `keys/peer-trust.js`: pins per peer in IndexedDB, safety numbers (`wire-safety-number-v1`), key-change detection, `markPeerVerified`.
- `keys/peer-trust.js` also exports `fingerprintPeerPublicKey(publicKeyB64)` = base64(SHA-256(raw 32-byte X25519 key)); the same fingerprint is pinned and stored in approvals/recipient lists.
- `keys/peer-key-gate.js`: the single seam between "the server says this is Bob's key" and "use it". `resolveGroupPeerKey(peerId, ownUserId, ownPublicKey)` returns the exact evaluated bytes; `GroupPeerKeyChangedError` for a changed key; a per-session map of changed peers for the UI.
- `keys/session.js` `getOrCreateGroupKdmKey` does **no cache lookup before the gate**; its cache is keyed by `(userId, publicKey)` so a rotation cannot be served a stale key.
- Send side, **gate off (PR A default)**: `distributeSenderKey` returns `{recipients, skipped}`; a changed peer is skipped, not fatal. Send side, **gate on (PR B)**: all-or-nothing — wrap only from gate-resolved peer keys, skip nothing; a changed or unapproved peer blocks the whole send (`GroupSendBlockedError`, see below). Receive side: a KDM from a changed peer is not unwrapped (left unacked). Storing the sender identity fingerprint used to unwrap each sender key, and the receive-side held/collapsed/removed classification, are PR B (not in PR A).
- UI `chat/group-key-trust.js`: banner with accept and safety-number buttons, `textContent` only. Accepting calls the same `acceptNewKey()` as DMs and triggers `ensureSenderKeyForGroup(..., {force:true})`.

## Membership approval gate (15.1; code present, **disabled in PR A**)
`GROUP_MEMBER_APPROVALS_ENFORCED = false` lives only in `groups/group-send-gate-config.js` (client build constant; no env, URL, storage or server switch). While off, the legacy path above is unchanged and no protection is claimed. While on:
- Under the sender-key ensure lock, `prepareGroupSendGate(identity, groupId)` fetches `GET /api/groups/:id/members` with `cache:'no-store'` (fresh roster + own `key_epoch`, never the caller's cached list/epoch), rejects malformed rosters and self absent (clearing active approvals for that owner/group), then reconciles active approvals with the present ids and checks every present non-self member. Missing/malformed active approval, changed key, unavailable key, roster failure or self absent all fail closed. Self is excluded from approvals and bound to the local identity key; no server fetch for self.
- Success yields `{ownEpoch, presentUserIds, recipientUserIds, recipientList, resolvedPeerKeys, selfFingerprint}`; `recipientList` is sorted by userId and carries id + fingerprint for every recipient including self.
- An own key is reused only when `mine.epoch === plan.ownEpoch`, `!force`, and `recipientListsEqual(mine.recipientList, plan.recipientList)`; otherwise it rotates at `plan.ownEpoch` using exactly `resolvedPeerKeys` (no skipped recipients). A legacy own key with no `recipientList` rotates once. Any failure discards the pending key; nothing is persisted or POSTed unless the gate passed (and a POST failure discards as before).
- `GroupSendBlockedError` carries `{groupId, reason, blocked}` (reasons listed in `group-send-blocked-error.js`). `ensureSenderKeyForGroup` throws it; `group.js` `ensureSenderKeyReady` rethrows it (and, while the constant is on, rethrows every ensure failure and does not silently return on missing membership/roster failure) so no caller encrypts or uploads.
- Accepting a changed key records an approval for that group only; active approval for a group/member is retired when the member is absent from the fresh roster (history keeps `removedAt`), so a re-add needs a fresh confirmation. PR B adds the confirmation UI, receive-side sender-fingerprint storage and classification, and flips the constant.

## Client state machine: ensureSenderKeyForGroup(groupId, memberIds, epoch, {force})
```
lock "wire-group-key-ensure:<userId>:<groupId>":
  mine = getMySenderKey(group)   // isMine=1, usable signing key, highest epoch
  [gate off, legacy] if mine && mine.epoch == epoch && !force: return false
  [gate off, legacy] pending = rotateSenderKey(identity, group, epoch, memberIds, {deferPersist:true})  // memberIds MUST include me
  [gate on] plan = prepareGroupSendGate(identity, group)  // fresh roster + approvals + resolved keys under lock
  [gate on] if mine && mine.epoch == plan.ownEpoch && !force && recipientListsEqual(mine.recipientList, plan.recipientList): return false
  [gate on] pending = rotateSenderKey(identity, group, plan.ownEpoch, plan.recipientUserIds, {deferPersist:true, resolvedPeerKeys: plan.resolvedPeerKeys})
  try POST /kdms {epoch, recipients}  catch -> pending.discard(); throw
  await pending.commit()   // persist new key, then drop superseded own signing keys
  return true
```
Counter reservation: `navigator.locks.request("sender-key:<id>", async()=>{c=read(id); write(id,c+1); return c})`; the random nonce prefix is memory-only and redrawn after every identity lock/unlock.

## Receive order (`decryptGroupMessageDetailed`)
1. Parse; version 2, alg, `senderKeyId`, counter and nonce shape (malformed -> plain Error, dropped per message).
2. Refuse unexpected attachment fields; need a 64-byte `sig`; `reply_to_id` null or positive int; `att_*` all-or-none.
3. Load bundle: none -> `MissingSenderKeyError` (the only retried state); unusable row -> `UnverifiedMessageError('key-unusable')`.
4. Verify signature (before decrypting, before claiming).
5. Owner of the verified key == server `sender_id` (`sender-mismatch`); server `reply_to_id` agrees with the signed one (`reply-mismatch`).
6. AES-GCM decrypt with AAD.
7. Claim `(senderKeyId, nonce)` with `msg:<id>`: `new`, `same`, or `conflict` -> `ReplayedMessageError`.
Reply quotes are built from the *signed* id, only from a server row that really is that message, and verified like any message.

Unverified reasons are a fixed enum: `no-signature`, `bad-reply-id`, `attachment-not-bound`, `key-unusable`, `bad-signature`, `sender-mismatch`, `reply-mismatch`.
