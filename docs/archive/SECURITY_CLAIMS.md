# What Wire's end-to-end encryption claims - and what it does not

Every sentence here is meant to be checkable: it cites a file:line or a test by
name. Tree: `wire-final-39` plus Item 3 (progressive DM media, commits C2a to
C5d, flag OFF), the P0 series (commits P0-1 to P0-5) and the DM key gate (branch
`fix/dm-key-gate`), on top of branch `security-hardening` at `9918b14`. If code and
this page disagree, the code is right and this page is a bug. Sections 2 and 3 are
unchanged except for the rows and bullets marked **(Item 3)**, **(P0)** and **(Key
gate)**; the old Windows-only rows in section 4 are kept, and the new Linux results
are added next to them.

## 1. Threat model in one paragraph

The server is a blind relay that is assumed to be an **active adversary**
against message confidentiality and integrity: it stores ciphertext, public
keys and a bcrypt hash of the auth key, and it can rewrite, replay, reorder,
drop and relabel anything it stores or relays. **Out of scope by design:**
metadata privacy, a compromised endpoint (device, browser profile, OS), a
hostile browser, and - fundamentally - **a server that serves modified client
JavaScript** (`docs/archive/e2ee-dm-hardening.md` 7.1): the web client is code the
server delivers, so nothing below holds against a server that changes it.

## 2. What is protected, per feature

