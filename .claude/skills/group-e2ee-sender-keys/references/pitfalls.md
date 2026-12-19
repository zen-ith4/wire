# Pitfalls that were really hit (and their regression tests)

Test files are in `tests/groups/` of the Wire repo. IDs (F-x, MD-x, C-x) come from the repo's audit docs.

## Core protocol and multi-device
| ID | Bug | Fix | Test |
|---|---|---|---|
| F-A | Added member could never read existing senders: nobody made a KDM for them | Bump epoch on ADD too; everyone rotates to the current list | group-audit F-A, group-keys-contract M-1 |
| F-C | One junk "ciphertext" from any member made the whole 50-message page vanish | Isolate decrypt failure per message on bulk fetch; rethrow only for live arrival | group-audit F-C |
| F-D | Placeholder stuck until reload; raw ciphertext sometimes shown | `retryPlaceholders()` after drain; never render the envelope | group-audit F-D |
| F-H | Another user signing in on the same browser profile picked up the previous user's keys | Filter by ownerUserId; unwrap failure == "no key" | group-audit F-H |
| F-I / MD-1,2 | Same (group,owner,epoch) id for two devices' different keys; recipients overwrote the earlier key | Key-derived id (now HKDF/HMAC committing to signPub), never overwrite an existing id | group-multidevice MD-1/2, group-keys-contract L-1, group-senderkeyid |
| G / MD-3 | Self-KDM stored as isMine, so 2 devices encrypted under one key with independent counters (keystream reuse) | Received keys always `isMine=0`; only own-generated keys with a signing key can send | group-audit G, MD-3 (recovers c1^c2 == p1^p2 from the DB) |
| MD-4 | First device's ack consumed KDMs for all devices of the account | Per-device receipts table | MD-4 |
| MD-5 | Two tabs both minted a first key | Web Lock around ensure-key, re-check inside the lock | MD-5 |
| MD-6 / F1 | Failed or crashed KDM POST left an undistributed "current" key | Persist only after the 201 (`deferPersist`, commit/discard) | group-hardening-f1-crash, MD-6 |
| F-S / R-6 | Socket gap lost messages and missed membership changes | On reconnect: drain, reload groups (epoch), ensure-key, retry placeholders, syncSince | group-audit F-S, group-robustness R-6 |
| R-3 / R-4 | Removed user still received typing events and could drain KDMs | Evict socket room; membership join in drain query; purge KDMs | group-robustness R-3/R-4 |
| K-2 | Unknown/malformed senderKeyId crashed decrypt | Typed `MissingSenderKeyError` for unknown, plain Error for malformed | group-keys-contract K-2 |

## Hardening series
| ID | Bug / attack | Fix | Test |
|---|---|---|---|
| F4 | Server (or member) re-posts stored ciphertext under a fresh message id | Seen-set keyed by `(senderKeyId, full nonce)`, claimed with `msg:<id>` after authentication; same id = same message, other id = `ReplayedMessageError` | group-hardening-f4-replay, group-f4-eviction-order |
| F5 | Removal landing between "check members" and "insert KDM" let a KDM through | Membership, epoch and recipients re-read inside the insert transaction; 409 on stale epoch | group-hardening-f5-removal-race |
| F6 | Unbounded distinct `device_id`s grew the receipts table and forced full-mailbox re-downloads | Validated id, per-user cap with LRU eviction, new-id rate limit past a grace count, TTL pruner | group-hardening-f6-device-id, -f6-server-pruner |
| F7 | Stale clients fetched v2 KDMs, failed to parse, showed endless "waiting for key" | `X-Wire-Group-Proto` header; server answers 426 `update_required` on KDM/ciphertext endpoints | group-hardening-f7-version-gate |
| F9 | Web Locks missing or misused -> two senders mint the same counter | Hard error when `navigator.locks` is unavailable; lock named by senderKeyId | group-hardening-f9-web-locks |
| F10 | Restored or cloned profile rolled the counter back -> identical nonces under the same key | 4-byte random per-process nonce prefix (memory only, never stored with the key); replay set keyed by the full nonce | group-hardening-f10-rollback |
| F2 | KDM wrap key identical to the DM session key | Own HKDF info `Wire-E2EE-Group-KDM-v2` | group-hardening-wire |
| F8 | Root key used directly and its id derived from the same material | Root -> independent HKDF enc/id subkeys | group-senderkeyid |
| F12 | Raw password sent to the server, which could then unwrap the identity | Scheme 3 only: PBKDF2 -> Secret Key slot mix -> HKDF authKey (sent) / wrapKey (kept); raw password login/registration refused; clean break (no scheme-1/2 migration) | tests/credentials |
| F13 | Server accepts a Secret Key state it cannot verify, or a client sends an extra key field on flag-off recovery | 13.2b flag-gated schema triggers/service CAS; forced `/complete` requires `new_secret_key:true` only for flag-1; flag-0 with the property present is 400 `secret_key_not_enabled`; zero-slot client omits the field; server treats the flag as client attestation and documents the debt | tests/secret-key-server, tests/secret-key-e2e |

