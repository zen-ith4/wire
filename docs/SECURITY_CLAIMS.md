# Wire Security Claims

These are the live, checkable security claims for this tree. The historical
document at `docs/archive/SECURITY_CLAIMS.md` is not maintained; if the two
disagree, the code and the named tests win.

Every citation is one line: a backticked file, an em dash, then either `symbol`
or `test` and the exact name in backticks. `tests/docs-claims.test.mjs` fails
when a cited file, symbol or test title no longer exists. There are no
line-range citations.

## Threat-model boundary: a malicious server supplies the web client

The web client (HTML, JavaScript and CSS) is served by the server it talks to.
A malicious server can therefore supply different client code — including code
that exfiltrates keys it should never have — and **this roadmap does not
prevent that**. The XSS work here removes injection through other users'
content (names, messages, filenames) when the served code runs as written;
it is not a defence against the server's own code. Only a client whose code
arrives out-of-band (the bundled Electron client, and a future separated
build) can make that stronger claim.

## DM text and attachments: relabelling and reply re-pointing

The server cannot relabel `senderId` / `recipientId` or re-point `reply_to_id`
without detection: both are bound into the v2 AAD.

- `public/js/crypto/messages/dm-v2.js` — symbol `dmMessageAad`
- `public/js/crypto/messages/dm-v2.js` — symbol `dmAttachmentAad`
- `tests/dm-v2.test.mjs` — test `bound field: replyToId is bound, so a server cannot re-point a reply`
- `tests/dm-v2-wire-browser-paths.test.mjs` — test `e3. a stored row with recipientId rewritten is not readable`
- `tests/dm-v2-wire-browser-paths.test.mjs` — test `e4. changing the row reply_to_id breaks the AAD binding, so the row is not readable`
- `tests/dm-v2-attachments-browser.test.mjs` — test `e3. tamper: meta recipientId rewritten -> "Attachment unavailable" only`
- `tests/dm-v2-attachments-browser.test.mjs` — test `e4. tamper: row reply_to_id changed -> the WHOLE row renders "Unable to decrypt" (reply_to_id is in BOTH the meta and the caption AAD)`

## DM text and attachments: a quoted reply opens the same live and after a reload

A v2 quoted row is opened with the QUOTED row's own `reply_to_id`. The REST reads
and the live socket row must carry that value identically, or a nested reply is
readable after a reload but shows "Unable to decrypt" when it arrives live.

- `services/dm.service.js` — symbol `shapeReplyTo`
- `controllers/dm.controller.js` — symbol `attachDmReplyToIds`
- `tests/dm-live-nested-reply-browser.test.mjs` — test `live: a reply to a reply opens over the socket exactly as it does after a REST reload`

## DM text and attachments: one ciphertext spelling

`validateDmV2Envelope` re-encodes the base64 fields it returns. `atob()` accepts
missing padding and embedded whitespace, so echoing the wire spelling would let
one ciphertext produce several different normalised envelopes. Unpadded or
whitespace-split input is accepted and normalised to canonical base64.

- `public/js/crypto/messages/dm-v2.js` — symbol `validateDmV2Envelope`
- `tests/dm-v2.test.mjs` — test `normalised: ciphertext is re-encoded to canonical base64`

## Deleted rows in the main database file

Every connection opened by `initDatabase` sets `secure_delete = ON`, so deleted
row content is zeroed in the main database file by a TRUNCATE checkpoint. This
is not whole-disk erasure: the WAL, the pre-migration backup, snapshots, the
filesystem journal and SSD remapping are outside that pragma. The limits are
recorded in `docs/PROD_CHECKS.md` §8.

- `config/database.js` — symbol `initDatabase`
- `tests/database/secure-delete-wal.test.mjs` — test `config: config/database.js opens connections with secure_delete = ON`
- `tests/database/secure-delete-wal.test.mjs` — test `secure_delete ON scrubs the deleted row after checkpoint; the OFF control still finds it`
- `tests/database/backup-permissions.test.mjs` — test `pre-dm-min-version-drop backup is 0600`
- `tests/database/backup-permissions.test.mjs` — test `backup file is never wider than 0600, even with the chmod fallback disabled`
- `tests/database/backup-permissions.test.mjs` — test `F12 pre-migration backup is created with mode 0600`

## Legacy DM envelope v1: refused end to end

The v1 DM envelope had no AAD, so a server could reflect or relabel a row and it
still decrypted. It is deleted: the server refuses a v1-shaped text envelope on
send and edit with 400 `DM_V1_REJECTED`, refuses v1 attachment metadata and
captions, and the browser renders a stored v1 row only as the fixed
`Unable to decrypt` placeholder.

- `controllers/dm.controller.js` — symbol `dmV1Rejected`
- `controllers/dm.controller.js` — symbol `isDmV2EnvelopeShape`
- `public/js/crypto/messages/message-crypto.js` — symbol `decryptDmTextV2`
- `tests/dm-v1-refusal.test.mjs` — test `send: a v1-shaped envelope is refused with 400 DM_V1_REJECTED and nothing is stored`
- `tests/dm-v1-refusal.test.mjs` — test `edit: a v1-shaped envelope is refused with 400 DM_V1_REJECTED and the row is unchanged`
- `tests/dm-v1-row-browser.test.mjs` — test `a v1 row inserted straight into the database renders only the fixed placeholder`
- `database/migrations.js` — symbol `dropDmE2eeMinVersionColumn`
- `database/backup.js` — symbol `backupBeforeDmMinVersionDrop`
- `tests/database/dm-min-version-drop.test.mjs` — test `(c) previous-schema database: backup first, then column and triggers dropped, rows intact`
- `tests/database/dm-min-version-drop.test.mjs` — test `(g) backup only when the drop will run: skipped boots create none, the drop boot creates one fresh backup`

## Group messages: sender authentication and KDM binding

A group message is signed over the group, sender key id, counter, IV,
ciphertext, reply target and attachment slot. A KDM is AAD-bound to the group,
sender, recipient, epoch and version.