| feature | protected against the server | how | tests |
|---|---|---|---|
| **DM text, v2** (peer at `dm_e2ee_min_version` >= 2) | confidentiality; reflection (a2b vs b2a); relabelling sender/recipient; re-pointing a reply; replay of a stored row under a new id (per device, windowed) | X25519 + HKDF-SHA-256 per direction (`public/js/crypto/messages/dm-v2.js:54-56`, `:233`), AES-256-GCM with AAD `dm-msg-v2` binding version, from, to, senderKeyFp, direction, iv, replyToId (`dm-v2.js:326`); replay store keyed on the iv (`dm-v2-wire.js:55`, `:61`) | `tests/dm-v2.test.mjs` "KAT: a2b AAD, key and ciphertext ...", "direction: a2b and b2a keys differ ...", "bound field: replyToId is bound ...", "rejected: a replayed IV is refused ..."; `tests/dm-v2-wire-browser-paths.test.mjs` + `e3. a stored row with recipientId rewritten is not readable`, `e4. changing the row reply_to_id breaks the AAD binding, so the row is not readable` |
| **DM text, v1** (peer at 1) | confidentiality only | one direction-blind key, **no AAD** (`docs/archive/e2ee-dm-hardening.md` 1) | - |
| **DM attachments** | file bytes: confidentiality (STREAM format); meta (name, mime, per-file key) and caption: v2 envelope with AAD label `dm-att-v2` for a peer at >= 2 | `public/js/crypto/messages/attachment-stream.js`; `dm-v2.js:725`; the server stores an opaque name, `application/octet-stream`, voice flag 0 and the ciphertext size (`services/dm.service.js:270-277`) | `tests/dm-v2-attachments-browser.test.mjs` a, e1-e7, e4b, f1, f1b, f2, f2b; `tests/acceptance-no-plaintext.test.mjs`; relabel/reply re-pointing: `tests/dm-v2-attachments-browser.test.mjs` + `e3. tamper: meta recipientId rewritten -> "Attachment unavailable" only`, `e4. tamper: row reply_to_id changed -> the WHOLE row renders "Unable to decrypt" (reply_to_id is in BOTH the meta and the caption AAD)` |
| **DM key continuity (Key gate)** | a key substituted AFTER first contact: nothing is encrypted to it (text, files, voice, captions), and an encrypted row sealed to it does not open under any path, including the conversation list and rows claiming to be our own, whichever key endpoint the server lies on; rows are HELD until the user acts; a key the server only listed at first contact cannot become current without the alarm; safety number to compare out of band; accepting a key does not mark it verified | encryption derives from the exact bytes one gate call evaluated (`resolveDmPeerKey` in `public/js/crypto/keys/peer-key-gate.js`); decryption chooses only from the pin (`getTrustedPeerKeys`, `pinnedPeerKeys` in `public/js/crypto/keys/peer-trust.js`); TOFU pin + archive per device (`public/js/crypto/keys/peer-trust.js:30`); key-change alarm (`public/js/chat/dm-key-trust.js`) | `tests/dm-key-gate.test.mjs`, `tests/peer-trust.test.mjs`, `tests/peer-trust-browser.test.mjs`, `tests/peer-pin-upgrade-browser.test.mjs` |
| **DM rows with nothing sealed (Key gate)** | a plaintext row, or a file with no sealed metadata, inserted on a conversation this device has seen encrypted: hidden in the thread, the conversation list and reply quotes, with no notification or sound, whatever id or position the row claims; a plaintext edit changes nothing on screen; where such a row is still shown it is marked "Not encrypted", and a system notification gets a fixed text instead of its words | the pin records the lowest row id that has opened (`noteEncryptedRow` in `public/js/crypto/keys/peer-trust.js`); the rule is `public/js/chat/dm-unencrypted.js`; the server refuses text that is not an envelope, so no honest server stores a new one (`DM_E2EE_TEXT_ENFORCED`, `controllers/dm.controller.js`) | `tests/dm-unencrypted-browser.test.mjs`, `tests/dm-unencrypted-row.test.mjs`, `tests/dm-unencrypted-notification.test.mjs`, `tests/dm-text-e2ee-server.test.mjs` |
| **Group messages** | confidentiality (Sender Keys); per-message sender authentication (signature over group, senderKeyId, counter, iv, ciphertext, replyToId, attachment slot); KDM AAD binds group/from/to/epoch/version | `public/js/crypto/groups/signing.js:93-104`; `docs/archive/GROUP_E2EE_MULTIDEVICE_DESIGN.md` 6 | `tests/groups/group-signing-adversarial.test.mjs` C4-1, C4-3, C4-4, C4-8 |
| **Group KDM key continuity** | a group member's identity key substituted after first contact is detected: the KDM is neither produced nor unwrapped under the new key, and the member is shown as "not receiving" until accepted | the group path consults the SAME TOFU pin as DMs (`public/js/crypto/keys/peer-key-gate.js` called from `keys/session.js`); self-KDMs use the local identity key, never a server fetch; distributions skip only a changed member and are re-wrapped after accept | `tests/groups/group-kdm-key-pinning.test.mjs`, `tests/groups/group-signing-ensure.test.mjs` E-1b |
| **Group attachments** | file bytes bound into the signature (iv, ciphertext hash, plaintext length); lazy download bounded by the SIGNED size; 20 MB auto-load budget per view; 2 concurrent downloads | `docs/archive/GROUP_ATTACHMENTS_E2EE.md`; `public/js/chat/group-attachments.js:609`, `:669`, `:758` | `tests/groups/group-attachment-browser.test.mjs` 1-11 |
| **Group voice messages** | voice flag travels ONLY inside the encrypted plaintext meta (`meta.file.voice === true`); the server stores `is_voice_message = 0` and neutral name/mime; the receiver honours the flag only when the decrypted mime is an allowlisted audio type (`audio/webm`/`audio/ogg`/`audio/mp4`), so a malicious member cannot make a non-audio file render as a voice note; reuses the group lazy-download + decrypt flow (whole file, no streaming); no new Service Worker routes; CSP `media-src 'self' blob:` allows blob: playback | `docs/archive/GROUP_ATTACHMENTS_E2EE.md` "3C-voice"; `public/js/chat/group-attachments.js` (`isGroupVoiceAttachment`, `buildGroupAttachmentPlaintext`, `parseGroupAttachmentPlaintext`) | `tests/groups/group-attachment-ui.test.mjs`, `tests/groups/group-attachment-hostile.test.mjs` (voice safety) |
| **Progressive DM audio/video (Item 3, flag OFF)** | the same properties as DM attachments (file bytes stay ciphertext on the server and on the wire); additionally: no key or plaintext in Cache Storage, IndexedDB, localStorage or sessionStorage after playback and after logout; a tampered ciphertext chunk is rejected by AES-GCM and the stream is dead; a stream dies on logout and cannot be read by another client | Service Worker route `/__wire_media_stream/<id>` (`public/sw.js:102` flag, `public/js/sw-media/stream-registry.js`, `media-ciphertext.js`); key and base IV live in worker memory only; per-client binding by `event.clientId`; `PURGE_CLIENT` on logout and on a real `pagehide` (`public/js/core/auth.js:122`, `public/js/media/lazy-e2ee-media.js:70`); only encrypted DM audio/video strictly larger than 8 MiB (`public/js/media/sw-stream-client.js:20`) | `tests/media/sw-stream-browser.test.mjs` tests 2, 5, 6, 8, 11 (flag-ON copy via `tests/helpers/sw-flag-on-copy.mjs`); the mutation checks in section 4; `tests/sw-flag-guard.test.mjs` fails if the flag is committed ON |
| **Sessions after a password change (P0)** | an old session token stops working when the password changes (HTTP 401; socket handshake refused) | `users.token_version` bumped on every password change; the token carries `tv`; checked in `middleware/authenticate.js:62` and `:127`, `middleware/mediaAuth.js:62` and `:207`, `config/socket.js:72`; tokens minted before the column existed count as version 0 (`utils/jwt.js:18`) | `tests/token-version.test.mjs`; live check in section 4 |
| **Example secrets (P0)** | a deployment still using a secret that is public (the values that shipped in `.env.example`) | the server exits at start when `JWT_SECRET` or `EMAIL_VERIFICATION_SECRET` is an example value or shorter than 32 characters; `EMAIL_VERIFICATION_SECRET` is mandatory in production (`config/constants.js:28`, `:33`, `:81`) | `tests/secrets-config.test.mjs`; live check in section 4 |
| **Client address and `ALLOWED_SUBNET` (P0)** | a client-supplied `X-Forwarded-For` choosing its own address; the Socket.IO handshake bypassing the subnet rule | `X-Forwarded-For` is trusted only when Express binds to `127.0.0.1` (`middleware/ipRestrict.js:95`, `server.js:56`); the same rule is applied to the socket handshake (`config/socket.js:41`, `middleware/ipRestrict.js:63`); generated Caddyfiles overwrite the header (`utils/tlsSetup.js:127`, `:142`) | `tests/ip-trust-proxy.test.mjs`, `tests/socket-subnet.test.mjs` |