## Signing and trust (Phase C, R1)
| Bug / attack | Fix | Test |
|---|---|---|
| Any holder of Alice's Sender Key could forge "from Alice" (attribution relied on the server's `sender_id`) | Per-key ECDSA signing pair; owner = verified key's owner; must equal server `sender_id` | group-signing, group-signing-adversarial |
| Claiming the nonce before the server's claims were checked let a re-post burn the genuine message's nonce | Order: verify -> owner/reply checks -> AES-GCM -> claim | group-signing-adversarial (C4) |
| Verifying with the key's own group instead of the arrival group let a cross-group replay pass | The arrival `groupId` is in the AAD and the signed bytes | group-signing-messages (C3) |
| Server relabelled a KDM (other group/epoch/recipient/sender) | KDM AAD binds group, from, to, epoch, version; unwrap uses the pairwise key of the claimed sender | group-signing-keys (C2) |
| A second KDM with the same root but a different signing key aliased an existing id | Id commits to signPub; owner/epoch/signPub of a stored id immutable (`SenderKeyConflictError`) | group-signing-keys (C2) |
| Reply target swapped by the server | `reply_to_id` is signed; server may only agree or drop it | group-signing-adversarial |
| Superseded signing key dropped before the new one was durable -> sends failed or were unsigned | Drop only after persist + 201, under the sender-key lock | group-signing-ensure, group-signing-keys |
| Signing private key lived extractable in memory / unwrapped storage | Generate extractable once, export PKCS#8, wrap with AAD, re-import non-extractable, zero buffers; cleared on lock | group-signing-keys, lock-identity-clears-group-keys |
| Group KDM keys derived from a server-supplied peer key with no pin (substitution after first contact) | One TOFU gate for DM and group; skip on send, refuse on receive, banner, forced rotation after accept; no cache lookup before the gate | group-kdm-key-pinning, group-key-trust-ui/-browser |
| Hostile username or placeholder text injected into the key-trust banner | `textContent` only, static placeholders from CSS classes | group-ui-security, group-signing-ui |
| A signature check ran only when the message happened to be rendered | Every render path (history, live, reply quote, search) goes through the same decorate/verify | group-signing-adversarial-ui |

Test-harness gotchas worth remembering: two accounts sharing one test IndexedDB clobber wrapped rows (use one storage per device); every connected device rotates on every membership event, so tests with several connected accounts must let rotations settle; the text of the "No Sender Key to send with yet" error is a test contract.

## Audit checklist (use for any group-E2EE code)

**Keys and nonces**
- Can any code path encrypt or sign with a key this device did not generate? (must be no)
- Is every (key, nonce) unique across tabs, restarts, crash-after-reserve and restored profiles? (counter persisted before encrypt, random per-process prefix; a skipped counter is fine, a reused one is fatal)
- Does the senderKeyId commit to the signing public key and derive from an independent subkey? Is it re-derived on load?
- Are root, enc, id, KDM-wrap, local-wrap and DM keys all under distinct HKDF infos (none a prefix of another)?

**Signing and receive order**
- Is the signature verified before decrypt and before the nonce is claimed? Is the signed byte string length-prefixed, domain-separated and over *decoded* ciphertext?
- Does the verified owner have to equal the server's `sender_id`? Is the signed reply target authoritative?
- Does every structural failure fail closed, and does "unverified" never retry while "no key" does?
- Is the arrival group id in both the AAD and the signed bytes?

**Distribution**
- Is the KDM AAD binding group, from, to, epoch and version? Is the signing public key accepted only from a KDM unwrapped under the claimed sender's pairwise key?
- Does add AND remove bump the epoch and trigger rotation? Does the server compare the posted epoch with the sender's current one inside the insert transaction?
- Is the key persisted only after the POST succeeded? Is ack strictly after durable local store?
- Does a removed user lose mailbox access, socket room and local keys?

**Trust**
- Is the TOFU pin consulted before every KDM key derivation (no cache bypass), from the exact bytes evaluated? Does a changed peer get skipped (not fatal) and re-wrapped after accept?
- Are safety numbers reachable for group members? (a documented gap in Wire; mention it)

**Server**
- Does anything on the server parse or log `wrapped_key` or `content`? (must be opaque)
- Is `device_id` validated, capped, rate-limited and pruned? Is the 426 version gate on every KDM/ciphertext route?
- Are DB size limits (`content <= 90000`) consistent between SQL CHECK, controller and client?

**Client hygiene**
- Does logout/lock clear in-memory CryptoKey caches, the wrap-key cache, the signing keys and the nonce prefix?
- Do member-controlled strings only reach the DOM via `textContent`? Are CSP and attribute escaping covered?
- Are blob URLs and decrypted attachment buffers released?

**Attachments**
- Is the file bound into the signature (iv, ciphertext hash, plaintext length) before sending is enabled? Is the download bounded by the *signed* size and the `Content-Length` checked against `att_len + 16`? Is a replayed blob a permanent failure?

**Operational (outside the crypto, but audit them)**
- Example secrets refused at start; `JWT_SECRET` and `EMAIL_VERIFICATION_SECRET` rotated if ever committed; `X-Forwarded-For` trusted only behind the loopback proxy; token version bump on password change; APK/Electron bundles are updated alongside `public/` (a stale bundle bypasses the 426 gate's intent only until the user updates).

## Testing approach used
Real server + real Socket.IO + headless browser actors (`_browser-actor.mjs`, `_scenario.mjs`) so tests cover IndexedDB, Web Locks and Web Crypto X25519/ECDSA for real, plus DB inspection (reading ciphertexts straight from SQLite) to prove no plaintext at rest and to demonstrate nonce reuse when it regresses. Browser tests need Linux Chromium (`@sparticuz/chromium`) or a system Chrome; Firefox runs are tracked in `docs/TEST_ENGINE_FIREFOX_*.md`.