- `public/js/crypto/groups/signing.js` — symbol `signMessage`
- `public/js/crypto/groups/signing.js` — symbol `verifyMessage`
- `public/js/crypto/groups/kdm.js` — symbol `kdmAad`
- `tests/groups/group-signing-adversarial.test.mjs` — test `C4-1: a forged, relabelled, re-pointed or re-posted message never burns a nonce: claims happen only after verification AND the server's claims`
- `tests/groups/group-signing-adversarial.test.mjs` — test `C4-3: the server swaps, reorders, duplicates or relabels KDM rows: ownership follows the pairwise unwrap, never the row's claims`
- `tests/groups/group-signing-adversarial.test.mjs` — test `C4-8: a valid signed envelope replayed into another group the same sender belongs to, or into one he does not belong to, fails (groupId and senderKeyId are signed) and claims nothing`

## Group notifications: announce only verified messages

A group message produces a system notification (web, Electron or the
received sound) only after this device has decrypted and signature-verified
the envelope. A server that stores or replays a tampered envelope cannot make
a client announce words it will never show, and a message this device cannot
decrypt is never announced. Notification payloads carry the minimum metadata
needed to render and route the click — conversation id, sender id/name, a
bounded preview — and never message bodies beyond the preview, key material or
tokens. Dedupe keys are prefixed per message table, so a DM and a group
message sharing an autoincrement id each notify.

- `public/js/chat/group.js` — symbol `maybeNotifyForClosedGroup`
- `public/js/notifications/notification-manager.js` — symbol `maybeNotifyGroup`
- `tests/groups/group-notify-browser.test.mjs` — test `a message for a group with no open thread notifies bob after decrypt-verify`
- `tests/group-notifications.test.mjs` — test `a dm and a group message sharing an id both notify (prefixed dedupe keys)`
- `tests/groups/group-notify-browser.test.mjs` — test `the sender never notifies about their own echoed messages`

## Per-conversation mute: a preference, never message content — mirrored server-side from R2.3

Muting a conversation is a preference, not message content: the store
holds only conversation keys, expiry timestamps (or 'forever') and a
per-entry update time, scoped to one server origin AND one user. Since
R2.3 that store is mirrored server-side (the conversation_mutes table,
synced via /api/me/conversation-mutes on every local change and pulled
at login), so the push path can skip a member who muted a conversation
even while their app is backgrounded or killed. Neither the local store
nor the mirror ever holds message content. Group pushes carry only
server-visible metadata — sender name, a generic category preview,
group id — never ciphertext, which the server cannot read anyway.

- `public/js/chat/mute.js` — symbol `syncMutesFromServer`
- `services/conversationMutes.service.js` — symbol `isConversationMuted`
- `services/push.service.js` — symbol `sendGroupPush`
- `tests/chat-mute.test.mjs` — test `the store is scoped to server origin AND user`
- `tests/groups/group-mute-browser.test.mjs` — test `muting a group silences its notifications and marks the row; unmuting restores both`
- `tests/groups/group-mute-sync.test.mjs` — test `a local mute mirrors to the server and a fresh device picks it up on login (R2.3)`
- `tests/conversation-mutes.test.mjs` — test `expiry is evaluated on read, never by a timer`

## Drafts: plaintext in memory only, wiped at logout (R3.1)

An unsent draft IS message content, so R3.1 keeps it in memory only:
`chat/drafts.js` is a `Map` keyed `dm:<peer>` / `group:<id>`, never
written to localStorage, IndexedDB or anything else at rest, and
cleared on `wire:logout`. A page reload therefore loses drafts by
design — persistence across reloads is deferred to R6.4, which will
need a sealed-at-rest design before any draft reaches disk. Nothing
renders a draft: dm.js/group.js read values from the store and hand
them to the composer, so the only path from a draft to the DOM is the
composer that will send it.

- `public/js/chat/drafts.js` — symbol `clearAllDrafts`
- `tests/chat-drafts.test.mjs` — test `wire:logout wipes the store`

## Forwarding: a label inside the ciphertext, re-encrypted per recipient (R3.3)

A forwarded copy is a normal new message: `chat/forward.js` decrypts
the source text once on the sender's device, then re-encrypts it for
each target through the same paths a composer send uses — DM v2
envelopes behind the key gate (`assertCanSendTo`), group messages
under a fresh Sender Key wrap for the current epoch. No envelope field
is added and no wire format changes, so an older client receives a
forward exactly as it receives any message.

The "Forwarded" label is part of the encrypted content — a fixed
leading marker (`chat/forward-marker.js`) — not envelope metadata:
only the sender can set it, the server cannot add or strip it, and it
asserts nothing about authenticity (anyone can type the marker text).
It is presentation, never provenance. A recipient with no identity key
gets the R0.2 explanation instead of a generic failure.

- `public/js/chat/forward-marker.js` — symbols `FORWARD_MARKER`, `splitForwardedText`
- `public/js/chat/forward.js` — symbol `forwardOne`
- `tests/groups/group-forward.test.mjs` — test `a group text forwarded to a DM arrives decrypted, labelled, marker-stripped`
- `tests/chat-forward.test.mjs` — test `a recipient without a key gets the R0.2 explanation, not a generic failure`

## Search indexes decrypted text only, on the device (R3.4)

In-conversation search (`chat/search.js`) matches against the
decrypted in-memory cache of the open thread. The module makes no
network calls: the query and every matched text stay on the device,
and no server-side search endpoint or persistent index exists —
persistence is deferred to R6.4, which will need a sealed-at-rest
design first (the same rule drafts follow).

Ciphertext never becomes searchable. Undecryptable and placeholder
rows are filtered out of the provider's row list before matching, so
a row the device cannot read contributes neither a match nor a count
(`searchableGroupMessages` in `chat/group.js`, `searchableDmMessages`
in `chat/dm.js`).

The forwarded marker (R3.3) is stripped before indexing, so search
matches exactly the text the bubble shows; the "Forwarded" label is
presentation outside the searchable bodies. The conversation title
reaches the bar only through `escapeHtml` and an attribute, never as
markup. Matching wraps text nodes — message HTML is never rewritten —
and clearing the query unwinds every highlight back to the original
DOM.

- `public/js/chat/search.js` — symbols `registerThreadSearch`, `openThreadSearch`, `searchBarHtml`
- `public/js/chat/group.js` — symbol `searchableGroupMessages`
- `public/js/chat/dm.js` — symbol `searchableDmMessages`
- `tests/chat-search.test.mjs` — test `the conversation title only ever lands in an attribute, never as markup`
- `tests/chat-search.test.mjs` — test `empty query unwinds every highlight and restores the text`
- `tests/groups/group-search.test.mjs` — test `a forwarded copy is indexed by the text it shows, not by its marker`
- `tests/groups/group-search.test.mjs` — test `the DM search provider indexes stripped text too (via a forwarded DM)`