| **Android APK self-update** | a build served under a version it does not belong to — cache staleness or a deploy race between `/api/apk/info` and `/api/apk/download` — is caught before install; the shipped build is verified to be signed by the app's own key (package id / version / certificate) | `public/js/core/appUpdate.js:234` re-hashes the downloaded APK with Web Crypto (the same `crypto.subtle` the group cipher uses) and refuses to install unless it equals the SHA-256 the server returns in `/api/apk/info` (`controllers/apk.controller.js:apkSha256`, cached by size + mtimeMs); the native `WireApkUpdatePlugin.verifyApk()` then checks package id / version / signing certificate — Android's same-sign update check | `tests/apk-integrity.test.mjs` |

**Feature state:** group attachment SENDING is off
(`GROUP_ATTACHMENTS_UI_ENABLED = false`,
`public/js/chat/group-attachments-flag.js:17`); receiving is on. Self-registered, admin-created, seeded and first-admin accounts all start at the
shared default `DM_E2EE_DEFAULT_MIN_VERSION` (default 2; env may set 1)
(`config/constants.js:7-18`, used at `services/auth.service.js:408`,
`database/seed.js:78`, `utils/setupWizard.js:673`,
`services/user.service.js:118`, `:322`); the column `DEFAULT 1`
(`database/migrations.js:42`) and the triggers (`database/migrations.js:169-182`)
are unchanged, and existing rows are not migrated (triggers only raise; no
backfill) - see the risk triage in tag `docs-archive-2026-12` (R5). First contact remains TOFU
regardless of the floor, and the APK shipping an old `public/` is only a
hypothesis (D13).

## 3. What is NOT protected

- **Metadata.** Who talks to whom and when, message and file sizes, reply
  structure, group membership, timestamps, IP addresses - all visible to the
  server (`docs/archive/e2ee-dm-hardening.md` 7.1). Push notifications additionally send
  the sender's username, the message id and the attachment class to Google FCM
  when push is configured (`services/push.service.js:179-193`).
