# Saved messages — encrypted self-conversation (R6.7, decision D5)

Status: design accepted, implementation pending.
Roadmap: R6.7 (P3, M, F-022). Decision D5 chose the backend route — a real
conversation with yourself — over a client-side bookmark table.

## 1. What shipped before, and why it matters

- Forwarding (R3.3) re-encrypts one plaintext message per target through the
  existing send paths; no key reuse, no new wire format.
- The DM pipeline is symmetric already: every read query keys on
  `(sender_id, recipient_id)` in both orders, so a row where both columns are
  your own id is an ordinary conversation that needs no special read path.
- Self-sending is currently refused twice in `controllers/dm.controller.js`
  (`sendMessage`, `sendMessageWithAttachment`) with the fixed string
  "You can't message yourself".
- There is no per-device key and no prekey bundle: every device of a user
  shares one identity key pair (X25519), distributed as a public key. Sending
  to yourself is ECDH(your private, your public) — the existing code path, no
  crypto change.

## 2. The design

A saved message is a message you send to yourself. The self-conversation is
keyed by your own user id in the same `direct_messages` table as every other
DM, encrypted with your own identity key, and listed by the existing
conversations endpoint.

### Server

1. **A setting gates the feature**: `saved_messages_enabled`, a new singleton
   column on `server_settings` following the registration-mode pattern
   (`getRegistrationMode`/`setRegistrationMode` shape in
   `services/serverSettings.service.js`), additive migration in
   `database/migrations.js`, default **ON**. When OFF, both send paths keep
   the existing 400. No admin UI in this step (flip via the settings service /
   CLI); the flag exists so the capability can be withdrawn without a code
   deploy.
2. **Both self-rejections become conditional**: `sendMessage` and
   `sendMessageWithAttachment` refuse self-sends only while the setting is
   OFF. Everything after the guard is unchanged: the target lookup (you are an
   active user), the block check (you can't block yourself, so it never fires),
   the length cap, the v1/v2 refusals, the strict v3 envelope requirement, and
   `insertDmMessage`'s expiry stamping (a self-conversation has no timer —
   see below — so `expires_at` stays NULL).
3. **Push suppression**: `emitNewDirectMessage` fires
   `sendDmPush` for the recipient's devices. For a self-conversation the
   recipient is you — a lock-screen notification about your own message is
   noise, and other devices pick the message up from the conversations list on
   next load. Suppress the push when `sender_id === recipient_id`.
4. **Timers stay refused for self-conversations**:
   `services/conversationTimers.service.js` already filters self rows out of
   `getTimersForUser` and answers `cannot_time_self`. Saved messages are meant
   to persist; keeping the refusal is the correct product behaviour, and the
   existing code needs no change.
5. **Unread counting is unchanged and accepted**:
   `getTotalUnread` counts `recipient_id = me AND read_at IS NULL`, which
   includes your own saved messages until the conversation is opened; opening
   it marks them read through the existing `markRead` path. Saved messages
   therefore behave like a small unread queue — documented, not a bug.

### Client

1. **Pinned row**: `renderConvListRows` synthesizes a "Saved messages" row at
   the top of the DM list when no server row for your own id exists yet, so
   the feature is discoverable from day one. Once a message exists the server
   row takes over. The row shows the bookmark glyph and the localized label
   instead of a peer name.
2. **Thread rendering for the self-conversation**:
   - header shows the bookmark glyph + "Saved messages" label;
   - Block and Report buttons are hidden (the server refuses both, so showing
     them would offer an action that can only fail);
   - presence row is hidden (your own "last seen" is meaningless);
   - the key-verify panel is hidden (verifying yourself against yourself is
     noise);
   - the timer control is hidden (server refuses `cannot_time_self`);
   - composer placeholder is "Saved messages" instead of "Message {name}".
3. **Save action**: a bookmark button in the message action bar (text messages
   only — same restriction forwarding already has). On click the handler takes
   the already-decrypted text from the thread cache (`dmEntry.byId`), re-
   encrypts it to yourself with `encryptDmText(content, me, me)`, and POSTs to
   `/api/dm/messages` with `recipient_id` set to your own id. No
   `FORWARD_MARKER` prefix: the marker exists so recipients know a message came
   from elsewhere; here sender and recipient are the same person and the
   content is yours. Success shows a "Saved" toast; failure shows the error
   toast.
4. **Double socket emit**: `emitNewDirectMessage` emits to
   `user:${sender}` and then to `user:${recipient}` — the same room twice for
   a self-conversation. The client's per-id dedup (`dmIncoming` gate in
   `addDmMessage`) absorbs it; a test pins that exactly one row renders.

### What deliberately does NOT change

- No new envelope field, no new message type, no wire-format change — saved
  messages are ordinary v3 DM envelopes (decision D2: one versioning scheme
  for all extensions; this needs none).
- No plaintext at rest anywhere: the server stores ciphertext only.
- Attachment saving is out of scope (forwarding is text-only today); saving an
  attachment would need the attachment pipeline re-run against yourself.

## 3. Honest limits

- Identity rotation: a saved message encrypted with a retired key stays
  decryptable only while the trust store keeps the retired key pinned — the
  same behaviour as any peer's rotation (`getTrustedPeerKeys` returns pinned
  keys including retired ones). A user who loses all keys loses saved
  messages, exactly as with any DM.
- A modified server can read anything it stores; saved messages are no more
  private than any other ciphertext on this server.
- Saved messages count toward the same 2000-char content cap as everything
  else.

## 4. Test plan (§9 style)

- **Server**: self-send accepted while enabled (v3 envelope required, v1/v2
  still refused); self-send refused with the setting OFF; conversations list
  includes the self row; unread count includes saved messages and `markRead`
  clears them; timers still answer `cannot_time_self`; push suppressed for
  self-conversations.
- **Client (unit)**: save action encrypts to self and POSTs `recipient_id`
  = own id; the pinned row renders before any message exists; the self-thread
  hides Block/Report/verify/timer/presence; duplicate socket emits render one
  row.
- **Playwright acceptance** (`tests/ui/saved-messages.playwright.mjs`):
  save a message from a DM, open Saved messages, see it exactly once.
- **Checklist** section in `docs/MANUAL_TEST_CHECKLIST.md`.
- `docs/SECURITY_CLAIMS.md` gains the claim + citations (named tests), in the
  same commit as the behaviour, per CLAUDE.md.

## 5. Phasing

1. Server: setting column + migration + service functions; conditional
   self-send; push suppression; server tests. Commit.
2. Client: pinned row, self-thread rendering, save action; unit tests. Commit.
3. Playwright acceptance + checklist + claims. Commit.