## Blocking a user (R4.1)

Blocking is one-directional server state (`blocks`, one row per
blocker/blocked pair) that refuses DM sends and hides the blocked
person from discovery — it never reveals itself as a block.

A send into a block is answered with the byte-identical `404`
`'User not found'` the send already gives for an unknown or
deactivated recipient, in both the text and the attachment path, and
the check runs before the encryption check and before any row is
written. The picker (`/api/share/users` via `listUsersExcept`)
excludes BOTH directions — people the viewer blocked AND people who
blocked the viewer — so neither side can tell from the list whether
they were blocked. The socket layer is a second wall: a DM envelope
for a blocked recipient's room is never emitted (the sender's own
echo still is).

Group chats deliberately do not consult the table: per-recipient
filtering would break the shared group-key model, so a blocked
person's GROUP messages are still stored and delivered, and are
hidden on the blocker's device only — cached (unblocking restores
them) but never drawn, never announced, never notified, and never
indexed by search. The UI says this wherever a block is made.

- `database/tables/blocks.tabels.js` — symbol `blocks`
- `services/block.service.js` — symbols `isBlocked`, `blockUser`, `unblockUser`, `listBlocks`, `listBlockedBy`
- `controllers/dm.controller.js` — symbols `sendMessage`, `sendMessageWithAttachment`
- `services/socket.service.js` — symbol `emitNewDirectMessage`
- `services/user.service.js` — symbol `listUsersExcept`
- `public/js/core/blocks.js` — symbols `loadBlocks`, `isBlocked`
- `public/js/chat/thread.js` — symbols `isHiddenMessage`, `repaint`
- `tests/blocks.test.mjs` — test `the real DM send controller refuses a blocked recipient with the same generic 404 a missing account gets — and writes no row`
- `tests/blocks.test.mjs` — test `the directory/picker excludes both directions of a block — neither side can discover who blocked whom`
- `tests/blocks.test.mjs` — test `the socket delivery guard hands a blocked recipient nothing — not the event, not the push path’s caller`
- `tests/client-blocks.test.mjs` — test `a live message from a blocked sender is cached but never drawn and never announced`
- `tests/client-blocks.test.mjs` — test `unblocking repaints the hidden rows back — the cache kept them`
- `tests/groups/group-block.test.mjs` — test `a DM send into a block is refused with the exact 404 an unknown account gets — and stores nothing`
- `tests/groups/group-block.test.mjs` — test `the directory/picker hides both directions of a block — and unblocking brings the pair back`
- `tests/groups/group-block.test.mjs` — test `a block made on this device hides the other’s group messages here — the server still delivers them, and unblocking restores them`

## Reports to the admin (R4.2)

A report is the reporter's reason plus the reporter's OWN optional
text and nothing else (decision D4): the `reports` table carries no
message content, attachment reference or message metadata column, so
there is nothing for an endpoint to leak. The admin view is gated
behind the same `authenticate, adminOnly` wall as the rest of the
admin surface, and the user-facing surface is one endpoint —
`POST /api/reports`, rate-limited per user — which never lists,
acknowledges or echoes anything back about existing reports. The
reported user is never told a report exists: no socket event and no
endpoint answers "have I been reported".

Dismissing a report deletes it and records the dismissal in the admin
audit log without copying any of the reporter's text, and an
age-based sweep (REPORT_RETENTION_DAYS — 30 days — after filing, run
at boot and repeated daily) removes the report itself, so the data
has a known expiry instead of accumulating.

- `database/tables/reports.tabels.js` — symbol `reports`
- `services/report.service.js` — symbols `createReport`, `listReports`, `dismissReport`, `sweepExpiredReports`
- `controllers/reports.controller.js` — symbol `reportHandler`
- `routes/admin.routes.js` — symbols `listAdminReportsHandler`, `dismissAdminReportHandler`
- `public/js/chat/report-user.js` — symbol `openReportUserDialog`
- `tests/reports.test.mjs` — test `a report is stored with the reason and the reporter’s own text — nothing else`
- `tests/reports.test.mjs` — test `dismissal deletes the report and records it in the audit log in one transaction`
- `tests/client-report-dialog.test.mjs` — test `submitting posts the reason and the reporter’s trimmed text — nothing else`
- `tests/groups/group-report.test.mjs` — test `a report is stored as reason + reporter text only — and only admins can read the list`
- `tests/groups/group-report.test.mjs` — test `the server refuses self-reports, unknown reasons, missing targets and oversized text`

## Group KDM key continuity (TOFU)

A group member's identity key substituted after first contact is detected: the
KDM is neither wrapped to nor unwrapped under the new key until the user
accepts it. Group and DM paths share one pin store.

- `public/js/crypto/keys/peer-key-gate.js` — symbol `resolveDmPeerKey`
- `public/js/crypto/groups/kdm.js` — symbol `unwrapKdm`
- `tests/groups/group-kdm-key-pinning.test.mjs` — test `a changed key is refused and recorded; the derived-key cache cannot hide it`
- `tests/groups/group-kdm-key-pinning.test.mjs` — test `receive holds a KDM from a changed peer before unwrapping or storing anything`

## Group avatars: readable only by current members

`GET /api/groups/:groupId/avatar` serves a group's avatar only to an
authenticated member of that group. `groupAvatarMediaAuth` authenticates the
caller (session Bearer, or a short-lived media token scoped to `group-avatar`
plus that group id; a user-avatar token is bound to `avatar` plus a user id and
is refused), and `getGroupAvatar` re-checks `group_members` on every request
before any filesystem access, so a non-member or a removed member gets 403 and
no bytes. The stored `avatar_path` is an opaque server-generated filename,
never derived from the request.

- `middleware/mediaAuth.js` — symbol `groupAvatarMediaAuth`
- `controllers/groups.controller.js` — symbol `getGroupAvatar`
- `tests/groups/group-avatar.test.mjs` — test `non-member: GET /api/groups/:groupId/avatar is refused with 403 and the bytes are not served`
- `tests/groups/group-avatar.test.mjs` — test `removed member: access is refused immediately after removal`
- `tests/groups/group-avatar.test.mjs` — test `media tokens are scoped to group-avatar: a user-avatar token is rejected and a group-avatar token is members-only`
- `tests/groups/group-avatar.test.mjs` — test `unauthenticated: GET /api/groups/:groupId/avatar is refused with 401`

