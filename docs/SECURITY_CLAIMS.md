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
without detection: both are bound into the v3 AAD (v2 envelopes are refused
outright, next-but-one section).

- `public/js/crypto/messages/dm-v2.js` — symbol `dmV3MessageAad`
- `public/js/crypto/messages/dm-v2.js` — symbol `dmV3AttachmentAad`
- `public/js/crypto/messages/dm-v2.js` — symbol `dmV3Aad`
- `tests/dm-v3-wire.test.mjs` — test `v3 receive: relabelled sender/recipient ids do not open`
- `tests/dm-v3-wire.test.mjs` — test `v3 receive: the stored replyToId is AAD-bound`
- `tests/dm-v3.test.mjs` — test `v3 AAD tamper matrix: changing any committed field fails the open`
- `tests/dm-v2-wire-browser-paths.test.mjs` — test `e3. a stored row with recipientId rewritten is not readable`
- `tests/dm-v2-wire-browser-paths.test.mjs` — test `e4. changing the row reply_to_id breaks the AAD binding, so the row is not readable`
- `tests/dm-v2-attachments-browser.test.mjs` — test `e3. tamper: meta recipientId rewritten -> "Attachment unavailable" only`
- `tests/dm-v2-attachments-browser.test.mjs` — test `e4. tamper: row reply_to_id changed -> the WHOLE row renders "Unable to decrypt" (reply_to_id is in BOTH the meta and the caption AAD)`

## DM text and attachments: a quoted reply opens the same live and after a reload

A quoted row is opened with the QUOTED row's own `reply_to_id`. The REST reads
and the live socket row must carry that value identically, or a nested reply is
readable after a reload but shows "Unable to decrypt" when it arrives live.

- `services/dm.service.js` — symbol `shapeReplyTo`
- `controllers/dm.controller.js` — symbol `attachDmReplyToIds`
- `tests/dm-live-nested-reply-browser.test.mjs` — test `live: a reply to a reply opens over the socket exactly as it does after a REST reload`

## DM text and attachments: one ciphertext spelling

`validateDmV3Envelope` re-encodes the base64 fields it returns. `atob()` accepts
missing padding and embedded whitespace, so echoing the wire spelling would let
one ciphertext produce several different normalised envelopes. Unpadded or
whitespace-split input is accepted and normalised to canonical base64.

- `public/js/crypto/messages/dm-v2.js` — symbol `validateDmV3Envelope`
- `tests/dm-v3.test.mjs` — test `normalised: v3 ciphertext is re-encoded to canonical base64`

## Deleted rows in the main database file

Every connection opened by `initDatabase` sets `secure_delete = ON`, so deleted
row content is zeroed in the main database file by a TRUNCATE checkpoint. This
is not whole-disk erasure: the WAL, the pre-DM-migration backup, snapshots, the
filesystem journal and SSD remapping are outside that pragma. The limits are
recorded in `docs/PROD_CHECKS.md` §8.

- `config/database.js` — symbol `initDatabase`
- `tests/database/secure-delete-wal.test.mjs` — test `config: config/database.js opens connections with secure_delete = ON`
- `tests/database/secure-delete-wal.test.mjs` — test `secure_delete ON scrubs the deleted row after checkpoint; the OFF control still finds it`

## Scheme 3 only: one live account scheme and clean break (13.2a); Secret Key dark by default (13.2b/13.2c)

Every account is scheme 3 (`auth_scheme = 3`, schema CHECK; v3 identity wrappers
and `PBKDF2-SHA-256+HKDF-SHA-256+SK-v1`), deriving `authKey`/`wrapKey` with the
16-byte Secret Key slot all zero by default (a real slot is reachable only
through the flag-dark 13.2b client service layer, not the production UI).
Registration and login accept `auth_key`
only; a raw password is refused (`raw_password_rejected` on registration,
generic 401 on login), and a pre-scheme-3 database is refused at startup,
untouched, with `this database predates scheme 3; copy it, then reset it` (no
automatic migration or repair). The schema carries `secret_key_enabled` with
DEFAULT 0/CHECK; **13.2b adds the server state machine and client service
layer; 13.2c makes `SECRET_KEY_UPGRADE_ENABLED` (default `false`, parsed
strictly) a kill switch for new exposure only**, with no UI, no production
client wiring and no flag in any response: when the kill switch is off,
`POST`/`PUT /api/me/secret-key` are 404 and no account can be newly set to 1,
while `DELETE` (disable), Secret Key login, recovery, identity rotation and
sessions remain available so existing accounts are not locked out (see the
Secret Key section below). 13.2a alone had no Secret Key endpoint, event kind
or `new_secret_key_created` field (the draft name was never shipped; 13.2b
uses `new_secret_key`).
Stale scheme-2 unlock keys held locally (web IndexedDB or Electron
`safeStorage`) fail the v3 unwrap and are purged, so the user signs in again.

- `database/schemeGuard.js` — symbol `assertScheme3Database`
- `database/schemeGuard.js` — symbol `SCHEME_GUARD_MESSAGE`
- `database/tables/users.tabels.js` — symbol `auth_scheme`
- `database/migrations.js` — symbol `secret_key_enabled`
- `tests/database/scheme3-startup-guard.test.mjs` — test `guard: a copied pre-scheme-3 legacy database is refused, untouched, before any backup/seed`
- `tests/database/scheme3-startup-guard.test.mjs` — test `guard: a scheme-3 shape carrying an auth_scheme <> 3 row is refused`
- `tests/database/scheme3-startup-guard.test.mjs` — test `guard: a fresh database (no users table yet) boots normally`
- `tests/database/scheme3-startup-guard.test.mjs` — test `guard: a database with the current scheme-3 schema boots normally`
- `tests/credentials/f12-server-fresh.test.mjs` — test `fresh DB: register with auth_key, kdf-params serves the real salt, login works, raw password never does`
- `tests/credentials/f12-server-fresh.test.mjs` — test `fresh DB: unknown user and wrong auth_key give the same answer`
- `tests/credentials/f12-me.test.mjs` — test `GET /me/kdf-params: scheme 3 with the account salt once registered, 401 without a session`
- `tests/secret-key-vectors.test.mjs` — test `labels and constants: final scheme-3 names match the frozen fixture`
- `tests/secret-key-absence.test.mjs` — test `13.2b flag-off Secret Key: new accounts store secret_key_enabled 0 and every API response carries no Secret Key state`
- `tests/secret-key-absence.test.mjs` — test `13.2b Secret Key schema: rejects any non-zero secret_key_enabled, any non-3 scheme, and flag 1 without a recovery row`
- `tests/secret-key-absence.test.mjs` — test `13.2b flag-off Secret Key: event kinds are the four 13.2b kinds and production mentions stay within their allowlists`
- `tests/stale-unlock-key-web.test.mjs` — test `stale scheme-2 web IndexedDB unlock key fails v3 decrypt, is purged, and scheme-3 re-login unlocks`
- `electron-client/tests/unlock-key-stale-state.test.mjs` — test `Electron handler: stale scheme-2 safeStorage key fails v3 unwrap, clears, then scheme-3 key works`

## Disappearing messages (R6.3)

A conversation's timer is the ONE setting both sides see (decision D2/D6-style
symmetry for DMs): `setTimer` writes both of a DM conversation's keys
(`(dm, peer)` and `(dm, setter)`) in one transaction with identical values, so
the two lookups can never disagree. Expiry is stamped SERVER-side at insert
from that setting (`expiresAtForNewMessage` against the effective clock), so
there is nothing client-supplied to spoof: a client cannot give another user's
messages an early or late expiry by claiming one. Edits never re-stamp —
expiry is anchored to the original send. Who may change it: either DM
participant; group owner/admin only (members see the setting, they cannot
change it — `canManageTimer` is the only gate, and a denied PUT stores
nothing and emits nothing).

Enforcement is a sweeper that deletes expired rows, their reactions and their
attachment files (files unlinked AFTER the DB delete, ENOENT-tolerant, bounded
to MAX_BATCH rows per tick), and then emits the EXISTING deletion events —
`dm-message-deleted` to both participants, `group-message-deleted` to every
current member — with the same payload shapes the manual-delete handlers use,
so clients that never heard of timers converge on the same deletion. The
server never decrypts anything to do this: it deletes ciphertext rows and
ciphertext files, and the sweeper reads only id/sender/recipient/group/path
columns. The setting itself is metadata both participants chose to share —
there is no way to set a timer on a conversation you are not part of
(403 `not_member`/`not_authorized`/`peer_not_found`), and the event carries no
message content.

- `database/tables/conversationTimers.tabels.js` — symbol `conversation_timers`
- `services/conversationTimers.service.js` — symbols `setTimer`, `canManageTimer`, `getTimer`, `expiresAtForNewMessage`
- `services/dm.service.js` — symbols `insertDmMessage`, `DM_SELECT`
- `services/groupMessages.service.js` — symbol `insertGroupMessage`, `GROUP_MESSAGE_SELECT`
- `services/expirySweeper.js` — symbols `sweepExpiredMessages`, `startExpirySweeper`
- `tests/expiry-stamping.test.mjs` — test `a DM in a timed conversation stamps expires_at = send time + ttl`
- `tests/expiry-stamping.test.mjs` — test `editing a message never re-stamps its expiry`
- `tests/expiry-stamping.test.mjs` — test `group inserts stamp from the group timer, NULL otherwise`
- `tests/conversation-timers.service.test.mjs` — test `canManageTimer: group owner/admin only, members see but cannot set`
- `tests/conversation-timers-http.test.mjs` — test `a plain member cannot change a group timer — 403, nothing stored, nothing emitted`
- `tests/expiry-sweeper.test.mjs` — test `an expired DM is deleted — row, reactions, and the attachment file — and both participants are told`
- `tests/expiry-sweeper.test.mjs` — test `an expired group message is deleted — row, reactions, file — and every current member is told`
- `tests/expiry-sweeper.test.mjs` — test `a not-yet-expired message is untouched, and NULL expires_at is never swept`
- `tests/expiry-sweeper.test.mjs` — test `each sweep is bounded by MAX_BATCH — a backlog drains across ticks`
- `tests/database/expiry-columns.test.mjs` — test `(a) fresh database: expires_at on both message tables, timers table, partial indexes`

## Saved messages: an encrypted self-conversation (R6.7)

Saved messages (decision D5) are ordinary DM rows where sender and recipient
are the same user, gated by one server-side flag, `saved_messages_enabled`
(`server_settings` singleton, default ON). The flag is the only new gate: when
OFF, both DM send paths refuse self-sends with the historical wording, so the
capability can be withdrawn without a deploy. Nothing about the envelope
changes for self-sends — the v1/v2 refusals, the strict v3 shape requirement,
the 2000-char cap and the generic block/404 behaviour all apply unchanged, so
a server that stores a self-conversation row has only ever stored ciphertext
the sender encrypted with their own identity key. Conversation timers refuse
self-conversations (`cannot_time_self`): saved messages persist on purpose, and
the refusal is the gate, not a gap. The FCM push is suppressed for
self-conversations — a lock-screen notification about your own message is noise,
and other devices pick the message up from the conversations list on load.