- **(Android) A same-signed malicious APK from the origin server.** The SHA-256 only binds the advertised version to the served bytes: it catches a server or CDN that serves a different file than it advertised, but not one that serves matching bytes *and* a matching hash — the same origin produces both. Stopping a hostile origin requires the hash to be trusted out of band (pinned in a client build, or signed by a release key the developer alone holds). The debug key is the well-known Android debug keystore, so `verifyApk()`'s certificate check proves the APK was signed with the app's key, not that it is the *official* build — the same limitation for any server that can re-sign. The native plugin lives in the gitignored `android/` tree (`android/.../WireApkUpdatePlugin.java`, referenced from `public/js/core/appUpdate.js:218`), so this page confirms the contract from the client's own comment rather than the native source.
- **Forward secrecy and post-compromise security.** DMs are static-static; one
  compromised identity private key reads every DM of that account, past and
  future, until rotation (`PHASE3_RFC`, tag `docs-archive-2026-12`). Group Sender Keys give no PCS
  and no per-message FS (`docs/archive/GROUP_E2EE_MULTIDEVICE_DESIGN.md` 6).
- **First contact (TOFU).** The first key a client learns comes from the
  server; only an out-of-band safety-number comparison closes that. **(Key gate)**
  Until that comparison, a key the server listed as retired at first contact can
  still open rows, so it can forge one. Marking the contact verified drops those
  keys (`markPeerVerified`, `public/js/crypto/keys/peer-trust.js`). The cost: a row
  sealed to a genuinely retired key that this device only learned that way stops
  opening on this device. A pin saved by an older version is read by the same rule
  (`readStoredPin`), so those keys stop counting on a contact verified back then too.
  A mark within a second of the key being pinned is what the old accept button left,
  so it no longer counts as verified. That second is a judgement, not a proof: it
  assumes nobody compared 60 digits faster, and a real mark made that fast would have
  to be made again.
- **(Key gate) A row with nothing sealed that the rule cannot call new.** Nothing ties
  such a row to its sender, so the client hides it only when it cannot be history
  from before encryption (`public/js/chat/dm-unencrypted.js`). A server can still get
  one shown, with the "Not encrypted" mark, in two ways: on a contact this device has
  never seen a row open from, which includes a new device while the server withholds
  the encrypted rows or marks them all edited; or by claiming an id older than anything
  this device has seen open and serving the row above every sealed row in the page.
  The mark is the protection there. It says nothing about who wrote the row. The price
  of the rule: a real plaintext row newer than the oldest row seen open, which only a
  client from before encryption could have written, is hidden, as is real old plaintext
  after an edited row in the same page, and `DM_E2EE_TEXT_ENFORCED=false` makes the
  first case possible for new messages again. None of this reaches the Android app
  until it is rebuilt: `app-debug.apk` bundles its own older client.
- **(Key gate) What is not a message.** The rule covers text and files. Reactions and
  display names come from the server unsealed. With push configured, the text of an
  Android system notification is written by the server (`services/push.service.js`),
  so a hostile server can make it say anything.
- **(Key gate) v1 rows from a peer pinned at v2.** Still decrypted, with one toast
  per conversation per page load (`public/js/chat/dm.js`). v1 has no AAD, so a server
  can reflect or relabel one under the pinned key. It cannot forge a new one.
- **Key change before the user acts on the alarm.** A changed group member's
  KDM is skipped/held and the member is shown as "not receiving", but a server
  can still withhold the alarm itself, and first contact remains TOFU.
- **Deletion, omission, reordering, availability.** The server can drop or
  withhold any message; there is no gap detection.
- **Replay beyond the window.** Per device and FIFO: DM 2000 ivs per
  conversation x 50 conversations (`dm-v2-wire.js:55`, `:61`); group soft cap
  about 90,000 per Sender Key (`tests/groups/group-signing-adversarial.test.mjs`
  C4-2, "KNOWN, ACCEPTED LIMITATION"). Same-row rollback is not covered.