## Verifying a peer can make older DM rows unreadable on this device

Retired peer keys the server listed at first contact are pinned flagged
`viaFirstContact` so pre-rotation history stays readable — but they were
never checked by the user, only taken on the server's word. Verifying the
peer therefore drops them: a server-planted key in that list must not be
able to forge "old" messages on a contact the user believes is verified.
The cost is explicit: DM rows sealed to a dropped key stop opening on this
device (`Unable to decrypt`). The verify panel warns before the mark when
the pin carries such keys — with the count, and a cancel that leaves the
pin untouched — and shows nothing when there are none. Trust semantics are
unchanged by the warning: verification still drops the keys, and the
verified key remains the only one that counts for sending and safety
numbers.

- `public/js/crypto/keys/peer-trust.js` — symbol `countFirstContactKeys`
- `public/js/crypto/keys/peer-trust.js` — symbol `markPeerVerified`
- `public/js/chat/dm-key-trust.js` — symbol `renderVerifyView`
- `tests/dm-key-gate.test.mjs` — test `old pin, really verified: a key the server listed at first contact opens nothing`
- `tests/dm-verify-button.test.mjs` — test `verify warning: N>0 warns first, cancel leaves the pin byte-identical`
- `tests/dm-verify-button.test.mjs` — test `verify warning: "Verify anyway" marks, drops the first-contact keys, current key verified`
- `tests/peer-trust.test.mjs` — test `countFirstContactKeys: a verified pin counts zero (the keys are already dropped)`

## Unencrypted rows on a conversation that has been encrypted

A plaintext row, or a file with no sealed metadata, is hidden in the thread, the
conversation list and reply quotes when it cannot be history from before
encryption. Where it is still shown it is marked "Not encrypted".

- `public/js/chat/dm-unencrypted.js` — symbol `isUnencryptedDmRow`
- `public/js/chat/dm-unencrypted.js` — symbol `mayShowUnencryptedRow`
- `tests/dm-unencrypted-browser.test.mjs` — test `a. a forged row on a contact with encrypted history: hidden in the thread and the list`
- `tests/dm-unencrypted-browser.test.mjs` — test `i. history from before encryption stays readable, marked, even on a joined row`

## Sessions after a password change

A password change bumps `users.token_version`; tokens from the old version are
rejected on HTTP and on the socket handshake.

- `middleware/authenticate.js` — symbol `authenticate`
- `middleware/authenticate.js` — symbol `verifySessionToken`
- `services/user.service.js` — symbol `changeCredentialsV2`
- `tests/token-version.test.mjs` — test `after a bump, tokens from the old version are rejected on all three paths`

Decision (2026-12-12): **Option B — token stays in localStorage for now; revisit after Trusted Types (09.4).** No cookie migration in roadmap 09.

## Socket.IO CORS: the bundled origin is an origin allowance, not authentication

`allowedSocketOrigins()` always includes `wire-bundled://app` and adds
`CLIENT_URL` when set. This is CORS, not an authentication bypass: the
handshake still requires a valid session token.

- `config/socket.js` — symbol `BUNDLED_APP_ORIGIN`
- `config/socket.js` — symbol `allowedSocketOrigins`
- `config/socket.js` — symbol `verifySessionToken`
- `tests/socket-cors-bundled.test.mjs` — test `T1: CLIENT_URL unset — polling GET with Origin wire-bundled://app gets ACAO`
- `tests/socket-cors-bundled.test.mjs` — test `T3: hostile origins get no Access-Control-Allow-Origin`
- `tests/socket-cors-bundled.test.mjs` — test `T4: authenticated polling-only connects with a valid session token`

## Public domain mode: ipRestrict cannot be the only gate

In production, `ALLOWED_SUBNET === '0.0.0.0/0'` or `'::/0'` is a fatal startup
error. A public-facing server therefore cannot use ipRestrict as an allow-all
subnet gate; the effective gate is session-token authentication plus rate
limiting.

- `config/constants.js` — symbol `wildcardSubnet`
- `middleware/authenticate.js` — symbol `authenticate`
- `tests/constants-production-guards.test.mjs` — test `production refuses ALLOWED_SUBNET=0.0.0.0/0 at startup`
- `tests/constants-production-guards.test.mjs` — test `production refuses ALLOWED_SUBNET=::/0 at startup`
- `tests/constants-production-guards.test.mjs` — test `production starts with a restricted ALLOWED_SUBNET`

## credentialMigration does not bump token_version

The legacy-to-scheme-2 credential migration never touches `users.token_version`.
The reachable bump is `changeCredentialsV2`. There is no other exported
password-hash writer that bypasses identity re-wrapping: roadmap 11-pre-A
removed the dead `updatePassword` helper (it hashed a raw password and
bumped `token_version` without re-wrapping the identity — wiring it up
would have bricked scheme-2 E2EE), and a guard test pins the remaining
writers (`createAdmin`, `createUser`, `changeCredentialsV2`) as the only
exported ones.

- `services/credentialMigration.service.js` — symbol `migrateCredentials`
- `services/user.service.js` — symbol `changeCredentialsV2`
- `tests/password-writer-guard.test.mjs` — test `guard: updatePassword is gone from services/user.service.js`
- `tests/password-writer-guard.test.mjs` — test `guard: the only exported password_hash writers are createAdmin, createUser, changeCredentialsV2`
- `tests/credentials/f12-server-legacy.test.mjs` — test `migration leaves token_version unchanged and the pre-migration session token still valid`

## Fake salts: independent secret, never the JWT secret

Fake salts for unknown/inactive usernames are HMAC-SHA256 under the independent
`KDF_FAKE_SALT_SECRET` with the `wire-fake-kdf-salt-v1|` domain label — never
derived from `JWT_SECRET`, so rotating `JWT_SECRET` cannot change a fake salt
and thereby distinguish real accounts from fake ones. The secret is fatal at
startup in every mode when missing, a placeholder/example, shorter than the
shared minimum, or equal to `JWT_SECRET`; it must not be rotated. Real stored
salts are untouched by all of this.

- `utils/credentials.js` — symbol `fakeKdfSalt`
- `utils/envSecrets.js` — symbol `SECRET_KEYS`
- `utils/envSecrets.js` — symbol `prepareFirstRunSecrets`
- `config/constants.js` — symbol `getKdfFakeSaltSecret`
- `tests/fake-salt-secret.test.mjs` — test `fake salt: stable for a fixed KDF_FAKE_SALT_SECRET, independent of JWT_SECRET`
- `tests/fake-salt-secret.test.mjs` — test `fakeKdfSalt never reads JWT_SECRET (static guard)`
- `tests/fake-salt-secret.test.mjs` — test `pre-flight on a completed setup without the key: generates once, persists, logs once, mode not widened`