- `database/tables/serverSettings.tabels.js` — symbol `saved_messages_enabled`
- `services/serverSettings.service.js` — symbol `getSavedMessagesEnabled`
- `services/serverSettings.service.js` — symbol `setSavedMessagesEnabled`
- `services/serverSettings.service.js` — symbol `DEFAULT_SAVED_MESSAGES_ENABLED`
- `controllers/dm.controller.js` — symbol `selfMessageAllowed`
- `controllers/dm.controller.js` — symbol `SELF_MESSAGE_REFUSED_BODY`
- `services/socket.service.js` — symbol `emitNewDirectMessage`
- `tests/saved-messages-server.test.mjs` — test `with the flag OFF, messaging yourself is refused with the historical wording`
- `tests/saved-messages-server.test.mjs` — test `with the flag ON (the default), a self-send is accepted`
- `tests/saved-messages-server.test.mjs` — test `a v1 envelope to yourself is still refused`
- `tests/saved-messages-server.test.mjs` — test `plaintext to yourself is still refused (v3 envelope shape required)`
- `tests/saved-messages-server.test.mjs` — test `the self-conversation shows up in the conversations summary`
- `tests/saved-messages-server.test.mjs` — test `conversation timers still refuse self-conversations`
- `tests/saved-messages-server.test.mjs` — test `a self-conversation emits no FCM push`
- `tests/saved-messages-server.test.mjs` — test `an ordinary DM still emits an FCM push (the guard is self-only)`
- `tests/chat-saved-messages.test.mjs` — test `saveDmMessage encrypts to yourself and POSTs the v3 envelope to your own id`
- `tests/chat-saved-messages.test.mjs` — test `a server refusal surfaces as the failure toast and never throws`

## Group invite links: per-link policy, enforced server-side (R6.9, decision D6)

Group invite links (docs/GROUP_INVITES_DESIGN.md) reuse the registration-invite
machinery's proven shape, scoped to groups. A code is 32 random bytes (256 bits)
encoded as 43 base64url characters, generated by `crypto.randomBytes`, and shown
to its creator exactly once at create time; only its SHA-256 hex digest is ever
stored (`group_invites.code_hash` UNIQUE). Unknown, revoked, expired and used-up
links all throw one identical failure (`GROUP_INVITE_NOT_VALID`, mapped to a
single 404), and every failure path does the same work first (hash + one indexed
lookup), so none of the four states is distinguishable from the outside.
Consumption is one guarded UPDATE (max_uses / revoked_at / expiry checked in the
WHERE clause) with `changes === 1` as the proof a slot was taken; a duplicate
presentation of an approve-mode link is refused (409) WITHOUT consuming a use.
Expiry and revocation timestamps are epoch milliseconds on the EFFECTIVE clock.

Policy is stored and enforced per link, server-side: `direct` adds the
membership immediately through the ordinary `addMember` path, then the epoch is
bumped so every member's client rotates and re-wraps including the newcomer —
the server never hands existing Sender Keys to anyone. `approve` records a
pending join request (`group_join_requests`) and notifies the group's ELEVATED
members only (`group:join-request`: ids + requester username, no account
details); approval runs the same addMember + epoch-bump path. Link creation,
listing, revoke, and the request approve/decline surface are elevated-only;
the join endpoint is the only unprivileged one.

The client half never widens that: `?invite=` tokens are stripped from the
address bar before routing and parked in sessionStorage, presented exactly once
(cleared on use, so a refresh cannot re-join through a spent token), and an
unknown/revoked/expired/used-up link surfaces the single invalid-link toast
with no navigation and no crash. The management UI renders the invite and
request sections only for elevated members, and the elevated endpoints are
never called for plain members — the server still enforces every gate. The
join response carries only the group id and name (enough to deep-link or
toast); the group description is visible to every member and editable only by
elevated members through the dedicated `PATCH /api/groups/:id/description`.

- `database/tables/groupInvites.tabels.js` — symbol `group_invites`
- `database/tables/groupJoinRequests.tabels.js` — symbol `group_join_requests`
- `services/groupInvite.service.js` — symbol `generateGroupInviteCode`
- `services/groupInvite.service.js` — symbol `hashGroupInviteCode`
- `services/groupInvite.service.js` — symbol `resolveGroupInvite`
- `services/groupInvite.service.js` — symbol `revokeGroupInvite`
- `services/groupInvite.service.js` — symbol `approveJoinRequest`
- `services/groupInvite.service.js` — symbol `GROUP_INVITE_NOT_VALID`
- `controllers/groups.controller.js` — symbol `joinInviteLinkHandler`
- `controllers/groups.controller.js` — symbol `emitJoinRequestToElevated`
- `tests/groups/group-invites.test.mjs` — test `owner creates a link; the raw code is stored nowhere`
- `tests/groups/group-invites.test.mjs` — test `a plain member cannot create, list or revoke links`
- `tests/groups/group-invites.test.mjs` — test `a used-up direct link is the same failure as an unknown one`
- `tests/groups/group-invites.test.mjs` — test `a direct link joins immediately, bumps the epoch and emits added`
- `tests/groups/group-invites.test.mjs` — test `an approve link records a request and tells elevated members only`
- `tests/groups/group-invites.test.mjs` — test `a duplicate presentation of an approve link refuses without consuming a use`
- `tests/group-invite-ui.test.mjs` — test `with a session the stashed token is consumed exactly once`
- `tests/group-invite-ui.test.mjs` — test `an invalid link toasts once and never throws`
- `tests/group-invite-ui.test.mjs` — test `plain members see neither section, only the read-only description`
- `tests/group-invite-ui.test.mjs` — test `description save PATCHes the dedicated endpoint with a JSON header and trimmed value`
- `tests/ui/group-invites.playwright.mjs` — test `approve` (acceptance step: logged-out requester, approval, member lands with decryptable messages)
- `tests/ui/group-invites.playwright.mjs` — test `invalid` (acceptance step: a spent link toasts once and the app stays usable)

## DM v3: revision rollback and caption/metadata binding

A v3 payload carries `msgId(16) || revision(u32be)`. A device that has already
opened a revision of one msgId refuses a lower revision, and an equal revision
is accepted only for the same-row re-open. An attachment message's caption and
metadata must carry the same authenticated msgId or the receiver renders
`Attachment unavailable`; a v3 metadata envelope with a v2 or missing caption is
refused the same way. The server only enforces the envelope-version pair on
upload (it cannot see either msgId inside the ciphertext).

- `tests/dm-v3-wire.test.mjs` — test `v3 text: same row re-read is accepted; an edit (higher revision, new iv) is accepted; a rollback is not`
- `tests/dm-v3-wire.test.mjs` — test `revision store: lower revision is stale, equal revision is stale unless same-row re-open, higher is accepted`
- `tests/dm-v3-wire.test.mjs` — test `v3 attachment: caption and meta with the same msgId render; a swapped meta is refused as a binding mismatch`
- `tests/dm-v3-wire.test.mjs` — test `12.3 receiver: v3 meta + v2 caption, v2 meta + v3 caption and v3 meta with no caption are all "Attachment unavailable"`
- `tests/dm-v3-server.test.mjs` — test `upload: a v3 meta requires a v3 caption; missing caption refused, any v2 field refused with DM_V2_REJECTED`
- `tests/dm-v3-sender-live.test.mjs` — test `E1. pre-edit v3 ciphertext restored offline is REFUSED by a device that already opened the newer revision`
- `tests/dm-v3-sender-live.test.mjs` — test `E2. offline caption/meta swaps between REAL v3 attachments are REFUSED by a device that opened the originals`

Limits, in the same terms as `docs/DM_ENVELOPE_V3.md`: a **fresh device**
has no revision history and accepts whatever the server presents first;
rollback protection ends at the device-local FIFO window (2000 entries per
conversation, 50 conversations); the binding check does not stop a fresh
device from accepting a consistently forged first pair, and it does not make
attachment metadata private from a party who can decrypt it. The server
cannot compare msgIds because they are inside the ciphertext.

## DM v3: the "Edited" marker is authenticated for v3 rows

The marker is shown only from the payload `revision > 0` of a row this client
opened as v3; the server-supplied `edited_at` is never read for display. A
refused v2 row shows no marker even if it carries an `edited_at`.

- `tests/dm-v2-wire-browser-paths.test.mjs` — test `d. editing a v3 REPLY through the real UI keeps the SAME msgId at revision+1, fresh ciphertext/reply_to_id, and shows an authenticated Edited marker`
- `tests/dm-v2-wire-browser-paths.test.mjs` — test `d2. a legacy v2 row renders the fixed placeholder and no Edited marker (12.3 refusal)`
- `tests/dm-v2-wire-browser-paths.test.mjs` — test `d3. an edit made on ANOTHER device refreshes this device through the dm-message-edited push, and the next edit continues the SAME msgId at revision+1`

Limit: this says nothing about the authenticity of delete or reaction events;
`edited_at` is server metadata and is never used for the marker.

## Legacy DM envelopes v1 and v2: refused end to end

The v1 DM envelope had no AAD, so a server could reflect or relabel a row and it
still decrypted; the v2 envelope's header `msgId` was unauthenticated and its
rows carry no revision. Both are deleted: the server refuses v1 envelopes with
400 `DM_V1_REJECTED` and v2 envelopes with 400 `DM_V2_REJECTED` on send and
edit and refuses both in attachment metadata and captions (checked by version,
before shape validation, with no enforcement switch left to relax), and the
browser renders a stored v1 or v2 row only as the fixed placeholders — refused
before any key derivation or sender-key selection.

- `controllers/dm.controller.js` — symbol `dmV1Rejected`
- `controllers/dm.controller.js` — symbol `dmV2Rejected`
- `controllers/dm.controller.js` — symbol `isDmV3EnvelopeShape`
- `public/js/crypto/messages/message-crypto.js` — symbol `decryptDmText`
- `tests/dm-v2-refusal.test.mjs` — test `12.3 refusal: v2 text is refused with DM_ENVELOPE_UNSUPPORTED and zero derivations`
- `tests/dm-v2-refusal-server.test.mjs` — test `send: v2 is refused with the frozen DM_V2_REJECTED body even with DM_E2EE_TEXT_ENFORCED=false set`
- `tests/dm-v1-refusal.test.mjs` — test `send: a v2-shaped envelope is refused with 400 DM_V2_REJECTED and nothing is stored (12.3)`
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

## Group mentions: a signed extension, never a server claim (R6.2)

A group message that mentions members carries a `mentions` array of user ids
inside the envelope and one conditionally-appended field in the signed bytes
(present only when the array is non-empty). The mention list is authenticated
by the same ECDSA signature as the message itself: tampering with it fails
verification, and a receiver that does not know the extension fails
verification on mention messages rather than rendering them. A message
without mentions keeps byte-identical signed bytes and an envelope without
the key. The server never sees mention ids (the envelope is opaque), and the
signed claim is what gates the mention notification bypass. A message may
mention at most 32 distinct members; past the cap the send is refused, never
truncated.

- `public/js/crypto/groups/signing.js` — symbol `normalizeMentions`
- `public/js/crypto/groups/message-crypto.js` — symbol `encryptGroupMessage`
- `tests/groups/group-mentions.test.mjs` — test `encodeSignedBytes: mentions field is conditional — no mentions keeps byte-identical bytes`
- `tests/groups/group-mentions.test.mjs` — test `mention round-trip: envelope carries sorted mentions, decrypt returns them`
- `tests/groups/group-mentions.test.mjs` — test `tampered mentions in the stored envelope fail verification`
- `tests/groups/group-mentions.test.mjs` — test `encrypt rejects invalid mentions and enforces the cap`
- `tests/ui/group-mentions.playwright.mjs` — test `chip` (acceptance step: mention chips render on both clients)
- `tests/ui/group-mentions.playwright.mjs` — test `mute-bypass` (acceptance step: a verified mention notifies despite the mute, web dispatch)

## Link previews: sender-built, allowlisted, recipients never fetch (R6.6)

