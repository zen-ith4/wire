# Disappearing messages — design (R6.3, F-021)

Status: design approved for implementation. All open decisions in
section 9 are resolved; implementation follows this document.

Ground rules for this repo: claims cite file + symbol or file + test
title (never line numbers); constants repeated in docs go in
`docs/facts.json`; anything touching `services/group*`,
`controllers/groups*`, `middleware/` or `public/js/crypto/` requires
`docs/SECURITY_CLAIMS.md` + `.claude/skills/group-e2ee-sender-keys/`
updates in the same commit and `npm run test:docs`.

## 1. Goal

A per-conversation timer ("messages in this conversation disappear
after X") that both sides can see, per-message expiry enforced by the
server, and clients that hide expired rows and purge their caches.
Roadmap item R6.3 (P2, XL, F-021); the `expires_at` + sweeper +
conversation timer entry in roadmap section 12 is the backend work
this describes.

## 2. Honest limits (stated up front, not after the demo)

Disappearing messages are a deletion promise, not a secrecy promise.
Specifically:

1. **Copies survive.** A recipient can screenshot, copy, forward or
   paste content before expiry. Nothing in this design prevents that.
2. **A modified server can keep data forever.** The server stores the
   ciphertext and the attachment files; expiry deletes them because
   the server *chooses* to. A malicious or compromised server can copy
   or retain rows before the sweeper runs, or simply never run the
   sweeper. The client cannot enforce expiry against the server.
3. **Push notifications are outside our control.**
   `services/push.service.js` `sendDmPush`/`sendGroupPush` include a
   notification body preview of the message
   (`notification.body: preview`). Once a push has landed in the OS
   notification shade, deleting the server row does not retract it.
   Mitigation in section 8.3: suppress the *content* preview for
   conversations with an active timer (title still says "New
   message"). Even then, a notification captured before the change is
   gone.
4. **Old clients degrade visibly, not silently.** Envelope-compatible
   clients that don't implement hiding will show expired messages
   until the sweeper's delete event removes them (section 5.3). That
   is accepted degradation, consistent with how the roadmap treats
   stale clients elsewhere (R7.6 wrapper rebuild).
5. **Clock authority is the server.** Expiry math uses the effective
   clock (`utils/clock.js` `effectiveNowMs()`), never raw wall time —
   the house convention since `database/tables/invites.tabels.js`.
   Client-local hiding can be early/late by client clock drift; the
   server delete event reconciles (section 6.2).
6. **Forensics are out of scope.** `config/database.js` sets
   `secure_delete = ON` (zeroes freed pages), which helps, but data
   already written to disk by a device that was online during the
   window is not something this design claims to erase.

## 3. Where expiry lives — and why not in the envelope

The roadmap phrase is "per-message expiry inside the envelope plus a
server `expires_at`". The repo's envelope analysis makes those two
half-incompatible in v1, and the design resolves it by sequencing:

### 3.1 Why envelope-carried expiry is NOT backward compatible

- **DM v3** (`public/js/crypto/messages/dm-v2.js` `buildDmV3Envelope`,
  `buildDmV3Payload`): the payload is
  `msgId(16) || revision(u32be) || flags(u8) || body` and `flags` must
  currently be **0** (`buildDmV3Payload` throws otherwise) — an
  explicit reserved slot, but using it is a validation change on both
  sides. The AAD is fixed-field-only
  (`public/js/crypto/messages/dm-v2.js` `dmV3Aad`, labels
  `DM_V3_AAD_LABEL_TEXT`/`DM_V3_AAD_LABEL_META`), and
  `docs/DM_ENVELOPE_V3.md` states changing any bound field "is a new
  version, not an edit of this one". A new envelope field is therefore
  either unauthenticated (tamper-able) or forces a version bump that
  old clients hard-reject: `public/js/crypto/messages/message-crypto.js`
  `decryptDmText` throws `UnsupportedDmEnvelopeError` for any
  `encryption.version !== 3` *before* key derivation, and
  `controllers/dm.controller.js` `isDmV3EnvelopeShape` shape-checks
  headers strictly.
- **Groups** (`public/js/crypto/groups/message-crypto.js`): envelope
  `v: 2`, and the Ed25519 signature covers
  `groupId/senderKeyId/counter/iv/ciphertext/replyToId/attachmentSlot`
  (`public/js/crypto/signing.js` `signMessage`/`verifyMessage` path
  used by `decryptGroupMessageDetailed`). A new field is unverified
  unless added to the signed bytes — and adding it to the signed bytes
  changes what old clients verify. Either way it is not back-compat.
- **The server cannot trust envelope metadata anyway.** The server's
  stance is shape-checking only (see `isDmV3EnvelopeShape`,
  `validateEncryptedUpload`); expiry enforcement must live in server
  columns, and an envelope flag would be an unverifiable hint at best.

### 3.2 v1 decision: server-stamped expiry (fully back-compat)

- The **conversation timer setting** is stored server-side (section
  4.2) and is therefore authoritative.
- At insert time the server stamps each message row with
  `expires_at = effectiveNowMs() + ttl_ms` when the conversation has
  an active timer (section 5.1). The envelope is untouched — old
  clients send and receive exactly as today.
- Old clients receive expired messages normally and are cleaned up by
  the existing delete events when the sweeper runs (section 5.3).
  New clients additionally hide locally at expiry (section 6).

### 3.3 v2 (deferred): per-message envelope expiry

A per-message TTL override (e.g. "send this one as a disappearing
message", or a per-message TTL different from the conversation
default) requires envelope fields. Per decision **D2** (made
2026-12-18), all envelope extensions — forward label, mentions,
timers, polls — ship together under **one versioning scheme**
(roadmap section 13, rule 6 compat plan). v2 of disappearing messages
rides that scheme: one version bump, one compat plan, expired fields
in the AAD/signature. Until then, expiry is conversation-wide and
server-stamped. This is the deliberate simplification; it is listed
here so the next person doesn't re-derive it.

## 4. Data model

### 4.1 `expires_at` columns

- `direct_messages.expires_at` and `group_messages.expires_at`:
  `INTEGER NULL` — epoch milliseconds on the effective clock,
  `NULL` = never expires (the default, so every existing row and every
  existing conversation without a timer is unaffected).
- Added through the established additive pattern:
  `database/migrations.js` `VALID_COLUMNS` map +
  `PRAGMA table_info()` check (`ALTER TABLE ... ADD COLUMN`), the same
  path `edited_at`, `seen_at`, `attachment_meta`, `attachment_iv`
  arrived through. No structural rebuild; backups per
  `database/backup.js` conventions if a rebuild is ever needed.
- Surfaced to clients additively via `services/dm.service.js`
  `DM_SELECT` and `services/groupMessages.service.js`
  `GROUP_MESSAGE_SELECT` (old clients ignore unknown keys; the client
  gate only exists for the envelope, not for row columns).
- Indexes in `database/indexes.js`:
  `idx_dm_expires` on `direct_messages(expires_at) WHERE expires_at
  IS NOT NULL`, `idx_group_expires` likewise for `group_messages`
  (SQLite partial indexes keep the sweeper query cheap on tables
  where most rows never expire).

### 4.2 `conversation_timers` table

New table `database/tables/conversationTimers.tabels.js` (picked up
by `database/tables/index.js` and `ensureSchema` automatically):

```
conversation_timers
  conversation_kind  TEXT NOT NULL CHECK IN ('dm','group')
  conversation_id    INTEGER NOT NULL
  ttl_ms             INTEGER NOT NULL DEFAULT 0 CHECK (ttl_ms >= 0)
                     -- 0 and an absent row = OFF
  updated_by         INTEGER              -- informational; NO FK
  updated_at_ms      INTEGER NOT NULL DEFAULT 0   -- effective clock
  PRIMARY KEY (conversation_kind, conversation_id)
```

`updated_by` deliberately has no FK: a conversation's timer belongs to
the conversation, not to whoever last edited it. Cascading on user
deletion would let one participant's account removal erase the other
participant's setting (e.g. Bob deleting his account would wipe Alice's
1h timer on a DM they both care about).

Shape rationale: this mirrors `database/tables/conversationMutes.tabels.js`
(the only existing per-conversation setting precedent) but is
**conversation-keyed, not user-keyed**, because the timer is shared
and visible to both sides — unlike mutes, which are personal. One row
per conversation; absence means off.

The legacy `messages` table is deliberately untouched: it is dead
code today (no controller/service inserts; only
`services/user.service.js` `getStorageUsage()`/`collectUserOwnedFiles()`
read it). The sweeper does not sweep it; if it is ever resurrected,
the same column applies.

### 4.3 Reactions cleanup

`database/tables/messageReactions.tabels.js` has **no FK to message
rows** (`message_type` + `message_id` only; the only FK is to users).
Deleting a message row does not cascade to reactions — the precedent
is explicit cleanup in `services/groups.service.js`
`deleteGroupWithCleanup`. The sweeper must therefore delete
`message_reactions` rows for expired ids explicitly, per message
type, inside the same transaction (section 5.3).

## 5. Server behavior

### 5.1 Stamping at insert

`services/dm.service.js` (insert paths) and
`services/groupMessages.service.js` (insert paths) stamp
`expires_at` when the conversation has an active timer: read the
timer (cached per conversation, invalidated on update — or simply
re-read, it's one indexed row), compute `effectiveNowMs() + ttl_ms`,
store. **Edits do not re-stamp**: expiry is anchored to the original
send time (`created_at` semantics), which is predictable and matches
user expectations ("this message disappears after X" — X counted from
when it was said, not when it was corrected).

### 5.2 Timer setting API and permissions

- Endpoints follow the settings pattern
  (`routes/settings.routes.js` → `controllers/settings.controller.js`):
  - `GET /api/settings/disappearing` — the caller's conversation
    timers (list), used to hydrate the header UI and the conversation
    list.
  - `PUT /api/settings/disappearing` — `{ kind, conversationId, ttlMs }`
    (null/0 = off). Membership required (DM participant; group member).
    **Group changes require an elevated role**
    (`controllers/groups.controller.js` `isElevated` precedent); DM
    changes are allowed for either participant.
- On success, emit `conversation-timer-updated`
  `{ kind, conversationId, ttlMs, changedBy, updatedByUsername }`:
  DMs to both participants' `user:<id>` rooms (the pattern of
  `services/socket.service.js` `emitDirectMessageDeleted` — there is
  no DM room); groups to member ids via `emitToUsers` (the
  `group:membership-changed` pattern). Payload carries no message
  content.
- Clients render a system notice on receipt (section 6.3).

### 5.3 Sweeper

New `services/expirySweeper.js`, shaped exactly like the two
existing sweepers (`services/report.service.js` `startReportSweeper`,
`services/groupKdm.service.js` `startDevicePruner`): exported start
function with an idempotence guard, `setInterval(...).unref?.()`,
try/catch per tick, wired into `server.js` `startServer()`.

Per tick (proposed interval: **60 s**, batch cap **1000 rows** per
conversation-table per tick so one sweep can't hog the transaction):

1. Select expired rows: `expires_at IS NOT NULL AND expires_at <=
   effectiveNowMs()` (partial indexes from 4.1).
2. One transaction per batch: collect `attachment_path`s (the
   `collectUserOwnedFiles` / `deleteGroupWithCleanup` pattern — read
   paths BEFORE deleting rows), delete `message_reactions` rows for
   the batch (4.3), delete the message rows.
3. `fs.unlinkSync` the collected files AFTER the DB delete,
   ENOENT-tolerant (the exact shape of
   `controllers/dm.controller.js` `deleteMessage` attachment unlink
   and `unlinkQuietly` usage in `controllers/groups.controller.js`).
4. Emit the **existing** events so every device converges without
   knowing about expiry at all:
   - DM: `dm-message-deleted` per deleted row to both participants
     (`emitDirectMessageDeleted`).
   - Group: `group-message-deleted` per deleted row to members
     (`emitGroupMessageDeleted` pattern).
   Old and new clients already handle these events and already run
   the cache-purge sequence on them (section 6.2) — reusing them is
   why old clients still get cleaned up.
5. Log a summary line per tick (count, conversation), consistent with
   existing sweeper logging.

Idempotence: re-running a sweep finds no rows (they're gone); unlink
is ENOENT-tolerant; events are per-id and client handlers are
idempotent on duplicate ids.

## 6. Client behavior

### 6.1 Server surfaces `expires_at`; clients decide

`DM_SELECT`/`GROUP_MESSAGE_SELECT` carry the column;
`public/js/chat/dm.js` and `public/js/chat/thread.js` threads carry it
on cached message objects. A message is expired when
`effectiveNowLocal >= expires_at` — clients compare against their
own clock for *hiding* (instant feedback) but accept the server's
delete event as the authoritative cleanup (section 2.5).

### 6.2 Hiding + cache purge

- **Render seam:** `public/js/chat/thread.js` `createMessageThread`
  already accepts `isHiddenMessage` (used by group.js for blocked
  senders: `isBlocked(m.sender_id)`). Expiry adds a predicate
  `isExpired(m)` that both group.js and dm.js provide: expired rows
  are cached but never drawn — identical to the blocked-sender
  behavior, which already proved the seam works across render passes
  (`renderThread` and the append path both consult it).
- **Purge on hide:** when a row crosses expiry locally, run the same
  purge sequence the delete handlers already run —
  `public/js/chat/dm.js` `removeDmMessage` and
  `public/js/chat/group.js` `removeGroupMessage` +
  `public/js/chat/group-attachments.js` `forgetGroupAttachmentRow`
  — minus the cache bookkeeping that assumes the row is gone
  (the row stays in `cache.byId` until the server delete event
  removes it; purging is about *derived* data: attachment secrets,
  IDB entries, waveforms, blob URLs).
  Specifically:
  - `public/js/media/attachment-e2ee.js` `forgetAttachmentSecret(scope,
    id)` — drops the in-memory secret, decrypted cache and IDB entry
    (`public/js/media/attachment-cache.js`
    `forgetPersistedAttachment`), and voice waveforms via
    `forgetVoiceWaveform`.
  - Revoke blob/media URLs built from the attachment.
  - Pending-send rows and in-flight sends are untouched (optimistic
    rows are DOM-only, never cached).
- **Unread accounting:** expired rows must not count toward unread.
  `public/js/chat/dm.js` `settleUnread`/`unreadFromId` and the thread
  unread counters skip hidden rows the same way they skip blocked
  ones — verify both paths in tests (section 8).
- **In-memory caches survive restarts?** No — thread caches are
  memory-only (`dmCache`, `groupThreads`, drafts map all cleared on
  `wire:logout`), so a restart re-fetches from the server, which no
  longer returns expired rows (the sweeper deleted them; before the
  sweeper runs, `isHiddenMessage` hides them). The only persistent
  client tier is the IndexedDB attachment cache, covered above.
  `public/sw.js` caches only the app shell (`SHELL_CACHE`) and the
  media stream worker is gated off by `MEDIA_STREAM_ENABLED` (repo
  keeps it false), so there is no service-worker storage to purge.
- **Drafts:** memory-only by design (`public/js/chat/drafts.js`) and
  decision **D1** keeps them so — nothing to purge.

### 6.3 UI

- **Timer setting in the conversation header** (DM header and group
  header): shows current ttl or "Off"; opens a small menu with the
  standard options (Off, 1h, 24h, 7d, custom). Both sides see the
  value; groups render it read-only for non-elevated members.
- **System notice on change:** centered notice in the thread —
  "Messages in this conversation disappear after X" (DM) / "…in this
  group" — rendered through the existing system-notice path, i18n key
  added to en + fa (mirror test `tests/i18n.test.mjs` covers the
  ordering). The notice appears on the sender's side only? No —
  both sides, since it is conversation state; `conversation-timer-updated`
  goes to both (5.2).
- **Countdown on messages:** messages with `expires_at` show a small
  indicator (e.g. `⏳ 3h` or the remaining duration, re-rendered
  lazily — no per-second timers; a single interval refreshes visible
  countdowns every minute). When local time crosses expiry the row
  disappears via the hide path (6.2) with the same row-removal
  animation the delete flow uses.
- **Keyboard/SR:** the header control is a button with an accessible
  name including the current value; the countdown indicator is
  `aria-hidden` (decorative — the message itself is the content) or
  carries a concise accessible label; reduced-motion respects
  `prefers-reduced-motion` like the existing row animations.
- **Capacitor/Electron:** one implementation — `capacitor.config.json`
  `webDir: public` and `electron-client/scripts/copy-public.js` both
  ship the same `public/js`.

## 7. Interaction with other roadmap items

- **D2 (one versioning scheme):** when envelope fields ship under the
  agreed scheme, per-message expiry (section 3.3) rides it. Nothing in
  v1 blocks that.
- **R6.6 link previews:** previews are embedded in the envelope by
  the *sender*, so there is no server-side preview store to sweep;
  expiry hides the message and the preview goes with it. If previews
  are ever persisted client-side, they live in the message row's
  render path and inherit hiding.
- **R7.7 (WS origin gate):** no interaction — sweeper emits are
  server-side through `services/socket.service.js`.
- **Reactions:** deleted-message reaction state already renders as
  gone; the sweeper's explicit reaction cleanup (4.3) keeps the table
  from accumulating orphans.
- **Reply quotes:** `public/js/chat/reply.js` renders "Original
  message deleted" when `reply_to` is absent — expired originals
  degrade exactly like manually deleted ones. No special handling.

## 8. Open questions resolved + remaining

### 8.1 Resolved in this document

- Expiry location: server column + conversation timer (3.2); envelope
  expiry deferred to D2's scheme (3.3).
- Edit behavior: no re-stamp (5.1).
- Group permission for timer changes: elevated roles only (5.2).
- Reactions: explicit cleanup in the sweeper transaction (4.3).
- Sweeper cadence: 60 s tick, 1000-row batch cap (5.3).

### 8.2 Remaining for implementation review

1. **Push content suppression.** Decision needed at implementation
   time whether `sendDmPush`/`sendGroupPush` suppress the body
   preview when the conversation has an active timer (section 2.3).
   Recommendation: suppress (title "New message" only) — it costs
   nothing when no timer is set and materially shrinks the leak
   window for timed conversations.
2. **Exact ttl options list** (1h/24h/7d/custom vs a richer set) —
   product nit, not architectural.
3. **Conversation-list badge:** should the conversation list show
   "disappearing messages" state? Proposed: yes, a small clock glyph
   next to the title in the DM/group list rows, hydrated from
   `GET /api/settings/disappearing`.

## 9. Migration and test plan (definition of done inputs)

### 9.1 Migrations

- Additive columns via `VALID_COLUMNS` (4.1); new table via
  `database/tables/conversationTimers.tabels.js`; partial indexes in
  `database/indexes.js`.
- Tests: `tests/database/` migration tests in the shape of
  `tests/database/dm-min-version-drop.test.mjs` — scratch DB built
  with the pre-change schema, migrate, assert `expires_at` present
  and NULL on legacy rows, assert idempotence, `PRAGMA integrity_check`
  and `foreign_key_check` clean.

### 9.2 Sweeper tests

`tests/expiry-sweeper.test.mjs` (root tests dir, real better-sqlite3
over `fs.mkdtempSync`, env vars set before requiring app modules,
fake clock via `clock._resetClockForTests()`/`_setTimeSourceForTests`
— the `tests/conversation-mutes.test.mjs` pattern), covering:

- rows expired are deleted; unexpired and NULL-expiry rows survive;
- attachment files are unlinked (assert the file is gone on disk);
- reaction rows are deleted explicitly (no FK cascade exists);
- `dm-message-deleted` / `group-message-deleted` events are emitted
  with the right recipients (mock `services/socket.service.js`);
- batch cap holds under a large expired set;
- the start function is idempotent (double start = one timer).

Precedent to mirror: `tests/groups/group-hardening-f6-server-pruner.test.mjs`.

### 9.3 Client tests

- Expiry hiding: `thread.js` `isHiddenMessage` predicate tests +
  dm/group integration tests that cached rows with past `expires_at`
  never render and never count unread (client-module test idiom from
  `tests/chat-mute.test.mjs`: URL imports + `mock.module`).
- Cache purge on hide: `attachment-e2ee.js` secret/IDB eviction is
  asserted with `fake-indexeddb` (pattern from
  `tests/attachment-cache.test.mjs`), plus blob-URL revocation
  (pattern from `tests/blob-url-cleanup.test.mjs`).
- Idempotent double-purge: hide-then-server-delete-event runs the
  purge twice without error.
- `tests/i18n.test.mjs` mirror check for the new notice keys.

### 9.4 Acceptance (roadmap DoD)

- Desktop + mobile viewport screenshots of header timer menu,
  countdown indicator, system notice;
- keyboard/SR pass on the header control;
- reduced-motion pass (no animation where the row just hides);
- Playwright acceptance test for the header flow
  (`tests/ui/` — pattern from `tests/ui/attachment-cache.playwright.mjs`
  and `tests/ui/composer-send-flow.playwright.mjs`);
- checklist section in `docs/MANUAL_TEST_CHECKLIST.md`;
- `npm run test:docs` green (implementation touches
  `services/group*`/`controllers/groups*`), with
  `docs/SECURITY_CLAIMS.md` + `.claude/skills/group-e2ee-sender-keys/`
  updated in the same commit, claims citing file + symbol or file +
  test title, constants in `docs/facts.json`.

## 10. Phasing

- **Phase 1 (this document):** server-stamped expiry, conversation
  timer setting + API + event, sweeper with reaction/file cleanup and
  delete-event emission, client hiding + cache purge + header UI +
  countdown + notice. Fully backward compatible.
- **Phase 2 (blocked on D2's envelope scheme):** per-message TTL
  override / envelope-carried expiry under the single versioning
  scheme, with old-client rejection behavior defined by that scheme.