## XSS: one escaper, inventoried sinks, a sweep whose signal is proven

Every user-controlled string that reaches `innerHTML` goes through the one
escaper (`escapeHtml` in `public/js/core/utils.js`: `& < > " ' \``), in text
and in quoted attributes alike; there is no second escaper in the web client
(the Electron connect renderer carries a byte-identical copy, pinned by
test). Every HTML sink in `public/js`, the service workers and
`electron-client` is inventoried in `docs/XSS_SINK_INVENTORY.md` and guarded
by `tests/xss-sink-guard.test.mjs`. The browser sweep runs its server in
explicit Report-Only mode and includes a control proving a planted
unescaped payload really executes there — so a clean sweep is signal, not
CSP silently hiding an escaping bug. (This says nothing about a malicious
server's own code; see the threat-model boundary above.)

- `public/js/core/utils.js` — symbol `escapeHtml`
- `tests/escape-html.test.mjs` — test `escapeHtml: hostile corpus round-trips in a double-quoted attribute with no extra attributes`
- `tests/escape-html.test.mjs` — test `escapeHtml: hostile corpus round-trips in text context and creates no elements/handlers`
- `tests/xss-sink-guard.test.mjs` — test `xss sink guard: every HTML sink is allowlisted by file + function + kind + count`
- `tests/xss-sink-guard.test.mjs` — test `xss sink guard: emptyState icon slot only ever receives ICONS.* or the passthrough icon`
- `tests/acceptance-xss-sweep-browser.test.mjs` — test `control: the signal can fire here — Report-Only headers observed and a planted unescaped payload executes`
- `tests/acceptance-xss-sweep-browser.test.mjs` — test `xss sweep: nothing executes and nothing is injected in any view of any page`

## Server clock: expiries survive a dead RTC / no NTP

Every server-side expiry (JWTs, email/2FA codes, migration tickets, share
links, rate-limit windows, device pruning, the legacy-login SQL cutoff) runs
on the effective clock in `utils/clock.js`:
`max(raw, last_seen anchor + monotonic elapsed)`, persisted throttled to the
`server_clock` table and never moved backwards except by the audited admin
CLI reset. A backwards wall-clock jump therefore cannot revive anything
expired, a forwards jump only expires things sooner, and a boot at 1970
resumes from `last_seen` and keeps advancing. Raw-clock reads outside
`utils/clock.js` are pinned to an allowlist by the guard test.

- `utils/clock.js` — symbol `effectiveNowMs`
- `utils/clock.js` — symbol `initClock`
- `utils/jwt.js` — symbol `signWithTtl`
- `tests/clock.test.mjs` — test `clock jumps back 1 year while running: effective time never decreases (nothing revives)`
- `tests/clock.test.mjs` — test `an expired JWT is not revived by a backwards clock jump`
- `tests/clock.test.mjs` — test `restart with raw clock at 1970: effective resumes from last_seen and advances monotonically`
- `tests/clock.test.mjs` — test `integration (child): share link + challenge code expire on effective time; SQL cutoff uses bound effective timestamp`
- `tests/clock-guard.test.mjs` — test `clock guard: raw-clock reads only at allowlisted sites`
- `tests/clock-admin.test.mjs` — test `admin CLI: reset-last-seen requires --yes, moves last_seen backwards only then, and is audit-logged`

## Self-signed TLS: one stable key, loud failures, two labelled fingerprints

Roadmap 10.1. Self-signed TLS (WireGuard-only mode) has one identity: the
private key. It is generated once and reused; re-running setup never
regenerates it implicitly. An existing current certificate whose SANs cover
the requested IP, `127.0.0.1` and `localhost` and that was issued for that
key is kept byte-for-byte untouched, so setup twice produces identical
files. A new IP or an expired certificate re-issues the certificate for the
**same key**, which keeps the SPKI pin (SHA-256 of the DER
SubjectPublicKeyInfo) unchanged while the certificate SHA-256 (what a
browser dialog shows) changes. An invalid/unreadable key, a key that does
not match the certificate, or a missing key next to an existing certificate
is a loud refusal that changes no file — there is no silent regeneration.
Minting is refused when the raw wall clock is before
`2026-01-01T00:00:00.000Z` (an unset RTC), unless the operator explicitly
overrides it; `notBefore` is backdated one day for slightly-behind client
clocks, and validity is 10 years. Files are written atomically (temp file +
rename, key first) with key mode 0600 and tls/ mode 0700 where the platform
allows. The admin CLI (`tls fingerprint`, `tls backup`, `tls rotate`) works
without a database or a running server; rotation archives the old key and
certificate and never restarts anything.

Scope, stated plainly (roadmap 10.4 pass):

- **Pinning exists only in the bundled Electron client.** The default-mode
  Electron client loads the server URL directly (`loadRemoteServer` in
  `electron-client/main.js` calls `loadURL(serverUrl)`), installs no
  certificate verify proc and no pinning, ignores any stored pin, and rejects
  a self-signed server under normal CA validation. A supplied pin in default
  mode is refused as unsupported; it is never silently honoured.
- **The web client has no pinning at all.** A browser cannot pin, and the web
  client ignores a `pin=` fragment parameter (it still strips the fragment
  and honours `invite=`); the server supplies the web code, so a malicious
  server operator can serve different JavaScript to every web client and to
  default-mode Electron. Only a client whose code arrives out-of-band (the
  bundled Electron client) is outside that boundary.
- **Mobile (Capacitor/APK) is out of scope for roadmaps 10.1–10.4.** No mobile
  pinning claim is made anywhere in this document.
- **A pin secures the channel; it does not replace E2EE.** Message content
  stays protected by E2EE whether or not a pin exists. Conversely,
  `authKey` is itself a login credential — a scheme-2 account logs in with
  the derived `authKey` alone — so on an unpinned channel a MITM who
  impersonates the server can capture and replay that credential material.
  Pinning stops that impersonation for the bundled client; it does not make a
  malicious server that legitimately holds the pinned key harmless, and it
  does not protect a client whose own machine is compromised.
- **TOFU is only as safe as the out-of-band comparison.** The first-contact
  screen binds confirmation to the displayed key, but on a first connection an
  active attacker can present their own key; if the user confirms without
  comparing against the server's `tls fingerprint` value over a second
  channel, the attacker's key is what gets pinned. The connection string is
  the recommended path precisely because it carries the expected key.
- **Forget ≠ erase.** "Forget server" removes pin and saved URL and keeps the
  origin's local data in its stable partition (it is not a wipe); only
  "Forget and erase local data" removes that data.
- **Self-signed identity lifetime.** Certificates are valid 10 years and the
  key is stable across re-issue; the identity changes only on explicit
  rotation (`npm run admin -- tls rotate --yes`), after which every pinned
  client must pin the new SPKI again.

Mechanics behind those limits: each server origin keeps ONE stable session
partition regardless of its pin, so re-pinning never moves or abandons
localStorage/IndexedDB data. A supplied or changed pin is first probed on a
throwaway non-persistent session and stored only if that probe sees the same
key; after a first pin, a re-pin or a forget the app restarts once so
Chromium's verification cache starts empty. That bundled-mode pinning is
evidenced by the main-process wiring unit tests and by acceptance tests (real
Electron under `xvfb-run -a`), not by the deterministic suites cited above:
`electron-client/e2e/run-spki-pinning-test.js` (run on Electron 45.4.1,
2026-12-15, 94/94 checks) covers accept/reject, the blocking mismatch state,
probe isolation, data survival across re-pin/first-pin/forget, and the cache
proof in both directions (old key rejected after a re-pin; previously
rejected certificate accepted after pasting its pin). Browsers still show
their one-time warning for a self-signed certificate; comparing its
Certificate SHA-256 with the server's `tls fingerprint` output is the only
check a browser user has, and it covers only that browser profile — see
`docs/TLS_PINNING_DESIGN.md`.

Roadmap 10.3 adds the connection string and its limits. The string
`https://host[:port]/#pin=<percent-encoded sha256/<base64>>[&invite=<code>]`
is parsed strictly (fragment-only parameters, canonical pin encoding, no
duplicate/unknown keys, control characters, internal whitespace or strings
over 512 characters) by two copies (server and Electron) kept in agreement by
shared vectors plus a cross-check test; the invite is a secret and no error
message contains it. A supplied pin is **refused** with `PIN_NOT_NEEDED` when
normal Chromium verification returns `net::OK`, because pinning a public-CA
key would lock the user out on rotation. The first-contact fallback is
explicitly the weaker path: it displays the server's real SPKI, warns that an
active attacker can defeat a first-contact comparison, and binds the
confirmation to the displayed key (a key that changes before confirmation is
refused and the new value shown). An invite is transferred across the pin
restart only in an in-memory environment variable, consumed once, and never
written to config, pins, logs, titles or errors. "Forget and erase local
data" is a separate action that clears this origin's stable-partition
storage/cache/service workers and its safeStorage unlock-key records, while
plain forget keeps the data; erase only happens after the host is typed. The
whole-string/invite claims are unit-tested; the erase, TOFU and AppImage
behaviour is unit-tested and also exercised live (acceptance evidence, not a
deterministic guarantee). Roadmap 10.4 changed no behaviour; it is this
claims pass plus the `GUIDE.md` rewrite.

- `utils/tlsSetup.js` — symbol `generateSelfSignedCert`
- `utils/tlsSetup.js` — symbol `spkiFingerprint`
- `utils/tlsSetup.js` — symbol `certFingerprint`
- `tests/tls-stable-key.test.mjs` — test `re-running setup keeps the key, the SPKI pin and both files byte-identical`
- `tests/tls-stable-key.test.mjs` — test `a new IP re-issues the certificate for the same key: SPKI pin unchanged, certificate fingerprint changes`
- `tests/tls-stable-key.test.mjs` — test `invalid key: setup refuses, reports loudly, and leaves every byte on disk unchanged`
- `tests/tls-stable-key.test.mjs` — test `key/certificate mismatch: setup refuses and changes nothing`
- `tests/tls-stable-key.test.mjs` — test `missing key with an existing certificate: setup refuses unless start-over is explicit`
- `tests/tls-stable-key.test.mjs` — test `minting refuses an unset clock; the override mints and sets notBefore one day in the past`
- `tests/tls-stable-key.test.mjs` — test `TLS_ALLOW_BAD_CLOCK=1 is the documented wizard override for the clock floor`
- `tests/tls-stable-key.test.mjs` — test `atomic writes + modes: a fault after the key temp file leaves the live files untouched`
- `tests/tls-admin-cli.test.mjs` — test `tls fingerprint --json prints both fingerprints and works without a database`
- `tests/tls-admin-cli.test.mjs` — test `tls fingerprint works with no application secrets and no .env (roadmap 10.4 lazy imports)`
- `tests/tls-admin-cli.test.mjs` — test `tls rotate requires --yes, archives the old key, and changes the SPKI pin`
- `tests/tls-admin-cli.test.mjs` — test `tls backup writes a 0600 key copy and refuses to overwrite without --yes`
- `electron-client/server-session.js` — symbol `createPinProbeSession`
- `electron-client/main.js` — symbol `scheduleRelaunchToApplyPin`
- `electron-client/tests/main-pinning-wiring.test.mjs` — test `bundled: a pasted pin that does not match the presented key is rejected, not saved, no restart`
- `electron-client/tests/main-pinning-wiring.test.mjs` — test `bundled: forgetting the server removes the pin/config and restarts to flush cached decisions`
- `electron-client/main.js` — symbol `loadRemoteServer`
- `electron-client/tests/main-pinning-wiring.test.mjs` — test `default: pinned request is refused as unsupported and installs no verify proc`
- `electron-client/tests/main-pinning-wiring.test.mjs` — test `default: a stored pin is ignored (strict CA validation)`
- `tests/credentials/f12-browser-login.test.mjs` — test `second login of the upgraded account: authKey only, no migration, same identity; downgrade is refused`
- `electron-client/tests/connection-string-client.test.mjs` — test `bundled TOFU: confirming the displayed pin stores it and restarts once`
- `electron-client/tests/connection-string-client.test.mjs` — test `bundled TOFU: a server that re-keys between display and confirmation is refused`
- `electron-client/tests/connection-string-client.test.mjs` — test `bundled: plain forget keeps storage and other-origin unlock keys (regression)`
- `electron-client/tests/server-session.test.mjs` — test `pin probe session: enforces the candidate pin on a throwaway session and is torn down`
- `electron-client/e2e/run-spki-pinning-test.js` — test `cache: localStorage + IndexedDB markers survive the re-pin`
- `electron-client/e2e/run-spki-pinning-test.js` — test `pin not needed: refusing the pin changed no local data`
- `electron-client/e2e/run-spki-pinning-test.js` — test `forget: stored data is kept in its stable partition (not orphaned)`
- `utils/connectionString.js` — symbol `parseConnectionString`
- `utils/connectionString.js` — symbol `buildConnectionString`
- `electron-client/connection-string.js` — symbol `parseServerInput`
- `electron-client/main.js` — symbol `relaunchOptions`
- `electron-client/main.js` — symbol `clearUnlockKeysForOrigin`
- `tests/connection-string.test.mjs` — test `connection-string vectors: every valid case parses and rebuilds canonically`
- `tests/connection-string.test.mjs` — test `connection-string vectors: every invalid case is rejected with its precise code`
- `tests/connection-string.test.mjs` — test `connection-string: no invite value ever appears in an error message`
- `tests/connection-string.test.mjs` — test `readable SPKI fingerprint: 8 uppercase hex groups over two lines, and it round-trips`
- `tests/connection-string-crosscheck.test.mjs` — test `server and client parser agree on every valid vector`
- `tests/tls-mode.test.mjs` — test `TLS mode: a CA-issued certificate in cert.pem is domain mode (no pin)`
- `tests/admin-connect.test.mjs` — test `admin connect card: non-admin is refused and gets no connection data`
- `tests/tls-connection-string-cli.test.mjs` — test `tls connection-string: domain mode (no cert.pem) yields the plain origin, no pin`
- `tests/invites-ui-browser.test.mjs` — test `invite link with a pin parameter: whole fragment is stripped, invite prefilled, pin ignored`
- `electron-client/tests/connection-string-client.test.mjs` — test `client connection-string copy matches the shared server vectors`
- `electron-client/tests/connection-string-client.test.mjs` — test `bundled: a connection string with the wrong pin is refused and stores nothing`
- `electron-client/tests/connection-string-client.test.mjs` — test `bundled: a pin is refused for a certificate the public CA system already trusts`
- `electron-client/tests/connection-string-client.test.mjs` — test `bundled: an invite survives the pin restart only in memory and loads once as #invite=`
- `electron-client/tests/connection-string-client.test.mjs` — test `bundled: erase wipes storage, pin/config and this origin only, then restarts once`
- `electron-client/tests/connection-string-client.test.mjs` — test `AppImage: pin restart uses $APPIMAGE as execPath and keeps the args`

## TOTP: raw-clock verification, replay-proof, encrypted at rest

TOTP codes are verified against the **raw** clock (the phone's clock is the
reference) with RFC 6238 SHA-1, 6 digits, ±1 step, and accepted only at a
step strictly greater than the last accepted step — replay and
older-in-window codes fail. Enrollment secrets are AES-256-GCM-encrypted at
rest under the independent `TOTP_ENC_KEY` with the user id as AAD, and
recovery codes are stored only as SHA-256 hashes. Login is fail-closed:
an account whose enabled method cannot be performed (Email 2FA with email
off, undecryptable TOTP secret) gets no session.

Login challenge ids are **opaque 256-bit random tokens**, stored only as
SHA-256 hashes, so a sequential/guessed id can never address a challenge.
Account failure counting requires a real, unexpired challenge — i.e. proof
of the password — so unauthenticated junk requests naming a victim's user id
cannot lock the victim out; the per-IP verify limiter is the control for that
path. Real failures are counted in a 15-minute window; 5 lock the account
(effective clock) and one failure after an expired window restarts the count
instead of re-locking. The password-checked disable/regenerate path counts
against the same guard and returns `LOCKED`, and the settings TOTP endpoints
carry a per-user rate limiter.

Honest limits: TOTP is a server-side login gate only. It does **not**
protect E2EE keys (the identity key is released by the password-derived
key) and does **not** defend against a malicious server, which supplies the
web client code. It depends on the raw clock, so a wrong server clock
breaks it (recovery codes + admin clock fix are the way out). Losing or
rotating `TOTP_ENC_KEY` breaks every enrollment (fail-closed) until
recovery/admin reset.

- `services/totp.service.js` — symbol `verifyTotpLogin`
- `services/totp.service.js` — symbol `isTotpChallengeToken`
- `services/totp.service.js` — symbol `hashChallengeToken`
- `services/totp.service.js` — symbol `recordLoginFailure`
- `services/totp.service.js` — symbol `encryptSecret`
- `services/auth.service.js` — symbol `authenticateUser`
- `controllers/auth.controller.js` — symbol `verifyTwoFactor`
- `tests/totp.test.mjs` — test `RFC 6238 SHA-1 vectors adapted to 6 digits (last 6 of the 8-digit value)`
- `tests/totp.test.mjs` — test `login challenge: correct code accepted once; replay and older-in-window rejected`
- `tests/totp.test.mjs` — test `secret at rest: AES-GCM round-trip, wrong-user AAD and tamper fail`
- `tests/totp-hardening.test.mjs` — test `lockout DoS: 12 junk challenge ids for a victim do not lock the account; the real login still succeeds`
- `tests/totp-hardening.test.mjs` — test `real-challenge failures still lock after N on the effective clock, and the window resets afterwards`
- `tests/totp-hardening.test.mjs` — test `challenge ids are opaque 256-bit base64url tokens, stored only as SHA-256 hashes`
- `tests/totp-hardening.test.mjs` — test `disable/regenerate verification counts failures on the account guard and returns LOCKED`
- `tests/totp-hardening.test.mjs` — test `settings disable endpoint: wrong codes lock (429), correct code refused until the window passes`
- `tests/totp-hardening.test.mjs` — test `settings TOTP endpoints are behind a per-user rate limiter`
- `tests/database/totp-challenge-migration.test.mjs` — test `pre-review totp_challenges is rebuilt and the guard gains window_started_ms`
- `tests/fail-closed-2fa.test.mjs` — test `fail-closed: email-2FA account with email OFF gets no session token`
- `tests/totp-ui-browser.test.mjs` — test `TOTP UI: enroll in settings, login with code, login with recovery code, no external requests`

## Electron: two servers, one install

Two bundled servers use different persistent session partitions, so localStorage
and IndexedDB are isolated. A server's partition is derived from its origin
only, never from its pin (`partitionNameForServer`). `server:forget` removes
the saved server URL and its pin, then restarts once; it is not a wipe of the
partition, and re-adding the same origin reuses the kept data.

- `electron-client/server-session.js` — symbol `partitionNameForServer`
- `electron-client/server-session.js` — symbol `configureServerSession`
- `electron-client/main.js` — symbol `clearConfig`
- `electron-client/e2e/run-e2e-test.js` — test `partitionF:A-token-exists`
- `electron-client/e2e/run-e2e-test.js` — test `partitionF:B-no-A-token`
- `electron-client/e2e/run-e2e-test.js` — test `partitionF:return-to-A`
- `electron-client/e2e/run-e2e-test.js` — test `partitionF:A-token-still-there`

Limits: this covers localStorage and IndexedDB only; cookies were not
investigated. Forget keeping the partition's data is deliberate, not a claim
that forget erases data; removal is the separate typed-host "Forget and erase
local data" action claimed in the TLS section above.

## Registration invites: hash-only codes, one transaction, one refusal

Invite codes are 32 random bytes shown to the admin once and never stored: only
the SHA-256 hex digest is in the database, no code is accepted from a server log
or audit row, and the invite link/QR carry the code in the URL fragment (never
sent in a request path or `Referer`). Consumption is a guarded `UPDATE` inside
the same transaction as the user INSERT, so `max_uses` cannot be exceeded by a
race and a later failure (e.g. duplicate username) does not consume the invite.
Unknown, used-up, revoked, expired and missing codes get one identical
`403 {"error":"Invalid invite"}`, and the code is checked before the username,
so invite mode cannot be used to probe account existence. Expiry and revocation
are compared on the effective clock (`effectiveNowMs`), never the raw wall
clock. Under the `closed` mode registration is refused without revealing that
invites exist. New accounts start with no second factor; nothing here changes
the fail-closed 2FA behaviour of 07.2.

- `services/invite.service.js` — symbol `hashInviteCode`
- `services/invite.service.js` — symbol `consumeInviteForRegistration`
- `services/registrationAdmin.service.js` — symbol `createInviteAsAdmin`
- `services/registrationAdmin.service.js` — symbol `revokeInviteAsAdmin`
- `services/auth.service.js` — symbol `registerUser`
- `services/serverSettings.service.js` — symbol `getRegistrationMode`
- `controllers/admin.controller.js` — symbol `createInviteHandler`
- `controllers/auth.controller.js` — symbol `getAuthConfig`
- `utils/clock.js` — symbol `effectiveNowMs`
- `middleware/rateLimiter.js` — symbol `registerRateLimiter`
- `public/js/core/auth.js` — symbol `readAndStripInviteFragment`
- `tests/credentials/invites.test.mjs` — test `admin invites: create returns the code once; DB, logs and audit never store it`
- `tests/credentials/invites.test.mjs` — test `concurrency: max_uses = 1 admits exactly one of two racing registrations`
- `tests/credentials/invites.test.mjs` — test `concurrency: max_uses = 3 admits exactly three of five racing registrations`
- `tests/credentials/invites.test.mjs` — test `invalid invites: unknown, used-up, revoked and expired answers are byte-identical`
- `tests/credentials/invites.test.mjs` — test `expiry: invites expire on the EFFECTIVE clock, not the raw wall clock`
- `tests/credentials/invites.test.mjs` — test `modes: in invite mode a missing code cannot reveal whether a username exists`
- `tests/credentials/invites.test.mjs` — test `modes: closed refuses registration and never hints that invites exist`
- `tests/credentials/invites.test.mjs` — test `first-run admin never needs an invite, in every mode`
- `tests/credentials/invites.test.mjs` — test `audit: registration-mode changes and invite lifecycle are recorded`
- `tests/invites-cli.test.mjs` — test `invite plaintext code is stored nowhere and cannot be recovered by invite list`
- `tests/invites-cli.test.mjs` — test `admin_audit_log: invite create/revoke and registration-mode set are CLI rows without the code`
- `tests/invites-ui-browser.test.mjs` — test `admin panel: set invite mode, create an invite (code shown once + local QR), then revoke it`
- `tests/invites-ui-browser.test.mjs` — test `invite link: opens the register card prefilled, creates a working email-less account`
- `tests/invites-ui-browser.test.mjs` — test `closed mode: the register card says registration is closed and offers no form`

Limits: the error-identity claim covers status, body and gross timing only; a
microsecond side channel is not excluded. The rate limit is per IP, so a
distributed caller is not bounded by it. Invite codes protect who may create an
account, not what that account can do afterwards.

## Accounts without an email (email feature OFF)

`users.email` is nullable, so an account created while `EMAIL_ENABLED=false` may
have no address (stored as `NULL`, never `''`). Such an account is fully usable:
sign-in, TOTP enrolment, and every username-addressed feature. The register card
states the consequence instead of hiding it: there is no email-based password
recovery and no admin password reset at all — admins can create accounts
(temporary password + forced change) and reset 2FA, but a lost password
cannot be recovered by an admin, and encrypted keys/message history stay
tied to the password until the Recovery Key stage (roadmap 11, not built). Email 2FA on such an account
is refused with a documented message rather than silently skipped. With
`EMAIL_ENABLED=true`, email stays required everywhere it was.

- `services/user.service.js` — symbol `createUser`
- `tests/credentials/invites.test.mjs` — test `email-optional: an account without an email registers, signs in and stores NULL`
- `tests/credentials/invites.test.mjs` — test `email-optional: the admin user list shows the missing email as null`
- `tests/credentials/invites.test.mjs` — test `email-optional: TOTP can be enrolled by an account with no email`
- `tests/credentials/invites.test.mjs` — test `email-optional: Email 2FA is refused for an email-less account with the documented message`
- `tests/credentials/invites.test.mjs` — test `email ON: email stays required for registration and admin-created accounts`

## What is not protected

Metadata, a compromised endpoint, a server that serves modified client
JavaScript (to web clients and default-mode Electron), an uncompared TOFU
first contact, deletion/omission/reordering, post-compromise security and
per-message forward secrecy are out of scope, as is any mobile
(Capacitor/APK) pinning claim. The historical document records the longer
argument; `docs/TLS_PINNING_DESIGN.md` tabulates, per adversary, exactly what
a pin does and does not change.