- **The account password.** The identity private key is stored on the server
  wrapped under a password-derived key (`database/tables/identity_keys.tabels.js:5-10`):
  password + that row = the identity.
- **A stolen browser profile with "remember me".** The auth token is in
  localStorage (`public/js/core/auth.js:81`) and the unlock key in IndexedDB
  (`public/js/crypto/keys/unlock-key-store.js:19`, written only when
  `rememberMe === true`, `auth.js:546`).
- **(Item 3) Progressive media is OFF.** `MEDIA_STREAM_ENABLED = false` in
  `public/sw.js:102`; nothing above about streaming applies to a deployment until
  the owner flips it, and flipping it also requires rebuilding
  `public/sw-manifest.js`. While a stream is playing, the key sits in Service
  Worker memory and decrypted audio/video is handed to the browser's media
  pipeline: a compromised endpoint reads it, as with any playback.
- **(Item 3) A 5 s token wait ends a stream for good** (`public/sw.js:103`); the
  page falls back once to the Blob path. A negative probe (worker did not answer
  within 1000 ms, `sw-stream-client.js:27`) is cached until `controllerchange`.
  Both are documented behaviour, not fixed. A concurrent-401 token race and a
  proactive token refresh on `visibilitychange` (RFC 9.7 item 5) are not
  implemented.
- **(P0) Already-connected sockets.** A password change refuses new handshakes
  and HTTP requests with the old token (`config/socket.js:72` runs at connect
  time); a socket that is already connected is not disconnected.
- **(P0) Secrets already in git history.** `.env` was committed in the past and
  the repository is public: refusing the example values stops a deployment from
  using them, it does not make them secret again. Rotating `JWT_SECRET` and
  `EMAIL_VERIFICATION_SECRET`, and restricting the Firebase key that ships in
  `app-debug.apk`, is operational work this repository cannot do. An existing
  Caddyfile is not rewritten; add `header_up X-Forwarded-For {remote_host}` by
  hand.
- **Deniability, traffic analysis, an attacker holding the database file** (the
  `dm_e2ee_min_version` ratchet triggers in `database/migrations.js:169` stop
  the app from lowering the floor, not someone editing the file).

## 4. Verification status