A link preview is metadata the sender's client fetches through an
authenticated, rate-limited server proxy and embeds as a marker inside
the encrypted message. The recipient renders the card from the marker
alone and never contacts the target site. The proxy only fetches
allowlisted hosts over http(s), refuses any host resolving to a private
or reserved address, re-validates every redirect hop, and caps the
response at 5s / 512 KB / `text/html` — title and description only, no
images. The marker is presentation data, not provenance: the card
renders only when the marker's URL is the first URL in the text, and the
href is re-validated at render time. Previews are off by default
(opt-in), and the send is never blocked by a failed fetch. The server
learns only that a preview was fetched for a URL — never the message
text.

- `services/preview.service.js` — symbol `fetchPreview`
- `public/js/chat/link-preview.js` — symbol `attachPreviewMarker`
- `tests/previews/preview.service.test.mjs` — test `fetchPreview: a host resolving to ANY private address is refused`
- `tests/previews/preview.service.test.mjs` — test `fetchPreview: redirects are followed and re-validated per hop`
- `tests/link-preview.test.mjs` — test `splitPreviewMarker: marker for a different URL is stripped, no card`
- `tests/ui/link-previews.playwright.mjs` — test `card` (acceptance step: a preview renders on both clients)
- `tests/ui/link-previews.playwright.mjs` — test `off` (acceptance step: previews off means plain text only)

## Polls: votes are messages, aggregation is per-client (R6.8)

A poll is a marker inside the encrypted content of the creation
message; a vote is a whole-content encrypted message through the
normal send path. Nothing about polls touches the envelope, key
material, AAD, or signatures, and the server never sees poll
content. Aggregation is client-side, so two clients that have seen
different vote sets show different counts — inherent to "votes
are messages". Unlocked polls are per-sender latest-wins; a
retraction message removes the vote. Locked (and quiz) polls keep
the first vote per sender: later votes and retractions are
ignored. Creation is group-only; old DM polls still render.
"Anonymous" is presentation only — vote messages still carry the
sender's identity, and the poll card merely hides names. A
modified client can read a quiz's correct answer from the
creation message, so quizzes are self-grading aids, not
proctoring. Vote messages paint no row; only the poll card
updates. A malformed marker is stripped silently and renders
no card.

- `public/js/chat/poll.js` — symbol `aggregatePolls`
- `public/js/chat/poll.js` — symbol `splitPollMarker`
- `tests/polls.test.mjs` — test `aggregatePolls: latest vote per sender wins, unknown polls dropped`
- `tests/polls.test.mjs` — test `splitPollMarker: malformed markers are stripped silently`
- `tests/ui/polls.playwright.mjs` — test `create-vote` (acceptance step: votes and vote changes update both clients)
- `tests/ui/polls.playwright.mjs` — test `dm-no-poll-creation` (acceptance step: DM has no poll creation)
- `tests/ui/polls.playwright.mjs` — test `locked-and-retract` (acceptance step: locked polls keep the first vote)
- `tests/ui/polls.playwright.mjs` — test `anonymous-and-quiz` (acceptance step: quiz feedback shows after voting)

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

Attachment forwarding extends the same contract: the source file is
downloaded and decrypted once, then re-uploaded per target through
the normal send path (`prepareDmAttachmentUpload` /
`prepareGroupAttachmentUpload`), so every target gets fresh key
material and its own size gate — source key material and ciphertext
are never reused. The caption carries the FORWARD_MARKER prefix;
an empty caption forwards as the marker alone. Per-target failures
(over the target's upload limit, attachments disabled, no key,
network errors) skip only that target. Unreadable attachments and
polls have no Forward button.

- `public/js/chat/forward-attachment.js` — symbol `describeForwardableAttachment`
- `public/js/chat/forward-attachment.js` — symbol `forwardAttachmentToTarget`
- `tests/forward-attachment.test.mjs` — test `unreadable and undecryptable attachments are not forwardable`
- `tests/ui/forward-attachments.playwright.mjs` — test `image-dm` (acceptance step: image forwarded to a DM)
- `tests/ui/forward-attachments.playwright.mjs` — test `file-group` (acceptance step: file forwarded into a group)
- `tests/ui/forward-attachments.playwright.mjs` — test `over-limit` (acceptance step: over-limit DM target fails, group target succeeds)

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
- `services/user.service.js` — symbol `changeCredentialsV3`
- `tests/token-version.test.mjs` — test `after a bump, tokens from the old version are rejected on all three paths`

Decision (2026-12-12): **Option B — token stays in localStorage for now; revisit after Trusted Types (09.4).** No cookie migration in roadmap 09.

## Socket.IO CORS: the bundled origin is an origin allowance, not authentication

`allowedSocketOrigins()` always includes `wire-bundled://app` and adds
`CLIENT_URL` when set. This is CORS, not an authentication bypass: the
handshake still requires a valid session token.

The origin gate in `allowRequest` is the acceptance side of the same list
(R7.7): a handshake whose `Origin` is present but unlisted is refused on
both the polling and the WebSocket transport. A missing `Origin` — the
non-browser-client case — is admitted, matching Socket.IO's own default;
for those clients the session token remains the gate.

- `config/socket.js` — symbol `BUNDLED_APP_ORIGIN`
- `config/socket.js` — symbol `allowedSocketOrigins`
- `config/socket.js` — symbol `setupSocketIO`
- `config/socket.js` — symbol `verifySessionToken`
- `tests/socket-cors-bundled.test.mjs` — test `T1: CLIENT_URL unset — polling GET with Origin wire-bundled://app gets ACAO`
- `tests/socket-cors-bundled.test.mjs` — test `T3: hostile origins get no Access-Control-Allow-Origin`
- `tests/socket-cors-bundled.test.mjs` — test `T4: authenticated polling-only connects with a valid session token`
- `tests/socket-cors-bundled.test.mjs` — test `T7: polling accepted without an Origin header (non-browser clients)`
- `tests/socket-cors-bundled.test.mjs` — test `T9: polling with a hostile origin is refused at the accept gate`
- `tests/socket-cors-bundled.test.mjs` — test `T10: WebSocket upgrade with a hostile origin never upgrades`
- `tests/socket-cors-bundled.test.mjs` — test `T11: CLIENT_URL origin accepted at the gate; Origin-less WebSocket still upgrades`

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

## Credential writes go through the atomic path

`changeCredentialsV3` is the only exported password-hash writer that rewrites an
existing account's credentials, and it bumps `users.token_version` in the same
transaction as the identity re-wrap. There is no legacy scheme-1/2 credential
migration path and no raw-password `updatePassword` helper (removed in
11-pre-A because it bypassed the identity re-wrap). A guard test pins the
remaining exported writers (`createUser`, `changeCredentialsV3`)
as the only ones.

- `services/user.service.js` — symbol `changeCredentialsV3`
- `tests/password-writer-guard.test.mjs` — test `guard: updatePassword is gone from services/user.service.js`
- `tests/password-writer-guard.test.mjs` — test `guard: the only exported password_hash writers are createUser, changeCredentialsV3`
- `tests/token-version.test.mjs` — test `changeCredentialsV3 bumps token_version and reports the new value`
- `tests/token-version-socket-disconnect.test.mjs` — test `after password change, reconnect with NEW token from changeCredentialsV3 result`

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

Every server-side expiry (JWTs, email/2FA codes, share links, rate-limit
windows, device pruning) runs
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
- `tests/clock.test.mjs` — test `integration (child): share link and challenge code expire on effective time and are not revived by a backwards jump`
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
  `authKey` is itself a login credential — a scheme-3 account logs in with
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
- `tests/credentials/f12-server-fresh.test.mjs` — test `fresh DB: register with auth_key, kdf-params serves the real salt, login works, raw password never does`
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
tied to the password. Recovery Key enrolment (roadmap 11.2) and Recovery
Key login (roadmap 11.3) are the only way back without the password: they
exist and are documented in the next two sections. Email 2FA on such an account
is refused with a documented message rather than silently skipped. With
`EMAIL_ENABLED=true`, email stays required everywhere it was.

- `services/user.service.js` — symbol `createUser`
- `tests/credentials/invites.test.mjs` — test `email-optional: an account without an email registers, signs in and stores NULL`
- `tests/credentials/invites.test.mjs` — test `email-optional: the admin user list shows the missing email as null`
- `tests/credentials/invites.test.mjs` — test `email-optional: TOTP can be enrolled by an account with no email`
- `tests/credentials/invites.test.mjs` — test `email-optional: Email 2FA is refused for an email-less account with the documented message`
- `tests/credentials/invites.test.mjs` — test `email ON: email stays required for registration and admin-created accounts`

## Recovery Key (11.2 enrolment)

