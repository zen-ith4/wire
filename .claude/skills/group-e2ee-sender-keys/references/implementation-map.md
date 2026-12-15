# Implementation map (Wire repo layout, main `998fa50`)

## Client crypto, `public/js/crypto/`
- `credentials.js` login scheme 2 (PBKDF2 600k -> HKDF authKey / wrapKey); `account-kdf.js` KDF params + downgrade pin; `identity.js`, `identity-service.js` password-wrapped X25519 identity, lock/unlock (lock clears wrap-key, sender-key, nonce-prefix and signing-key caches); `unlock-key-store.js` (remember-me unlock key); `identity-passphrase.js`.
- `keys/key-derivation.js` ECDH + HKDF and the info labels; `keys/session.js` pairwise session cache and `getOrCreateGroupKdmKey`; `keys/peer-keys.js` peer pubkey fetch; `keys/peer-trust.js` TOFU pins, safety numbers; `keys/peer-key-gate.js` the gate for DM and group.
- `groups/codec.js` base64, `zero()`, `encodeFields`; `groups/aead.js` AES-GCM over bytes with optional AAD.
- `groups/sender-key-id.js` key schedule (enc subkey, id subkey, id); `groups/signing.js` ECDSA primitive, signed-bytes encoder, attachment slot; `groups/sender-key.js` generate / store-received / load bundle / cache, `SenderKeyConflictError`, deferred persist.
- `groups/sender-key-store.js` IndexedDB (keys, counters, meta/device id, seen-set); `groups/local-wrap-key.js` at-rest wrap key; `groups/nonce-lock.js` Web-Lock counter + random prefix.
- `groups/message-crypto.js` nonce builder, AAD builders, encrypt+sign, verify+decrypt+claim, typed errors; `groups/kdm.js` wrap/unwrap/receive, KDM AAD; `groups/rotation.js` generate + fan-out.
- `messages/group-message-crypto.js` bridge to app singletons + REST: `ensureSenderKeyForGroup({force})`, `drainGroupKdms`, `getGroupDeviceId`, `forgetGroupKeys`, `encryptOutgoingGroupMessage`, `decryptIncomingGroupMessage(Detailed)`.
- `messages/attachment-crypto.js`, `attachment-stream.js`, `attachment-range.js` file crypto (group and DM); `messages/dm-v2.js`, `dm-v2-wire.js` DM envelope v2 (directional keys + AAD).

## UI orchestration
`public/js/chat/group.js` (`openGroup`, `ensureSenderKeyReady`, `decorateGroupMessages`, `drainAndRetry`, `onGroupDecorateError`, `unverifiedPlaceholder`, `handleGroupMembershipChanged`, `handleGroupKdmDelivered`, `handleGroupSocketConnected`); `chat/group-key-trust.js` banner; `chat/dm-key-trust.js` shared accept/verify; `chat/group-attachments.js` + `group-attachments-flag.js`; `core/api.js` sets `X-Wire-Group-Proto: 2`.

## Server
`routes/groups.routes.js`; `middleware/groupProtocol.js` (426 gate, `GROUP_PROTOCOL_MIN = 2`); `middleware/mediaAuth.js` (`groupAvatarMediaAuth`: Bearer session or `group-avatar`-scoped media token for `GET /api/groups/:groupId/avatar`); `controllers/groups.controller.js` (membership, `submitKdmBatchHandler`, drain, ack, device id resolution, messages, `getGroupAvatar` — members-only avatar read mirroring `me.controller.getAvatar`); `services/groups.service.js` (`addMember`, `removeMember`, `removeMemberWithSuccession`, `bumpEpochForRemainingMembers`); `services/groupKdm.service.js` (`submitKdmBatchChecked`, `getUndeliveredForUser`, `markDelivered`, `purgeKdmsForUser`, device registry `touchDevice` / `pruneStaleDevices` / `startDevicePruner`); `services/socket.service.js` (`group:*` emits, `socketsLeave`); `sockets/group.socket.js`; `database/tables/group*.js`, `identity_keys.tabels.js`.

## Docs (authoritative, in repo)
`docs/archive/SECURITY_CLAIMS.md` (what is and isn't claimed, with file:line and test names), `docs/archive/GROUP_E2EE_MULTIDEVICE_DESIGN.md` (multi-device fix + Phase C signing, sections 6-7), `docs/archive/GROUP_ATTACHMENTS_E2EE.md`, `docs/archive/e2ee-dm-hardening.md`. The flip checklist, DM v2 operator guide, risk triage and audit report removed in December 2026 are in tag `docs-archive-2026-12`.

## Tests (`tests/groups/`, run with real server + Socket.IO + headless browser actors)
`group-audit`, `group-multidevice`, `group-keys-contract`, `group-senderkeyid`, `group-roundtrip`, `group-robustness`, `group-first-send`; hardening `group-hardening-f1-crash`, `-f4-replay`, `-f5-removal-race`, `-f6-device-id`, `-f6-server-pruner`, `-f7-version-gate`, `-f9-web-locks`, `-f10-rollback`, `-wire`; signing `group-signing`, `-signing-keys`, `-signing-ensure`, `-signing-messages`, `-signing-ui`, `-signing-adversarial`, `-signing-adversarial-ui`; trust `group-kdm-key-pinning`, `group-kdm-recipient-scope`, `group-key-trust-ui`, `group-key-trust-browser`; attachments `group-attachment-*`; browser `group-e2e-browser`, `group-hostile-browser`; group settings `group-rename`, `group-avatar`; `lock-identity-clears-group-keys`. Plus `tests/acceptance-no-plaintext.test.mjs`. Helpers: `_browser-actor.mjs`, `_scenario.mjs`, `_test-server.mjs`, `_roundtrip-helpers.mjs`.

Layering rule worth copying: `groups/*` modules take an explicit `{privateKey, publicKey, userId}` identity and never import app singletons, so they unit-test without a browser app context; one bridge file adds singletons and REST. `keys/session.js` loads the gate lazily to keep the import graph acyclic.