| what | ran on Linux with `@sparticuz/chromium` | ran only on Windows | never |
|---|---|---|---|
| Group attachment browser tests 1-10 | reviewer, wire-final-39: 1,2,4,5,6,7,8,9,10 pass, 3 flaky (fixed in 3.A, not yet re-run on Linux) | 1-11 green, `chrome-headless-shell` 155 (STEP 3F follow-up) | - |
| Group attachment browser test 11 (repaint) | - | green; RED with the pre-fix `group.js` | - |
| DM attachment browser file (18 tests) | reviewer: `c1` flaky (fixed in 3.B, not yet re-run on Linux) | 18/18 green, `chrome-headless-shell` 155 | - |
| Non-browser suite | not re-run on wire-final-39 by the reviewer | see the follow-up report for counts | - |
| **Item 3 and P0 (this tree, `9918b14`)** | owner's WSL2, Node 22.23.2, `@sparticuz/chromium` 153 (`HeadlessChrome/153.0.8010.0`): non-browser suite 996 tests, 980 pass, 0 fail, 3 skipped, 13 todo; browser suite in two halves, the only failures are the two known pre-existing tests `e3` and `e4` in `tests/dm-v2-wire-browser-paths.test.mjs`; `tests/media/sw-stream-browser.test.mjs` 11/11 in five solo runs; group attachment browser file 11/11 in ten runs (five on this tree, five on the tree before the C5d test files); `sw-manifest.js` version `a771fa2fb50e` and `sw-media-bundle.js` current; live server: example secret refused, old token 401 and new token 200 after a password change | - | - |
| Item 3 mutation checks (flag-ON temp copy, never the repository) | cloud container, Chromium 153, `cloud-logs/` of the C5d deliverable: skipping the GCM tag check is caught by test 5, logout without purge by test 6, Content-Range from ciphertext size by tests 3, 4 and 7, decrypted chunks cached by test 8, a registry that ignores the client binding by test 6 | - | not re-run on the owner's WSL |
| **DM key gate (this tree)** | - | Windows, Node 24.20 (not the pinned 22), `better-sqlite3` 12 in a throwaway copy, Chrome 157: non-browser suite 987 tests, 942 pass, 21 fail, 11 skipped, 13 todo; the same 21 fail on the tree before the change (14 are test files that cannot load on Node 24, where `navigator.locks` is read-only, and pass with a throwaway shim); browser files 100 pass, 3 fail, and the same 3 fail before the change (`tests/dm-csp-handlers-enforced-browser.test.mjs` Attach control, `tests/groups/group-e2e-browser.test.mjs` protocol timeout, `tests/credentials/f12-browser-login.test.mjs` "Add user"); 25 planted regressions, all caught by `tests/dm-key-gate.test.mjs`, `tests/peer-trust.test.mjs` and `tests/dm-key-trust-banner.test.mjs` | `tests/acceptance-xss-sweep-browser.test.mjs` (its fixture filename cannot exist on NTFS); Linux; Node 22 |
| **Unencrypted DM rows (this tree)** | - | Windows, Node 24.20 with a throwaway shim for `navigator.locks` (not the pinned 22), `better-sqlite3` 12 in a throwaway copy, Chrome 157: non-browser suite 1163 tests, 1132 pass, 7 fail, 11 skipped, 13 todo; the same 7 fail on the tree before the change (`tests/admin/admin-single-root.test.mjs`, `tests/credentials/f12-setup-seed.test.mjs`, `tests/crypto/sw-media-bundle.test.mjs` x2, `tests/escape-attr-js-string.test.mjs` x3); browser files 114 pass, 3 fail, and the same 3 fail before the change (the three in the row above); `tests/dm-unencrypted-browser.test.mjs` 14/14, and its first 11 attack and marking scenarios fail on the tree before the change with the forged content on screen, unmarked; 39 planted regressions, all caught | `tests/acceptance-xss-sweep-browser.test.mjs` (its fixture filename cannot exist on NTFS); Linux; Node 22; the Android app |
| **Pins saved by an older version (this tree)** | - | Windows, Node 24.20 with a throwaway shim for `navigator.locks` (not the pinned 22), `better-sqlite3` 12 in a throwaway copy, Chromium 156 (`chrome-headless-shell`): non-browser suite 1172 tests, 1141 pass, 7 fail, 11 skipped, 13 todo, and the same 7 fail before the change; browser files 119 pass, 2 fail, 8 skipped, and the same 2 fail before the change (`tests/dm-csp-handlers-enforced-browser.test.mjs` Attach control, `tests/credentials/f12-browser-login.test.mjs` "Add user"); `tests/groups/group-e2e-browser.test.mjs` passes on Chromium 156, though it times out on Chrome 157 in the rows above; `tests/peer-pin-upgrade-browser.test.mjs` 4/4, and on the tree before the change its forged row opens on a verified contact; 13 planted regressions, all caught. The old-format pins in these tests were written by hand to match the older code, not produced by running it | `tests/acceptance-xss-sweep-browser.test.mjs` (its fixture filename cannot exist on NTFS); Linux; Node 22; the Android app |
| Firefox, Safari, Android WebView, iOS | - | - | **never** |
| Electron client end to end | - | - | **never** (it loads the server, `electron-client/main.js:380`) |
| The APK (`app-debug.apk`) | - | - | **never** (it bundles an old `public/`; a client that speaks the new field verifies the served bytes' SHA-256 and the signing certificate at install time, but nothing here re-hashes the shipped bytes) |
| Progressive media with the flag ON in a real deployment | - | - | **never** (only the flag-ON temp copy in tests; no Safari, no Firefox, no Android WebView) |
| Server restart under a live stream, many concurrent streams, long media (> 12 MiB) | - | - | **never** (test files are about 10 MiB; the 16-chunk (1 MiB) cap is not exercised by the browser tests) |

> **Note (2026-12-07):** The `9918b14` row above is historical. At `3af02b7` the two `e3`/`e4` tests in `tests/dm-v2-wire-browser-paths.test.mjs` pass alone (14/14), so they are not known failures on the current tree.