Enrolment stores, per account, only the SHA-256 of the 32-byte
`recoveryAuthKey` plus the wrapped identity record (version/iv/ciphertext)
bound to the identity public key. The server never receives the Recovery
Key itself or the HKDF wrap key derived from it; only `recoveryAuthKey`
(base64) and the wrapped record travel in the enrolment request.
Replacing the record atomically replaces the stored auth hash, so the
previous Recovery Key's auth output no longer matches. Rotating the
identity key **atomically replaces** the recovery record in the same
transaction: the replacement is bound to the new identity public key and
carries a new auth hash (a rotation with an existing record requires
`new_recovery_key`; old public key, malformed record or a reused auth key
are refused and roll back), while a record-less rotation still works and may
install an optional record. The enrolment upsert re-reads the identity public
key inside its own transaction (timing-safe against the caller's value) and
writes that in-transaction value, so a rotation committing while the awaited
password/second-factor proof is still running can never leave a record
bound to the old identity key. The existing
`trg_recovery_keys_public_key_write_once` trigger was adjusted for this: it
allows the row's public key to move only to a key already present in
`identity_keys` for that user, still refusing arbitrary direct changes (no
new trigger, table or column). By design, anyone holding the Recovery Key plus a copy of the
server data can read whatever the identity key can read, and losing both
the password and the key loses the encrypted history — the server cannot
recover either. **13.2b adds one guard:** while `secret_key_enabled = 1`,
`DELETE /api/me/recovery-key` is refused with **409 `recovery_key_required`**
(`This account uses a Secret Key. Turn it off before removing the Recovery
Key.`), before any write and without a `recovery_key_removed` event; the row
stays intact. After the Secret Key is disabled, DELETE succeeds and records
`recovery_key_removed` as before. An account with a Secret Key therefore
always has a recovery path (the schema also refuses `secret_key_enabled = 1`
without a row). This section covers enrolment only; how the key turns into
a new password is the next section (roadmap 11.3).

- `services/recoveryKey.service.js` — symbol `hashRecoveryAuthKey`
- `services/recoveryKey.service.js` — symbol `deleteRecoveryKey`
- `tests/recovery-key-ui-browser.test.mjs` — test `recovery network capture: full set-up sends neither key nor wrap key in any form`
- `tests/recovery-key-server.test.mjs` — test `recovery server: logs contain no recovery secret material`
- `tests/recovery-key-server.test.mjs` — test `recovery server: replace changes the stored auth hash (old key invalidated)`
- `tests/recovery-key-server.test.mjs` — test `recovery server: identity rotation atomically replaces the recovery record with one bound to the new key`
- `tests/recovery-key-server.test.mjs` — test `recovery server: a record-less rotation needs no new key, and an optional one is installed`
- `tests/recovery-key-server.test.mjs` — test `recovery server: rotation requires a valid, different new_recovery_key when a record exists`
- `tests/recovery-key-server.test.mjs` — test `recovery server: a rotation during the password proof cannot leave a record bound to the old key`
- `tests/secret-key-server.test.mjs` — test `secret-key server: rotate changes the Secret Key with CAS/event/revocation; disable returns to zero slot; Recovery Key delete is refused while on and allowed after`
- `tests/recovery-key-server.test.mjs` — test `recovery server: rotation rollback leaves identity and recovery record untouched`
- `tests/recovery-key-server.test.mjs` — test `recovery server: a failed replacement write during rotation rolls back the identity too`

## Recovery Key login (11.3/11.4)

The Recovery Key is the only credential that can replace a forgotten
password. The flow is three unauthenticated calls; no step issues a session
until the last one, and the Recovery Key never leaves the browser as such —
it sends only the derived `recoveryAuthKey` (base64, 32 bytes), whose
SHA-256 the server compares with `recovery_keys.recovery_auth_hash`.

- **`POST /api/auth/recovery/start`** looks the account up by username and
  compares the supplied hash in constant time. A username that does not
  exist, an account with no recovery record, and a wrong key are ONE
  response: status 401 and the byte-identical body
  `{"error":"Recovery failed. Check the username and the Recovery Key.","code":"recovery_failed"}`,
  produced after the same number of database reads (one joined account
  query) and the same one hash comparison (dummy hash when there is
  nothing to compare). The measured median of the three shapes stays
  within a 0.6 ms spread locally and the test allows 15 ms. If the account
  has TOTP, or Email 2FA and email delivery is enabled, the step returns a
  one-time second-factor challenge instead of a ticket; with email delivery
  disabled an Email-2FA account is refused (fail closed) with a documented
  message that names the admin `totp reset` escape hatch. Accounts without
  a second factor get a ticket immediately: holding the Recovery Key is the
  whole proof.
- **`POST /api/auth/recovery/verify-2fa`** verifies TOTP codes, TOTP
  recovery codes and Email 2FA codes with the same rules as login —
  single-use TOTP steps (`totp_secrets.last_accepted_step`), single-use
  recovery codes, the 10-minute email challenge — but its failures are
  counted in a **separate guard namespace** stored in `recovery_attempts`
  (five failures, then a 15-minute lockout, exactly the login numbers). A
  recovery brute force therefore cannot lock normal login, and a login
  lockout cannot block recovery; both directions are pinned by tests.
  Each failure on a real challenge — which can only exist after a correct
  Recovery Key — writes a `recovery_2fa_failed` security event.
- **`POST /api/auth/recovery/complete`** takes a single-use ticket plus the
  new password (as `new_auth_key` + a fresh `new_kdf_salt` + iterations)
  and the identity private key re-wrapped under the new password, plus the
  replacement Recovery Key record as
  `new_recovery_key:{recovery_auth_key, record:{version, iv, ciphertext},
  identity_public_key}`. ONE transaction: CAS-consume the ticket (unused and
  unexpired), refuse a reused salt, CAS the credentials on the old password
  hash, re-wrap the SAME identity (the wrapper cannot carry a public key, and
  a request that names one is refused), CAS-replace the recovery record the
  flow was verified against with the new record (`/complete` always requires
  `new_recovery_key` because a ticket exists only when a record does; its
  `identity_public_key` must equal the
  current identity key, its `recovery_auth_key` must hash differently from
  the old one, and a Replace mid-flow keeps the newer record and rolls the
  completion back), clear `must_change_password`, bump `token_version`
  (every old session is revoked), delete the flow row and any other
  in-flight recovery/login state, and write the `recovered` security event
  (11.4 added no event kind). **13.2b:** for an account with
  `secret_key_enabled = 1`, `/complete` requires `new_secret_key: true`;
  absent/`false` is 409 `secret_key_required` and leaves the ticket, account
  and recovery row untouched; for an account with the flag off, any
  `new_secret_key` property (even `false`) is 400 `secret_key_not_enabled`
  and also leaves the ticket untouched; the shipped client omits the field on
  the zero-slot attempt. A forced completion records `secret_key_recovery_reset`
  in the same transaction as `recovered`. Nothing commits on failure; in particular a
  failed replacement write rolls back the password, wrapper, ticket
  consumption and old record. The response is a normal session token, so the
  user lands signed in with the recovered identity. The ticket lives 30
  minutes (`RECOVERY_TICKET_TTL_MINUTES`), pinned by test `recovery login: a
  ticket lasts 30 minutes on the effective clock (valid at 29, expired at
  31)`.

On the client (`public/js/crypto/recovery-service.js`,
`public/js/core/auth.js`) the Recovery Key text never appears in a request,
in storage or in the console: `beginRecoveryLogin` sends exactly
`{username, recovery_auth_key}`. `prepareRecoveryLogin` parses the key,
unwraps the server's record locally, checks the unwrapped identity private
key against the account's public key, re-wraps the SAME PKCS#8 under the new
password with a fresh salt, decrypts its own wrapper once to prove it
round-trips, generates a fresh Recovery Key, wraps the identity into the new
record bound to the same public key and round-trip self-checks it, and
derives both new auth keys — all locally, with **no network request**. Only
then does the UI show the new key and require retyping 3 chosen groups;
`submitRecoveryLogin` is the only call that sends `{ticket, new_auth_key,
new_kdf_salt, new_kdf_iterations, identity, new_recovery_key}` (and, only
after a confirmed forced retry, `new_secret_key: true`), and its
`new_recovery_key` contains only `{recovery_auth_key, record,
identity_public_key}` (no key text, raw key, wrap key or PKCS#8; the auth key
is the derived value). The 13.2b service layer adds the forced-new-Secret-Key
retry (`prepareRecoveryLogin` with `secretKeyBytes`, `reuseRecoveryKey`,
`confirmSecretKey`; `confirmation_required`/`invalid_pending` local refusals;
the forced flow keeps the same new Recovery Key and salt) while the 13.3 UI
shows the loss warning and re-type confirmation. Every buffer the service owns is zeroed on success and
on failure. A wrong key, a tampered record or a wrapper that fails the
self-check refuses locally with one generic message and posts nothing; a
wrong retype posts nothing either. The login card offers "Forgot password?
Use your Recovery Key". A definitive 4xx refusal re-enables the new-key card
and keeps the pending key for retry; a network/5xx/`invalid_ticket` failure
may have committed, so the UI tells the user the new password/key may already
be active and sends them to sign in. After a completed recovery the app
adopts the returned session, suppresses the "was this you?" notice for the
user's own recovery, and goes straight to the app — the 11.3 forced
new-key dialog/acknowledgement was removed (there is nothing to force: the
record was replaced atomically by the same commit). The rotation client
helpers (`prepareRotationRecoveryKey`, `submitIdentityRotation`) follow the
same local-prepare pattern, with the new record bound to the NEW identity
public key (the old public key cannot open it) and `new_recovery_key`
attached to the rotation request; identity rotation has no product UI here.

Stored material: challenges and tickets are 256-bit opaque tokens whose
SHA-256 is all `recovery_attempts` keeps (plus method, effective-clock
expiry, the verified `recovery_auth_hash` for the CAS, and the recovery
namespace guard counters); the Recovery Key, the new auth key, the wrapped
identity and the unused second-factor codes never enter the log. The flow
row is deleted on completion and the recovery record is atomically replaced;
deleting the account cascades both. Rate limiting: 20 starts per IP per 10 minutes, a
per-username budget of 100 starts per hour (load bound only — there is
deliberately NO hard per-account start lock, because the key has 256 bits
and a hard lock would let an attacker deny recovery to an account it does
not own), 20 verifications and 20 completions per IP per 10 minutes; the
second-factor lockout above is the only account-level lock.

Limits: whoever holds both the Recovery Key and a copy of the server
database can decrypt what the identity key can decrypt, so a database leak
plus a key leak is fatal to confidentiality by design. Recovery does not
recover history if the identity private key was never wrapped for that
account (no identity means no recovery record). An attacker who has the
key but not the second factor gets only the lockout and the
`recovery_2fa_failed` event; an attacker who has neither gets the generic
401. The timing claim covers the start step's three failure shapes only,
with the method above — microsecond-level differences are not excluded.

- `services/recoveryLogin.service.js` — symbol `startRecovery`
- `services/recoveryLogin.service.js` — symbol `verifySecondFactor`
- `services/recoveryLogin.service.js` — symbol `completeRecovery`
- `services/recoveryKey.service.js` — symbol `validateNewRecoveryKeyPayload`
- `services/totp.service.js` — symbol `verifyTotpOrRecovery`
- `middleware/rateLimiter.js` — symbol `recoveryStartRateLimiter`
- `tests/recovery-login-server.test.mjs` — test `recovery login: unknown user, no record and a wrong key are one identical generic 401`
- `tests/recovery-login-timing.test.mjs` — test `recovery start: unknown user, no record and wrong key are indistinguishable by timing`
- `tests/recovery-login-server.test.mjs` — test `recovery login: no second factor completes in one transaction and spends the key`
- `tests/recovery-login-server.test.mjs` — test `recovery login: a ticket is single-use`
- `tests/recovery-login-server.test.mjs` — test `recovery login: a ticket past its expiry is refused`
- `tests/recovery-login-server.test.mjs` — test `recovery login: a ticket lasts 30 minutes on the effective clock (valid at 29, expired at 31)`
- `tests/recovery-login-server.test.mjs` — test `recovery login: reusing the current salt is refused without consuming the ticket`
- `tests/recovery-login-server.test.mjs` — test `recovery login: replacing the Recovery Key mid-flow keeps the newer record and refuses the stale ticket`
- `tests/recovery-login-server.test.mjs` — test `recovery login: the identity public key cannot be changed by recovery`
- `tests/recovery-login-server.test.mjs` — test `recovery login: new_recovery_key is required and malformed/reused/mismatched values are refused without consuming the ticket`
- `tests/recovery-login-server.test.mjs` — test `recovery login: a failed replacement write rolls back password, wrapper, ticket and old record`
- `tests/recovery-login-server.test.mjs` — test `recovery login: TOTP failures use the recovery guard, not the login guard`
- `tests/recovery-login-server.test.mjs` — test `recovery login: a valid recovery code is accepted as the second factor`
- `tests/recovery-login-server.test.mjs` — test `recovery login: a valid TOTP code completes the recovery`
- `tests/recovery-login-server.test.mjs` — test `recovery login: a second start replaces the older ticket`
- `tests/recovery-login-server.test.mjs` — test `recovery login: Email 2FA with email delivery off fails closed and sends nothing`
- `tests/recovery-login-server.test.mjs` — test `recovery login: Email 2FA delivers a real code, binds it to this recovery and reuses the email guard`
- `tests/recovery-login-server.test.mjs` — test `recovery login: the start step has its own rate limiter`
- `tests/recovery-login-server.test.mjs` — test `recovery login: flow rows cascade away with the account`
- `public/js/crypto/recovery-service.js` — symbol `beginRecoveryLogin`
- `public/js/crypto/recovery-service.js` — symbol `prepareRecoveryLogin`
- `public/js/crypto/recovery-service.js` — symbol `submitRecoveryLogin`
- `public/js/crypto/recovery-service.js` — symbol `prepareRotationRecoveryKey`
- `public/js/crypto/recovery-service.js` — symbol `submitIdentityRotation`
- `public/js/core/auth.js` — symbol `renderRecoveryNewKey`
- `tests/recovery-login-client.test.mjs` — test `client recovery login: start sends only the derived recovery auth key`
- `tests/recovery-login-client.test.mjs` — test `client recovery login: prepare builds the new key record locally and sends NOTHING`
- `tests/recovery-login-client.test.mjs` — test `client recovery login: submit sends the exact /complete shape with new_recovery_key and no key material`
- `tests/recovery-login-client.test.mjs` — test `client recovery login: a wrong key or tampered record refuses locally and sends nothing`
- `tests/recovery-login-client.test.mjs` — test `client recovery login: rotation helper binds the new record AAD to the NEW public key`
- `tests/recovery-login-ui-browser.test.mjs` — test `recovery login UI: fresh profile recovers with the key, shows the new key before /complete, keeps history`
- `tests/recovery-login-ui-browser.test.mjs` — test `recovery login UI: leaving before confirming the new key keeps the old password and old key valid`
- `tests/recovery-login-ui-browser.test.mjs` — test `recovery login UI: TOTP second factor cannot be skipped, wrong code keeps the flow, new key confirms before commit`

## Secret Key server enforcement and client service (13.2b, flag off by default)

ROADMAP 13.2b ships the Secret Key state machine and the client service layer;
13.2c makes `SECRET_KEY_UPGRADE_ENABLED` a kill switch for new exposure only
and adds strict flag parsing plus ordering/writer guards. No product UI ships.
`SECRET_KEY_UPGRADE_ENABLED` is `false` in `.env.example`; with the flag off,
`POST` (enable) and `PUT` (rotate) `/api/me/secret-key` are not mounted and
return an ordinary 404, while `DELETE` (disable) stays mounted. No new account
can be set to 1 while the flag is off, no response returns `secret_key_enabled`,
and new accounts stay at 0; production allowlists, the event-kind set and the
response-non-disclosure shape are pinned by
`tests/secret-key-absence.test.mjs` and by the flag-off/flag-toggle tests
below.

- **The kill switch for new exposure cannot lock an existing Secret Key
  account out.** `SECRET_KEY_UPGRADE_ENABLED=false` gates only `POST` (enable)
  and `PUT` (rotate) in `routes/me.routes.js` (both 404 for anonymous and
  authenticated callers); `controllers/me.controller.js`
  `handleSecretKeyChange` also returns 404 for non-disable modes as defence in
  depth. `DELETE /api/me/secret-key` (disable) is always mounted with the same
  `authenticate`, `secretKeySettingsRateLimiter`, current-password/TOTP proof
  and atomic transaction in both flag states: anonymous is 401, an
  authenticated no-Secret-Key account gets the post-auth 409 `not_enabled`,
  and an existing Secret Key account disables successfully to the zero-slot
  credentials, receiving a fresh token with the old token revoked. With the
  flag off, an existing `secret_key_enabled = 1` account still logs in with its
  Secret Key (zero-slot login stays a generic 401), still reads the same
  `kdf-params`, still runs recovery `/start` and `/complete` under the
  two-sided `new_secret_key` rule (flag-1 account requires `true`; flag-0
  account refuses any presence with 400 `secret_key_not_enabled`), still gets
  409 `recovery_key_required` on `DELETE /api/me/recovery-key` while enabled,
  and still rotates its identity with the flag preserved. Toggling the flag on
  the same database never rewrites account/identity/recovery rows.
  Pinned by:

- `tests/secret-key-server.test.mjs` — test `secret-key server: flag off mounts only DELETE /secret-key (POST/PUT 404; 401 anonymous; post-auth 409 not_enabled without a key)`
- `tests/secret-key-server.test.mjs` — test `secret-key server: toggling the flag off on an existing database keeps Secret Key login/recovery/disable working; POST/PUT stay 404`
- `tests/secret-key-server.test.mjs` — test `secret-key server: login, kdf-params and recovery start expose no Secret Key state and fail generically for flag-0 and flag-1 accounts`
- `tests/secret-key-server.test.mjs` — test `secret-key server: /complete on a flag-1 account requires new_secret_key:true, keeps the ticket on 409, then atomically resets credentials and events`
- `tests/secret-key-server.test.mjs` — test `secret-key server: /complete on a flag-0 account refuses new_secret_key:false/true with 400 and the field-less shipped flow still succeeds`
- `tests/secret-key-server.test.mjs` — test `secret-key server: identity rotation while flag=1 atomically replaces identity and Recovery Key, preserving the Secret Key state`
- `tests/secret-key-absence.test.mjs` — test `13.2b flag-off Secret Key: new accounts store secret_key_enabled 0 and every API response carries no Secret Key state`

- **Strict startup parsing of the kill switch.** `utils/envFlags.js`
  (`parseStrictBooleanEnv`, `nearMissSecretKeyUpgradeEnvNames`,
  `readSecretKeyUpgradeEnabled`) is dependency-free and runs in `server.js`
  after `dotenv`/`prepareFirstRunSecrets()` and before
  `require('./config/constants.js')` (which re-reads the same helper). Unset,
  empty or whitespace-only means `false`; exactly `true` or `false` after
  trimming means that boolean; every other value (for example `TRUE`, `False`,
  `1`, `yes`, `on`, `off`, `ture`) is a FATAL exit naming
  `SECRET_KEY_UPGRADE_ENABLED` and its accepted values, never echoing the
  value and never falling back. Any environment variable whose uppercased name
  with non-alphanumerics removed starts with `SECRETKEYUPGRADE` but is not the
  exact canonical name is FATAL naming the offending variable and the correct
  name; unrelated variables are ignored. Pinned by:

- `utils/envFlags.js` — symbol `parseStrictBooleanEnv`
- `utils/envFlags.js` — symbol `nearMissSecretKeyUpgradeEnvNames`
- `utils/envFlags.js` — symbol `readSecretKeyUpgradeEnabled`
- `server.js` — symbol `readSecretKeyUpgradeEnabled`
- `tests/secret-key-flag-parsing.test.mjs` — test `flag parsing: unset/empty/whitespace and exact true/false after trim load with the expected boolean`
- `tests/secret-key-flag-parsing.test.mjs` — test `flag parsing: every non-boolean value is FATAL naming the variable and accepted values, never echoing the value`
- `tests/secret-key-flag-parsing.test.mjs` — test `flag parsing: near-miss environment names are FATAL naming the offending name and the correct name`
- `tests/secret-key-flag-parsing.test.mjs` — test `flag parsing: unrelated environment variables are ignored (values never validated by the flag parser)`
- `tests/secret-key-flag-parsing.test.mjs` — test `flag parsing: server.js validates the flag before requiring config/constants.js, and the helper is dependency-free`

- **State-machine invariant after every step, refused steps byte-unchanged.**
  The ordering test drives six account orderings covering Recovery Key
  setup/replace/remove, recovery `/start`+`/complete` in both flag states
  (including refused flag-0 `new_secret_key` and refused flag-1 missing key),
  identity rotation, enable/rotate/disable, idempotent Recovery Key removal
  and admin account deletion (including refused non-admin and wrong-admin-key
  attempts). After every step raw SQL asserts the global invariant
  `secret_key_enabled = 1` implies a matching `recovery_keys` row, and
  successful steps are checked against raw user/identity/recovery rows. Every
  refused step asserts the account/identity/recovery rows byte-identical via
  `SELECT *`, the event/attempt snapshot unchanged and tracked state
  unmutated. Pinned by:

- `tests/secret-key-server.test.mjs` — test `secret-key state machine: many orderings of recovery setup/replace/remove, /complete, identity rotation, enable/rotate/disable, and account deletion preserve the flag=>recovery invariant and leave refusals byte-unchanged`
- `tests/secret-key-server.test.mjs` — test `secret-key server: raw SQL triggers refuse 0->1 without a Recovery Key, allow it with a row, and never block account deletion`

- **All production writers to the Secret Key state and Recovery Key rows are
  inventory-gated.** The static guard scans production JavaScript for
  `INSERT`/`UPDATE`/`DELETE` on `recovery_keys` and for writes to
  `users.secret_key_enabled`, and requires every hit to match an explicit
  allowlist entry (file + function + operation + expected count + reason):
  `controllers/me.controller.js` `rotateIdentityKey` (UPDATE and INSERT
  `recovery_keys`), `services/recoveryKey.service.js` `upsertRecoveryKey`
  (INSERT) and `deleteRecoveryKeyRow` (DELETE),
  `services/recoveryLogin.service.js` `completeRecovery` (UPDATE), and
  `services/secretKey.service.js` `changeSecretKey` (UPDATE
  `users.secret_key_enabled`). A new writer or an extra writer in an allowed
  function fails; the positive control plants writers and a count change in a
  temporary copy and requires both failures. Pinned by:

- `tests/secret-key-writer-guard.test.mjs` — test `secret-key writer guard: allowlist entries are explicit (file + function + operation + count + reason)`
- `tests/secret-key-writer-guard.test.mjs` — test `secret-key writer guard: production writer inventory matches the allowlist exactly`
- `tests/secret-key-writer-guard.test.mjs` — test `secret-key writer guard: positive control — a planted writer fails the allowlist and a count change inside an allowed function fails too`

- **Schema invariant:** the flag cannot be turned on by direct SQL on insert
(`secret_key_enabled cannot be set on insert`), and a direct `0 -> 1` update
is refused unless a `recovery_keys` row exists
(`secret_key_enabled requires a recovery_keys row`); account deletion is not
blocked. The enable service re-checks the same prerequisite in its
transaction. Pinned by `tests/secret-key-server.test.mjs` — test `secret-key
server: raw SQL triggers refuse 0->1 without a Recovery Key, allow it with a
row, and never block account deletion`, and by
`tests/secret-key-absence.test.mjs` — test `13.2b Secret Key schema: rejects
any non-zero secret_key_enabled, any non-3 scheme, and flag 1 without a
recovery row`.
- **Enable / rotate / disable are one atomic transaction.** The service
(`services/secretKey.service.js`, `changeSecretKey`) pre-checks the current
state and the Recovery Key prerequisite (enable/rotate; disable does not
require one), then CASes `users` on `(auth_scheme = 3, password_hash,
secret_key_enabled)` and `identity_keys` on `(public_key,
encrypted_private_key)`, writes the security event in the same transaction,
bumps `token_version` and returns the fresh session token; a stale wrapper or
user row rolls everything back (409 `conflict`), never leaving `password_hash`
and the wrapper disagreeing. On success the old token is revoked (401) and
the user's sockets are disconnected; the response is the session shape with
`auth_scheme: 3` and no `secret_key_enabled`. Pinned by
`tests/secret-key-server.test.mjs` — tests `secret-key server: enable
refusals leave the account byte-unchanged; enable commits atomically, writes
one event and revokes old sessions` and `secret-key server: rotate changes
the Secret Key with CAS/event/revocation; disable returns to zero slot;
Recovery Key delete is refused while on and allowed after`, and by
`tests/secret-key-service.test.mjs` — test `secret-key service: a stale
identity wrapper rolls back the users update, flag and event (CAS
atomicity)`.
- **Current-credential proof and non-enumeration.** The handlers
(`controllers/me.controller.js`) require `current_auth_key`; a raw password
field is 400 `raw_password_rejected` and a missing current key is 400
`Current password is required`. A wrong password or Secret Key is one generic
401 `Current password or Secret Key is incorrect.`; when TOTP is enrolled,
the code is verified through the shared `verifyTotpOrRecovery` guard **before
any Secret Key state check**, and state errors (`already_enabled`,
`not_enabled`, `no_identity`, `identity_v1`, `conflict`,
`recovery_key_required`, `salt_reuse`, `credentials_unchanged`) appear only
after the credential/2FA proof. A dedicated
`secretKeySettingsRateLimiter` (own namespace, 10 requests per 10 minutes per
user) covers all three methods and does not touch the Recovery Key settings
budget. Pinned by `tests/secret-key-server.test.mjs` — tests `secret-key
server: raw password fields are rejected and TOTP is verified before any
state check`, `secret-key server: wrong/missing TOTP codes lock the shared
guard (429), including recovery-key DELETE`, `secret-key server: the
dedicated limiter allows 10 settings attempts, then 429s all three methods
without touching the recovery-key budget`, and `secret-key server: login,
kdf-params and recovery start expose no Secret Key state and fail generically
for flag-0 and flag-1 accounts`; and by
`tests/secret-key-service.test.mjs` — test `secret-key service: direct enable
refusals (missing/mismatched recovery row, salt reuse, unchanged credentials,
expected key) leave state untouched`.
- **Recovery `/complete` forces a new Secret Key when the account has one.**
`new_secret_key` is an optional boolean; absent means `false`; any non-boolean
is 400 `invalid_request`. With `secret_key_enabled = 1`, absent/`false` is
409 `secret_key_required` (`This account has a Secret Key. Create a new one
to finish recovering.`) and **the ticket is not consumed and no row, event or
attempt changes**, so a retry within the ticket lifetime can succeed. With
`secret_key_enabled = 0`, any presence of the property (even `false`) is 400
`secret_key_not_enabled`; the shipped client omits it on the zero-slot
attempt, so the flag-0 flow is unchanged. On success the single transaction
resets the credentials, consumes the ticket, atomically replaces the
Recovery Key record, writes `recovered`, and additionally writes
`secret_key_recovery_reset` for the forced path; the old password, old Secret
Key and old Recovery Key stop working and other sessions are revoked. Pinned
by `tests/secret-key-server.test.mjs` — tests `secret-key server: /complete
on a flag-1 account requires new_secret_key:true, keeps the ticket on 409,
then atomically resets credentials and events` and `secret-key server:
/complete on a flag-0 account refuses new_secret_key:false/true with 400 and
the field-less shipped flow still succeeds`, and by
`tests/secret-key-service.test.mjs` — test `security events: Secret Key
lifecycle kinds are allowlisted, capped per kind at 20, and carry only
kind/created_at`.
- **A Recovery Key cannot be removed while a Secret Key is on.** `DELETE
/api/me/recovery-key` returns 409 `recovery_key_required` before any write
and writes no `recovery_key_removed` event; the row stays intact. After the
Secret Key is disabled the DELETE succeeds and records the removal event as
before, so an account with a Secret Key always keeps its recovery path.
Pinned by `tests/secret-key-server.test.mjs` — test `secret-key server:
rotate changes the Secret Key with CAS/event/revocation; disable returns to
zero slot; Recovery Key delete is refused while on and allowed after`.
- **Identity rotation preserves the Secret Key state.** A rotation while
`secret_key_enabled = 1` leaves the flag on and atomically replaces the
Recovery Key record under the existing 11.4 rule (the account always has a
record, so the record-bearing requirement applies); a rotation cannot leave a
flag-1 account without a record or change the flag. Pinned by
`tests/secret-key-server.test.mjs` — test `secret-key server: identity
rotation while flag=1 atomically replaces identity and Recovery Key,
preserving the Secret Key state`.
- **The client service layer never sends or stores the Secret Key itself.**
`public/js/crypto/secret-key-service.js` parses and validates the text
locally, derives the old and new credentials, fetches/decrypts the identity,
re-wraps it, round-trip self-checks the new wrapper and public key, and only
then calls the service-level confirmation callback and sends the request.
Only the derived `authKey` (and the standard wrapper fields) travel; no key
text, raw key, wrap key or PKCS#8 is sent or logged, and the module imports no
browser-storage write helper: it only clears the cached unlock key
best-effort (a failed purge does not fail the change; it falls back to a
fresh `/api/me` token) and never mutates global auth state. The module is not
imported by production UI in 13.2b (unused guard). Pinned by
`tests/secret-key-client.test.mjs` — tests `secret-key
service: enable happy path - allowed body shape, no secrets, new wrapper
opens under new slot, purge via electron`, `secret-key service: no Secret Key
material in storage or console`, `secret-key service: a committed change
succeeds when the unlock-key purge fails, and falls back to the fresh token
for the user id`, `secret-key service: enable with wrong re-typed key throws
confirmation_mismatch and never POSTs`, `secret-key service: enable callback
returning true is not a valid re-type (confirmation_mismatch)` and
`secret-key service: rotate wrong current Secret Key -> local failure, no
POST`; and by
`tests/secret-key-unused-guard.test.mjs` — test `unused guard: only the
13.2b modules import secret-key.js and nothing imports
secret-key-service.js`; and by the E2E scan of localStorage, raw database,
server log and client console in `tests/secret-key-e2e.test.mjs` below.
- **Forced recovery retry reuses the pending new Recovery Key and requires
confirmation.** `prepareRecoveryLogin({secretKeyBytes, reuseRecoveryKey,
confirmSecretKey})` reuses the pending Recovery Key/salt/auth key, re-wraps
the identity under the new Secret Key, self-checks, and records
`secretKeyConfirmed` only when the callback returns the shown key text;
`submitRecoveryLogin` sends `new_secret_key: true` only for a confirmed forced
pending. A missing confirmation refuses locally with `confirmation_required`
and sends nothing; a malformed/cross-account reuse refuses `invalid_pending`
without mutating the old pending; the zero-slot initial attempt omits
`new_secret_key`. Pinned by `tests/secret-key-client.test.mjs` — tests
`recovery: zero-slot initial prepare submits without new_secret_key`,
`recovery: forced new Secret Key retry reuses the same Recovery Key and
requires confirmation`, `recovery: missing confirmSecretKey in forced flow
throws confirmation_required and sends nothing`, and `recovery: malformed
reuse pending fails invalid_pending and does not mutate the old pending`.
- **End-to-end:** `tests/secret-key-e2e.test.mjs` — test `secret-key e2e:
real server + real client service cover enable, login, rotate, forced
recovery and disable` runs a real flag-on server with the real `auth`,
`identity-service`, `secret-key-service`, `recovery-service` and
`secret-key` modules through register → zero-slot login → recovery enrolment
→ enable → zero-slot refusal / Secret-Key login → rotate → forced recovery
409 (state unchanged) → forced retry with the same Recovery Key → disable →
recovery removal, and scans the raw database, server log, client console and
localStorage for Secret Key material (none found).

Limits and accepted debt: the server cannot cryptographically verify that the
new `authKey`/wrapper were derived with a non-zero Secret Key slot; enable,
rotate and the forced recovery reset are client-attested, backed by the new
salt, wrapper and `authKey` the server does see (the client self-check is the
only check available). The flag is off by default; there is no UI, no UI caller
for the 13.3a dark storage layer in 13.2b/13.2c (13.3b adds the login UI
caller; see the next sections), no `POST /api/me/reauth` and no
`GET /api/me/secret-key` in 13.2b/13.2c. 13.2c's kill switch gates only
new exposure: turning it off does not
revoke, disable or lock out existing Secret Key accounts, does not erase or
rewrite their rows, and does not block login, recovery, identity rotation or
disable. Strict parsing covers only `SECRET_KEY_UPGRADE_ENABLED`; other boolean
environment flags keep their older loose parsers (silent-default debt) and were
not changed here. There is no concurrent delete-vs-enable race test: the
state-machine test covers sequential orderings, while the concurrent case
relies on better-sqlite3's single synchronous connection and check/write in one
transaction (§7.3 of `docs/SECRET_KEY_DESIGN.md`); multi-process writers are
not tested. The writer guard is a static regex allowlist, not a SQL sandbox;
the schema triggers remain the database backstop. Email-2FA-only accounts
follow the existing password-only convention for enable/rotate (accepted
debt); TOTP accounts are verified before state checks.
`docs/SECRET_KEY_DESIGN.md` §14 records these deviations.

## Secret Key bundled storage and IPC (13.3a, dark)

ROADMAP 13.3a ships only the bundled Electron Secret Key storage layer and
IPC, dark: `electron-client/secret-keys.js`, the three
`identity:store-secret-key` / `identity:get-secret-key` /
`identity:clear-secret-key` channels, the preload methods and
`server:erase-local-data` cleanup. There is no UI, no renderer caller and no
`public/` change in 13.3a; 13.3b adds the login caller described in the next
section, while Settings/recovery UI remains 13.3c/13.3d.

The store is one base64 `safeStorage` ciphertext per
`<origin>::<trimmed lowercased username>` in `identity-secret-keys.json` under
Electron's `userData` (distinct from `identity-unlock-keys.json`), written
only on a protected `safeStorage` backend. Store and get fail closed on
`basic_text`/`unknown`, async-unavailable and Linux v10 ciphertext, and prune
stale v10-prefixed records on load/read; there is no weak fallback. Main
process validation is shape-only — a non-empty string of at most 64
characters from `[A-Za-z0-9-]`, no checksum or format parsing (the renderer's
`public/js/crypto/secret-key.js` parser remains authoritative) — and a
refused or failed attempt never overwrites or deletes an existing record.
Store encryption is awaited before the store is loaded; in
`electron-client/secret-keys.js` the post-encrypt trusted-sender/current-origin
re-check and the load/prune/set/save section then run with no await between
them, so a clear or origin-record erase that completes while encryption is
pending is not undone by a stale copy, and a server-origin change during the
pending encryption writes nothing. A `shouldReEncrypt` write in `getSecretKey`
happens only when the latest stored record still equals the exact ciphertext
that was read before decrypting, so it never recreates a cleared record or
overwrites a replacement written while re-encryption was pending.

Only the bundled app's top frame at the exact bundled app origin
(`bundledSecretKeySenderIsTrusted`) can reach the three handlers, and its
claimed origin must exactly equal the connected server origin
(`getStoreOrigin()`); the record id is derived from that current origin, never
from the claimed value. Server pages, the connect screen, foreign hosts/ports,
subframes, malformed URLs and server-loaded (non-bundled) mode are all refused
without store access. Clear is idempotent and works on unprotected storage;
store/get do not. "Forget on this device", save-after-login and clear-on-disable
callers are 13.3 UI; 13.3b adds only the login read/save/forget caller (next
section), while Settings and disable callers remain 13.3c/13.3d. The erase action removes only exact
`<origin>::`-prefixed records for the erased origins, reports
`removed_secret_keys`, and leaves the unlock-key file untouched; plain
`server:forget` keeps stored Secret Key records. Debug log lines are fixed
reason tokens emitted only through the injected `e2eLog` when `WIRE_E2E=1` in
an unpackaged bundle; error logs carry only a sanitized error name. Key text,
username, origin and ciphertext never appear in logs, errors or non-get
returns.

- `electron-client/secret-keys.js` — symbol `createSecretKeyHandlers`
- `electron-client/secret-keys.js` — symbol `clearSecretKeysForOrigin`
- `electron-client/secret-keys.js` — symbol `normalizeSecretKeyUsername`
- `electron-client/secret-keys.js` — symbol `isValidSecretKeyText`
- `electron-client/security-policy.js` — symbol `bundledSecretKeySenderIsTrusted`
- `electron-client/main.js` — symbol `secretKeyHandlers`
- `electron-client/preload.js` — symbol `storeSecretKey`
- `electron-client/preload.js` — symbol `getSecretKey`
- `electron-client/preload.js` — symbol `clearSecretKey`
- `electron-client/tests/secret-keys.test.mjs` — test `secret key storage: nothing is stored on an unprotected backend and the key is typed every launch`
- `electron-client/tests/secret-keys.test.mjs` — test `secret key storage: a protected backend stores automatically and Forget on this device clears only the local record`
- `electron-client/tests/secret-keys.test.mjs` — test `secret key storage: pruneUnprotectedRecords removes records when the backend is no longer protected`
- `electron-client/tests/secret-keys.test.mjs` — test `secret key storage: shape-only validation accepts non-checksum text and rejects bad shape without overwriting`
- `electron-client/tests/secret-keys.test.mjs` — test `secret key storage: records are isolated per origin and normalised username`
- `electron-client/tests/secret-keys.test.mjs` — test `secret key storage: untrusted sender, missing origin and origin mismatch are refused without storage access`
- `electron-client/tests/secret-keys.test.mjs` — test `secret key trust: bundled-app-only sender check accepts only the top frame at the exact app origin`
- `electron-client/tests/secret-keys.test.mjs` — test `secret key storage: async unavailable, Linux v10 ciphertext and non-Linux v10 rules`
- `electron-client/tests/secret-keys.test.mjs` — test `secret key storage: shouldReEncrypt updates only the target record and re-encrypt failure keeps the old one`
- `electron-client/tests/secret-keys.test.mjs` — test `secret key storage: forget works even on an unprotected backend and only removes the requested record`
- `electron-client/tests/secret-keys.test.mjs` — test `secret key storage: debugLog emits fixed reason tokens for every refusal and null path`
- `electron-client/tests/secret-keys.test.mjs` — test `secret key storage: sentinel Secret Key, username and ciphertext never appear in logs, errors or non-get returns`
- `electron-client/tests/secret-keys.test.mjs` — test `secret key storage: clearSecretKeysForOrigin removes only the exact origin prefix`
- `electron-client/tests/secret-keys-concurrency.test.mjs` — test `secret key storage: clear during a pending store does not bring the cleared record back`
- `electron-client/tests/secret-keys-concurrency.test.mjs` — test `secret key storage: origin-records erase during a pending store does not resurrect erased records`
- `electron-client/tests/secret-keys-concurrency.test.mjs` — test `secret key storage: clear during a pending re-encrypt does not recreate the cleared record`
- `electron-client/tests/secret-keys-concurrency.test.mjs` — test `secret key storage: re-encrypt does not overwrite a record replaced while its write was pending`
- `electron-client/tests/secret-keys-concurrency.test.mjs` — test `secret key storage: origin change during a pending store writes nothing`
- `electron-client/tests/secret-keys-wiring.test.mjs` — test `wiring: main.js registers exactly the three Secret Key IPC channels`
- `electron-client/tests/secret-keys-wiring.test.mjs` — test `wiring bundled: trusted app frame stores, reads and clears only its origin/username record; unlock-key file untouched`
- `electron-client/tests/secret-keys-wiring.test.mjs` — test `wiring bundled: server pages, connect screen, foreign hosts, subframes and origin mismatches are refused without store access`
- `electron-client/tests/secret-keys-wiring.test.mjs` — test `wiring server-loaded mode: all three Secret Key handlers refuse every sender with matching origin and write nothing`
- `electron-client/tests/secret-keys-wiring.test.mjs` — test `wiring bundled: basic_text and unknown backends refuse storage, prune stale v10 records and never create a store`
- `electron-client/tests/secret-keys-wiring.test.mjs` — test `wiring bundled: Linux v10 ciphertext from safeStorage is refused even when the backend reports protected`
- `electron-client/tests/secret-keys-wiring.test.mjs` — test `preload: electronAPI exposes the three Secret Key methods on their exact channels; connect screen and wireHost expose none`
- `electron-client/tests/secret-keys-wiring.test.mjs` — test `wiring: Secret Key refusal reasons go through e2eLog only when WIRE_E2E=1 and unpackaged`
- `electron-client/tests/secret-keys-wiring.test.mjs` — test `wiring bundled erase: removes only this origin Secret Key records, reports removed_secret_keys, keeps other origins`
- `electron-client/tests/secret-keys-wiring.test.mjs` — test `wiring bundled: plain forget keeps stored Secret Key records (only erase removes them)`
- `electron-client/tests/build-files-bundled-assets.test.mjs` — test `build.files: bundled-mode main modules are packaged`
- `tests/secret-key-storage-guard.test.mjs` — test `secret key storage guard: public/ has no Secret Key storage IPC or preload API tokens (13.3a is dark)`
- `tests/secret-key-storage-guard.test.mjs` — test `secret key storage guard positive controls: planted channel and preload API tokens are detected`

Limits: **real-`safeStorage`/real-keyring E2E is NOT VERIFIED.** The harness
has no bundled-mode E2E session and no E2E harness change was made, so the
storage tests use injected/fake `safeStorage` and the wiring tests run
`main.js`/`preload.js` against the existing Electron mock. Protection still
depends on the OS backend (same rule and same risk as the unlock key), and
13.3a was dark at its own landing; 13.3b adds the login caller (next section),
while the Settings/disable callers and a real-keyring bundled E2E remain open.

## Secret Key login surface (13.3b)

ROADMAP 13.3b adds the login surface only, for web and bundled login.
`public/js/core/secret-key-login.js` owns the always-present optional field,
the local parser, the session-only real-key marker and the bundled saved-key
read/store/clear helpers; `public/js/core/auth.js` threads the 16-byte slot
from login through email verification / TOTP 2FA into the existing
`initializeIdentity` call. There is no register-form field, no server route,
request schema, response, crypto primitive or `SECRET_KEY_UPGRADE_ENABLED`
change, and no enable/rotate/disable/Settings or recovery UI (13.3c/13.3d).
A blank field parses to the all-zero slot, so an account with a Secret Key and
one without see the same field and send the same `{username, auth_key}` login
request shape; only the `auth_key` value differs, as it already did in 13.2.
No account-state probe is added.

- **Always present, web warning and every-login requirement.** The login form
  (never registration) always renders the §11.3 label, `WSK1-...` placeholder,
  hint, visible server-can-see warning body text and never-stores label;
  nothing about the field's presence reveals account state. A keyed web
  account must type the Secret Key at every sign-in: the field is blank on
  each fresh login card, the browser stores nothing, and the warning/label
  are shown as visible text, not a tooltip or hidden note. Pinned by
  `tests/secret-key-ui-browser.test.mjs` — test `secret key UI: the web login
  shows the visible server-can-see warning and requires the Secret Key every
  login` and test `secret key UI: web storage contains no Secret Key material
  after a keyed login`.
- **Local parsing before any network request.** `parseLoginSecretKey` returns
  the all-zero slot for an empty field, 16 key bytes for a valid `WSK1` key,
  and a local error (no slot) for malformed input or a pasted Recovery Key.
  On a local error the field is cleared and **no request at all** is sent —
  not even `/api/auth/kdf-params` — so no login limiter budget is spent and
  the server never sees the invalid text. Empty and valid-but-wrong keys
  proceed to the unchanged login request and share the existing generic
  server-failure message. A zero-slot account still logs in with its unchanged
  `auth_key`, and the request body shape (`{username, auth_key}`) is identical
  with and without a key. Pinned by `tests/secret-key-ui-browser.test.mjs` —
  test `secret key UI: web local validation rejects malformed and Recovery Key
  input with zero requests`.
- **Slot threading and in-memory zeroing.** The same 16-byte slot reaches
  `initializeIdentity` through both second-factor paths: email verification
  (`renderVerification`) and TOTP/email 2FA (`renderTwoFactor`), including
  wrong-code retries that stay on the same card. The key bytes live only in
  module memory and are zeroed by `finalizeLoginSecretKey` (in a `finally`
  block) after identity initialization, and by `clearPendingVerification` /
  `zeroSecretKeySlot` on failure, back/cancel, forced-password-change, logout
  and server switch. The typed input is cleared on submit. The session-only
  "was a real Secret Key used?" marker is set through
  `setSessionSecretKeyUsed` and is not persisted. `renderVerification`
  validates the six-digit email code directly and no longer references the
  undeclared `twoFactor` (a parameter only of `renderTwoFactor`); on `main`
  that reference threw when the email-verification code was submitted. Pinned
  by
  `tests/secret-key-ui-browser.test.mjs` — tests `secret key UI: a web login
  with a Secret Key carries the slot through TOTP to identity init` and
  `secret key UI: a web login with a Secret Key carries the slot through email
  verification to identity init`.
- **No web persistence and no Secret Key material in requests.** The web
  login never writes anything derived from the typed key to localStorage,
  sessionStorage, cookies, IndexedDB or Cache, and the typed key text never
  appears in the DOM/body, request URLs or request bodies; a sentinel scan
  covers both the typed key's text/byte/encoded forms and the derived
  `authKey`. Only the existing `auth_key` (already sent by scheme-3 login) is
  transmitted. Pinned by `tests/secret-key-ui-browser.test.mjs` — test
  `secret key UI: web storage contains no Secret Key material after a keyed
  login`.
- **Bundled saved-key login flow.** In bundled mode only, after a username is
  known the controller calls `getSavedSecretKeyText` for that origin and
  username. A saved record shows the §11.5 indicator with "Use a different
  Secret Key" and "Forget saved Secret Key"; a typed key overrides the saved
  record and is stored once after the whole login succeeds (identity
  initialization included), while a saved key is never rewritten on use. A
  key is stored through `storeSavedSecretKey` / `finalizeLoginSecretKey` only
  after the full login succeeds — not while TOTP or email verification is
  pending — and only for that username. A failed login with a saved key never
  deletes or overwrites the record; it offers "Use a different Secret Key"
  and "Sign in without the saved Secret Key", the latter showing the clearing
  note before `clearSavedSecretKey` removes the record and retrying the login
  with the zero slot. A username with no saved record shows the §11.5
  "Nothing is saved" note. Changing the username drops the previous username's
  loaded key, and a late read for the old username is ignored. Pinned by
  `tests/secret-key-ui-browser.test.mjs` — tests `secret key UI: bundled login
  uses the saved Secret Key and a typed key overrides it`, `secret key UI:
  bundled login stores a typed Secret Key only after the whole login
  succeeds`, `secret key UI: bundled login stores a typed Secret Key only
  after email verification succeeds`, `secret key UI: bundled failed login
  never deletes or overwrites the saved record and offers the fallback
  choices`, and `secret key UI: a late saved-key read for a previous username
  is ignored`.
- **Bundled means the bundled Electron client; server-loaded Electron is
  web.** `isBundledClient()` is `isElectron() && isRemoteServerMode()`:
  `electron-client/preload.js` exposes `electronAPI` on both bundled and
  server-loaded Electron pages, but exposes `window.wireHost` only when
  `electron-client/main.js` supplied `--wire-server-endpoint` and the page is
  `wire-bundled:`. The Secret Key surface uses this helper for the login
  controller and both `finalizeLoginSecretKey` calls, so a server-loaded
  Electron window shows the §11.3 warning and never-stores label and makes
  zero `getSecretKey` / `storeSecretKey` / `clearSecretKey` calls, including
  after a successful keyed login; it behaves exactly like web. Pinned by
  `tests/secret-key-ui-browser.test.mjs` — test `secret key UI: server-loaded
  Electron shows the warning and label and makes zero get, store or clear
  calls, including after a keyed login`; and by
  `electron-client/tests/preload-wirehost.test.mjs` — tests `preload: bundled
  page gets a frozen wireHost from the main-supplied argument` and `preload:
  no wireHost on a non-bundled page even with the argument`.
- **Guards stay narrow and positive controls remain.** The 13.3a storage guard
  and the 13.2b unused-import guard each gain exactly one allow-list entry,
  `public/js/core/secret-key-login.js`, so it is the only renderer file allowed
  to reference the bundled Secret Key IPC/preload methods or import the
  primitive; every existing positive control still plants tokens/imports in a
  different file and is detected. Pinned by
  `tests/secret-key-storage-guard.test.mjs` — tests `secret key storage guard:
  public/ has no Secret Key storage IPC or preload API tokens (13.3a is dark)`
  and `secret key storage guard positive controls: planted channel and preload
  API tokens are detected`; and by `tests/secret-key-unused-guard.test.mjs` —
  tests `unused guard: only the 13.2b modules import secret-key.js and nothing
  imports secret-key-service.js` and `unused guard positive controls: a
  planted primitive import and a planted service import are both detected`.

Limits: **real-`safeStorage`/real-keyring bundled E2E remains NOT VERIFIED.**
The bundled login tests drive a fake `electronAPI`, and the 13.3a storage tests
use injected/fake `safeStorage`; no bundled-mode E2E session was added, and
real storage protection still depends on the OS backend. Exact manual
verification steps are recorded in `docs/SECRET_KEY_DESIGN.md` §14.1. On the
web (including server-loaded Electron) the login page is supplied by the
server, so the visible warning is
mandatory and a malicious server can still read a typed Secret Key; the feature protects
account data in a database dump only. The server still cannot verify that a
client used a non-zero Secret Key slot. 13.3b adds no enable/rotate/disable/
show or Settings UI, no onboarding, no password-change/recovery-key/identity-
rotation key prompts and no recovery-screen forced-key flow; those remain
13.3c/13.3d. A local parse failure is a client-side message only: it sends no
request and spends no login limiter budget.

- `public/js/core/secret-key-login.js` — symbol `parseLoginSecretKey`
- `public/js/core/secret-key-login.js` — symbol `createLoginSecretKeyController`
- `public/js/core/secret-key-login.js` — symbol `finalizeLoginSecretKey`
- `public/js/core/secret-key-login.js` — symbol `zeroSecretKeySlot`
- `public/js/core/secret-key-login.js` — symbol `getSavedSecretKeyText`
- `public/js/core/secret-key-login.js` — symbol `storeSavedSecretKey`
- `public/js/core/secret-key-login.js` — symbol `clearSavedSecretKey`
- `public/js/core/secret-key-login.js` — symbol `setSessionSecretKeyUsed`
- `public/js/core/auth.js` — symbol `renderVerification`
- `public/js/core/auth.js` — symbol `renderTwoFactor`
- `public/js/core/auth.js` — symbol `clearPendingVerification`
- `public/js/core/auth.js` — symbol `initializeIdentity`
- `public/js/core/auth.js` — symbol `logout`
- `public/js/core/auth.js` — symbol `isBundledClient`
- `tests/secret-key-ui-browser.test.mjs` — test `secret key UI: the web login shows the visible server-can-see warning and requires the Secret Key every login`
- `tests/secret-key-ui-browser.test.mjs` — test `secret key UI: web local validation rejects malformed and Recovery Key input with zero requests`
- `tests/secret-key-ui-browser.test.mjs` — test `secret key UI: a web login with a Secret Key carries the slot through TOTP to identity init`
- `tests/secret-key-ui-browser.test.mjs` — test `secret key UI: a web login with a Secret Key carries the slot through email verification to identity init`
- `tests/secret-key-ui-browser.test.mjs` — test `secret key UI: web storage contains no Secret Key material after a keyed login`
- `tests/secret-key-ui-browser.test.mjs` — test `secret key UI: bundled login uses the saved Secret Key and a typed key overrides it`
- `tests/secret-key-ui-browser.test.mjs` — test `secret key UI: bundled login stores a typed Secret Key only after the whole login succeeds`
- `tests/secret-key-ui-browser.test.mjs` — test `secret key UI: bundled login stores a typed Secret Key only after email verification succeeds`
- `tests/secret-key-ui-browser.test.mjs` — test `secret key UI: bundled failed login never deletes or overwrites the saved record and offers the fallback choices`
- `tests/secret-key-ui-browser.test.mjs` — test `secret key UI: a late saved-key read for a previous username is ignored`
- `tests/secret-key-ui-browser.test.mjs` — test `secret key UI: server-loaded Electron shows the warning and label and makes zero get, store or clear calls, including after a keyed login`
- `electron-client/tests/preload-wirehost.test.mjs` — test `preload: bundled page gets a frozen wireHost from the main-supplied argument`
- `electron-client/tests/preload-wirehost.test.mjs` — test `preload: no wireHost on a non-bundled page even with the argument`
- `tests/secret-key-storage-guard.test.mjs` — test `secret key storage guard: public/ has no Secret Key storage IPC or preload API tokens (13.3a is dark)`
- `tests/secret-key-storage-guard.test.mjs` — test `secret key storage guard positive controls: planted channel and preload API tokens are detected`
- `tests/secret-key-unused-guard.test.mjs` — test `unused guard: only the 13.2b modules import secret-key.js and nothing imports secret-key-service.js`
- `tests/secret-key-unused-guard.test.mjs` — test `unused guard positive controls: a planted primitive import and a planted service import are both detected`

## Security events (11.3)

Each account has its own small security-event log, readable by that
account only (`GET /api/me/security-events`). A row carries an allowlisted
event kind and a server-effective-clock timestamp and nothing else: no IP
address, user agent, request path or free text is stored, so the log cannot
become a tracking store. Clients cannot write events. An event is written
inside the same transaction as the action it describes (recovery-key
set/replace/remove, password change, identity rotation, recovery
completion, a recovery second-factor failure after a valid Recovery Key),
so the event exists exactly when the action committed: a failed action
leaves no event, and if the event write itself fails the action rolls back.
A rolled-back recovery-key or identity-rotation transaction therefore
leaves the log untouched as well. The log is bounded per account: the
newest 20 rows per kind, pruned in the same transaction as the insert (one
kind cannot evict another), and reads are capped. Only authenticated
requests are recorded — a failed, unauthenticated attempt records nothing.
13.2b adds the four Secret Key kinds (`secret_key_enabled`,
`secret_key_rotated`, `secret_key_disabled`, `secret_key_recovery_reset`) to
the allowlist; they carry only the kind and `created_at` (never a key, salt,
wrapper or authKey), use the same per-kind cap of 20, and are written in the
same transaction as the change or recovery completion. The flag-off schema
still accepts the four names (shape-only CHECK), so turning the feature on
needs no migration.
This is not an administrator audit trail (that is `admin_audit`, with a
different actor model) and it does not record message or file content.
Rows are deleted with the account (foreign-key cascade).

- `services/securityEvents.service.js` — symbol `recordSecurityEvent`
- `tests/security-events-server.test.mjs` — test `security events: the read endpoint requires auth, returns own rows and nothing else`
- `tests/security-events-server.test.mjs` — test `security events: the service allowlist rejects unknown and malformed kinds`
- `tests/security-events-server.test.mjs` — test `security events: a rolled-back rotation leaves no identity_rotated event`
- `tests/security-events-server.test.mjs` — test `security events: if the event write fails the action itself rolls back`
- `tests/security-events-server.test.mjs` — test `security events: the per-kind cap keeps the newest 20 and cannot evict another kind`
- `tests/security-events-server.test.mjs` — test `security events: rows cascade away with the user`
- `tests/secret-key-service.test.mjs` — test `security events: Secret Key lifecycle kinds are allowlisted, capped per kind at 20, and carry only kind/created_at`
- `tests/secret-key-absence.test.mjs` — test `13.2b flag-off Secret Key: event kinds are the four 13.2b kinds and production mentions stay within their allowlists`


## Multi-session tracking

Every session JWT issued at login, after 2FA completion, after recovery
login and after a password/credential change carries a `sid` claim backed
by a row in the `sessions` table (`services/sessions.service.js`). The
HTTP middleware, the media Bearer path and the Socket.IO handshake
reject a token whose session row is missing, revoked or expired, while
the `token_version` check is kept as-is. Legacy tokens without a `sid`
are accepted until their normal expiry and die with `token_version`
bumps; the Sessions page shows them as one "Older session" row. A user
may hold at most 20 active sessions — beyond the cap the oldest active
rows are revoked. `last_seen_at` is updated at most once per 5 minutes
per session. Password change, credential change, 2FA reset and recovery
keep their `token_version` semantics and additionally mark every session
row revoked; the fresh token issued there gets a fresh session row.
The sessions API (`GET /api/me/sessions`, `DELETE /api/me/sessions/:id`,
`POST /api/me/sessions/revoke-others`, `POST /api/me/logout-all`) is
rate limited, needs no re-authentication (the session token suffices —
a deliberate default), and never enumerates another user's session ids
(unknown or foreign ids return 404). Revoking a session disconnects only
that session's sockets and records a `session_revoked` /
`sessions_revoked_others` / `logout_all` security event. No IP address
and no raw User-Agent is stored: only a coarse "Browser on OS" label
(max 80 chars) and a `client_kind` bucket.

- `services/sessions.service.js` — symbol `issueSessionToken`
- `services/sessions.service.js` — symbol `checkSession`
- `middleware/authenticate.js` — symbol `authenticate`
- `config/socket.js` — symbol `setupSocketIO`
- `tests/sessions-api.test.mjs` — test `two logins make two sessions; revoke one kills only its token`
- `tests/sessions-api.test.mjs` — test `revoke-others keeps the caller authenticated`
- `tests/sessions-api.test.mjs` — test `logout-all kills all sessions and returns a working fresh token`
- `tests/sessions-api.test.mjs` — test `legacy (sid-less) token is accepted and shown as one Older session row`
- `tests/sessions-api.test.mjs` — test `revoking a session disconnects its socket only`
- `tests/sessions-service.test.mjs` — test `cap of 20 active sessions revokes the oldest`
- `tests/sessions-service.test.mjs` — test `password change revokes every session row`
- `tests/sessions-service.test.mjs` — test `no IP or raw User-Agent is stored`
- `tests/sessions-migration.test.mjs` — test `runMigrations creates sessions on a pre-sessions database`
- `tests/logout-all-http.test.mjs` — test `POST /api/me/logout-all returns 200 with a fresh token`

## What is not protected

Metadata, a compromised endpoint, a server that serves modified client
JavaScript (to web clients and default-mode Electron), an uncompared TOFU
first contact, deletion/omission/reordering, post-compromise security and
per-message forward secrecy are out of scope, as is any mobile
(Capacitor/APK) pinning claim. The historical document records the longer
argument; `docs/TLS_PINNING_DESIGN.md` tabulates, per adversary, exactly what
a pin does and does not change. The 13.2b/13.2c Secret Key feature and the
13.3a storage layer are dark by default; 13.3b adds the login surface only
(optional field, web warning/label, bundled saved-key login), while
enable/rotate/disable/show, Settings and recovery screens remain 13.3c/13.3d.
The kill switch gates only new exposure and does not revoke or lock out
existing Secret Key accounts when turned off. 13.3a's storage tests use
fake/injected `safeStorage` and an Electron mock, and 13.3b's bundled login
tests use a fake `electronAPI`; the real-OS-keyring E2E was not run in a
bundled-mode session (NOT VERIFIED), and storage security still depends on the
OS backend. On the web the login page is supplied by the server, which can
read a typed Secret Key; the visible warning says so. The server cannot
verify that a client actually used a non-zero Secret Key slot,
and the 409 `secret_key_required` reveals that state only to a holder of a
valid recovery ticket + Recovery Key + second factor (§ "Secret Key server
enforcement and client service"). Those are limits, not additional protection.
