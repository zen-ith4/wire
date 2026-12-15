# DM envelope v3 (roadmap 12.2 — sender switched, receiver and server accept both)

Status: **12.2 implemented: every production DM SEND path emits v3.** Text
messages, replies, edits, attachment metadata and attachment captions all
produce v3 envelopes. v2 RECEIVE is unchanged and the server accepts v2
exactly as before; 12.3 removes/refuses v2 (a clean break — there are no
deployed users or production data, so no migration is owed).

12.2 does **not** touch group messages, attachment chunk encryption, the
schema, v2 AAD/labels/HKDF, or the v3 wire format fixed in 12.1 (
`version: 3`, no header `msgId`, `keyMaterial.scheme: "ecdh-v2"`, payload
`msgId(16) || revision(u32be) || flags(u8) || body`). Changing any of those
is a new version, not an edit of this one.

## What 12.2 built, and what it did not

- **Sender switched.** All DM sends go through
  `encryptDmTextV3` / `encryptDmCaptionV3` / `encryptDmAttachmentMetaV3`
  (`public/js/crypto/messages/message-crypto.js`). A static test fails if any
  production file outside `public/js/crypto/messages/` still calls a v2 DM
  encoder: `tests/dm-v3.test.mjs` — test `static: no production send path
  calls a v2 DM encoder (12.2 sender switch)`. The v2 encoders remain
  exported for tests and legacy fixtures until 12.3.
- **One fresh 16-byte msgId per NEW message.** An attachment's caption and
  metadata share the same msgId and both start at revision 0. The caption
  envelope is mandatory even when there is no visible text: an empty
  plaintext v3 caption is stored so the pair is always v3+v3.
- **Edits.** Editing a row this client opened as v3 reuses the msgId,
  advances the authenticated revision by one (`last opened revision + 1`),
  and uses a fresh IV. The sender remembers `{msgIdHex, revision}` from
  `onEnvelopeInfo` on decrypted rows (own rows and rows refreshed by the
  `dm-message-edited` push, including edits made by another device).
  - A v3 row whose last-opened revision is unknown (for example a row the
    UI has not decrypted this session) is NOT edited in place: the client
    mints a NEW v3 msgId at revision 0. It never guesses a revision.
  - A **v2 row edited after the switch** has no authenticated msgId or
    revision to continue, so the edit becomes a NEW v3 message at revision
    0 with a fresh msgId. In practice this is also how a legacy v2 row
    that was never opened as v3 is edited. No v2 envelope is ever produced
    by an edit.
  - Attachment rows cannot be edited: the server edit path returns 400 and
    the UI hides edit there, so caption/meta revisions stay 0 in practice.
- **UI "Edited" marker.** For rows opened as v3 the marker is shown only
  from the **authenticated** `revision > 0`; the server-supplied
  `edited_at` is ignored for those rows (a v3 revision-0 row with an
  `edited_at` shows nothing). Legacy v2 rows keep the old `edited_at`
  fallback until 12.3. The text is the existing plain "Edited".
- **v2 receive and v2 server acceptance are unchanged.** Legacy v2 rows,
  including caption-less v2 attachment rows, remain readable until 12.3.
  The server still accepts v2 text/caption/meta envelopes.
- **Groups, attachment chunks, schema:** untouched.

## Envelope (wire JSON)

Same shape as v2 with three differences: `version` is 3, the header
`msgId` is **removed**, and `encryption.keyMaterial` is present.

```json
{
  "encryption": {
    "version": 3,
    "algorithm": "AES-GCM",
    "iv": "<base64, 12 bytes>",
    "ciphertext": "<base64, AES-GCM ciphertext+tag>",
    "senderFp": "<base64, 32 bytes, SHA-256 of sender X25519 public key>",
    "keyMaterial": { "scheme": "ecdh-v2" }
  },
  "senderId": <positive int>,
  "recipientId": <positive int>
}
```

`keyMaterial` is versioned for future schemes (forward secrecy will add an
ephemeral public key). Its canonical byte encoding, used in the AAD:

```text
keyMaterialBytes := schemeVersion(u8 = 1) || schemeLen(u16be) || schemeUtf8
                    || ephemeralPubLen(u16be) || ephemeralPub
```

For `ecdh-v2`, `ephemeralPub` is empty (length 0). The JSON slot carries
`{scheme}` now; a future scheme adds its field (e.g. `ephemeralPublicKey`
base64) alongside it. The slot must live inside `encryption` (the part the
server shape-checks and the discriminator-first validation reads), never
top-level, where it would be silently strippable like the old header
`msgId` was.

## AAD

Today's eight fields in today's order — with the v3 label and version
string — plus ONE appended canonical field, the length-prefixed
keyMaterial bytes (`encodeFields` framing, type 1 raw bytes):

```text
encodeFields(
    label,             'dm-msg-v3' (text) | 'dm-att-v3' (attachment metadata)
    String(3),         version
    String(fromUserId),
    String(toUserId),
    senderKeyFp,       32 bytes raw
    direction,         'a2b' | 'b2a'
    iv,                12 bytes raw
    String(replyToId),
    keyMaterialBytes   raw bytes (see above)
)
```

Label, field order and framing are the format; changing any of them is a
new version. There is no `payloadKind` field — text/meta separation stays
the two labels, as in v2. The v3 caption plaintext uses the text label
(`dm-msg-v3`), so a caption and a text message are separated only by the
payload binding, exactly as before.

## Encrypted payload

Inside the ciphertext, a canonical binary prefix followed by the body:

```text
payload := msgId(16 random bytes) || revision(u32be) || flags(u8) || body
flags   := bit 0 reserved for a future sentAt; MUST be 0 in this version —
           receivers reject any set bit
text body := UTF-8 plaintext (a caption may be the empty string)
meta body := the existing attachment-metadata JSON bytes, unchanged
```

- One message = one `msgId` (16 random bytes, sender-chosen): the caption
  and the attachment metadata of the same message carry the **same** value.
- An edit keeps `msgId`, increases `revision`, and uses a fresh IV.
  Attachment messages are not editable, so their caption/meta revisions
  stay 0; the receiver still treats caption and meta revisions
  independently.
- `msgId` is inside the ciphertext and therefore authenticated; the server
  can no longer swap it. The v2 header `msgId` (8 random bytes,
  unauthenticated by design) does not exist in v3.

## Receiver rules (in order)

Implemented in `openDmV2Payload` (`public/js/crypto/messages/dm-v2-wire.js`)
dispatching on version, with crypto in `dm-v2.js`. Every failure renders
the existing fixed `Unable to decrypt` placeholder; attachment binding
failures render the existing `Attachment unavailable` string. No new
user-visible strings. Internal typed errors:

a. `version` not in {2, 3} → unsupported, before any key derivation
   (existing `UnsupportedDmEnvelopeError` gate in `message-crypto.js`).
   v2 then follows the old path byte-for-byte.
b. v3 envelope shape invalid → a validation error (the existing
   `DmV2ValidationError`, no dedicated wire code), via
   `validateDmV3Envelope`: discriminators first — version, algorithm —
   then iv 12 bytes, ciphertext bound, senderFp 32 bytes, keyMaterial
   shape, **no header `msgId`**, sender/recipient ids.
c. Unknown `keyMaterial.scheme` → `DM_V3_UNSUPPORTED`, before sender-key
   selection or any key derivation.
d. IV replay check exactly as today (`classifyDmV2Iv`; `DM_V2_REPLAY`).
e. Sender-key selection by `senderFp` exactly as today
   (`DM_V2_NO_SENDER_KEY` unchanged).
f. AES-GCM open under the exact AAD (directional key via
   `deriveDmV2Key` for `ecdh-v2`, as in v2).
g. Payload parse: truncation or any reserved flag bit set →
   `DM_V3_PAYLOAD_INVALID`.
h. Revision rule (below) → `DM_V3_STALE_REVISION` on a lower revision, or
   an equal revision that is not the same-row re-open.
i. Attachment rows: the **caption is mandatory for a v3 attachment** and
   the receiver binds caption and meta by msgId:
   - v3 meta + v3 caption with **equal msgId** → render.
   - v3 meta + v3 caption with different msgIds → `DM_V3_BINDING_MISMATCH`
     → `Attachment unavailable`.
   - v3 meta + v2 caption, or v2 meta + v3 caption, or v3 meta with no
     caption at all → `DM_V3_BINDING_MISMATCH` → `Attachment unavailable`.
   - legacy all-v2 rows (v2 meta + v2 caption, and caption-less v2 meta)
     remain readable exactly as before until 12.3.
   Revisions of caption and meta are still independent and are **not**
   required to be equal.

## Revision store

Device-local, same pattern and bounds as the IV replay store:

- localStorage key `wire.dm.v3.revisions.v1`; per conversation scope
  (`${endpoint}|${ownUserId}|${peerUserId}`, same `dmScopeKey` as replay);
- entry key `${kind}|${senderFpBase64}|${msgIdHex}` → highest accepted
  `revision` (u32), where kind is `text` or `meta` (caption and meta share
  a msgId, so kind must be part of the key or the second envelope of the
  same message would falsely look like an equal-revision fork);
- bounds mirror the replay store: `DM_V3_REVISION_PER_CONV_MAX` = 2000
  entries per conversation, `DM_V3_REVISION_MAX_CONVERSATIONS` = 50
  conversations, FIFO eviction in both dimensions;
- acceptance: `revision > storedMax` accepts and records;
  `revision == storedMax` accepts **only** for the same-row re-open (same
  IV already recorded for this row id by the replay check — page reload
  must not flag itself) and records nothing new; equal revision with a new
  IV, or any lower revision, is `DM_V3_STALE_REVISION` and updates nothing.
  The store is updated only after a successful decrypt;
- corrupt/missing/wrong-shaped storage reads as empty and never throws
  into the render path; non-numeric entries are treated as absent;
- no secrets inside (msgIds and revisions only).

## Server acceptance (12.2 scope)

`controllers/dm.controller.js` accepts the v3 shape on send, edit, and
attachment upload (caption and meta independently), validated **strictly
regardless of `DM_E2EE_TEXT_ENFORCED`**: version exactly 3, algorithm
`AES-GCM`, iv 12 bytes, ciphertext non-empty, senderFp 32 bytes, **no**
header `msgId`, `keyMaterial.scheme` exactly `"ecdh-v2"` (no
`ephemeralPublicKey` field for this scheme). An envelope claiming version
3 that fails any of this is rejected even with enforcement off (a
half-valid v3 must never be stored as if it were plaintext-era leniency).

For attachment uploads the server additionally enforces the version pair,
because it cannot see inside either ciphertext:

- v3 metadata requires a present v3-shaped caption (including an empty
  plaintext caption envelope — the ciphertext is still non-empty);
- v2 metadata with a non-v2 caption is refused;
- v3 metadata with a v2 caption is refused;
- all of these use the existing 400 `'Caption must be end-to-end encrypted'`
  response style.
- **The server cannot compare the caption msgId with the metadata msgId:**
  both live inside ciphertexts. It enforces the version pair and shape
  only; the msgId equality is enforced by the receiver's authenticated
  binding check. This is a deliberate, documented limit, not an implied
  guarantee.

v2 handling and the unconditional v1 refusal are exactly as before.

## Claims this stage may make (each with its named evidence and limit)

1. **A server that swaps attachment metadata between v3 messages cannot
   make the receiver pair one message's caption with another message's
   metadata.** Receivers require equal authenticated msgIds for a v3
   caption+meta pair and render `Attachment unavailable` on a mismatch.
   Evidence: `tests/dm-v3-wire.test.mjs` — test `v3 attachment: caption
   and meta with the same msgId render; a swapped meta is refused as a
   binding mismatch`; test `12.2 receiver: v3 meta + v2 caption, v2 meta +
   v3 caption and v3 meta with no caption are all "Attachment unavailable"`;
   live real-server/Chromium `tests/dm-v3-sender-live.test.mjs` — test `E2.
   offline caption/meta swaps between REAL v3 attachments are REFUSED by a
   device that opened the originals`.
   Limit: the binding check only covers rows the receiver can decrypt; it
   does not make attachment metadata private from a party who can decrypt
   it, and it does not stop a fresh device from accepting a consistently
   forged first pair.
2. **A device that has already opened a newer revision of a v3 message
   cannot be shown an older revision of that same msgId.** The
   device-local revision store rejects a lower revision as
   `DM_V3_STALE_REVISION` (or the same revision without the same-row
   re-open). Evidence: `tests/dm-v3-wire.test.mjs` — test `v3 text: a
   real v3 row opens and reports version, msgId bytes, revision and replay
   verdict`; test `v3 text: same row re-read is accepted; an edit (higher
   revision, new iv) is accepted; a rollback is not`; test `revision
   store: lower revision is stale, equal revision is stale unless
   same-row re-open, higher is accepted`; live
   `tests/dm-v3-sender-live.test.mjs` — test `E1. pre-edit v3 ciphertext
   restored offline is REFUSED by a device that already opened the newer
   revision`.
   Limits: a **fresh device** has no memory and accepts whatever revision
   the server presents first; rollback protection ends at the FIFO window
   (2000 entries / 50 conversations); it does not protect a message the
   device never opened.
3. **For a row the receiver opened as v3, the "Edited" marker reflects an
   authenticated revision, not the server-supplied `edited_at`.** Evidence:
   `tests/dm-v3-wire.test.mjs` — test `12.2 sender: text mints a FRESH v3
   msgId at revision 0, and an edit reuses it at revision+1 with a fresh
   iv`; `tests/dm-v2-wire-browser-paths.test.mjs` — test `d. editing a v3
   REPLY through the real UI keeps the SAME msgId at revision+1, fresh
   ciphertext/reply_to_id, and shows an authenticated Edited marker`; test
   `d2. editing a LEGACY v2 row after the sender switch becomes a NEW v3
   message at revision 0, and drops the unauthenticated v2 Edited marker`.
   Limits: legacy v2 rows still use the unauthenticated `edited_at`
   fallback until 12.3; this says nothing about the authenticity of
   delete, reaction, or delivery events, and nothing about `edited_at`
   for v2 rows.

**Not claimed in 12.2:** fresh-device rollback protection; rollback
protection older than the FIFO window; authenticity of delete/reaction/
`edited_at`; server-side msgId equality (the server cannot see msgIds);
attachment metadata confidentiality against a decrypting party; any v2
receive refusal (that is 12.3).

## Named tests (evidence)

- `tests/dm-v3.test.mjs` — format/KAT, AAD tamper matrix, payload flags,
  unknown scheme, header-msgId rejection, fresh msgId/revision default,
  and the 12.2 static sender test
  `static: no production send path calls a v2 DM encoder (12.2 sender
  switch)`.
- `tests/dm-v3-wire.test.mjs` — revision store and replay-store rules;
  receiver AAD/binding tamper tests; `12.2 sender: text mints a FRESH v3
  msgId at revision 0, and an edit reuses it at revision+1 with a fresh
  iv`; `12.2 sender: a reply binds replyToId in the v3 AAD`; `12.2 sender:
  only the caption encoder allows empty plaintext; text and meta do not`;
  `12.2 receiver: legacy v2 meta opens with its v2 caption, and a
  caption-less v2 row still opens`; `12.2 receiver: v3 meta + v2 caption,
  v2 meta + v3 caption and v3 meta with no caption are all "Attachment
  unavailable"`.
- `tests/dm-v3-server.test.mjs` — send/edit/upload v3 shape acceptance and
  v1 refusal; `upload: v3 meta and a v3 caption are accepted and stored
  verbatim`; `upload: a v3 meta requires a v3 caption; a missing caption
  or mixed versions are refused`; `upload: malformed v3 meta or caption is
  refused and nothing is stored`.
- `tests/dm-v2-wire-browser-paths.test.mjs` — real composer/reload/edit
  paths plus tests `d.` (v3 edit same msgId/revision 1/Edited marker), `d2.`
  (legacy v2 row edited into a fresh v3 revision 0, marker removed) and
  `d3.` (an edit on a second device reaches this device through the
  `dm-message-edited` push and the next edit continues the same msgId at
  revision 2).
- `tests/dm-v3-sender-live.test.mjs` — real server + real Chromium, real
  v3 senders: `E1.` offline pre-edit ciphertext restore refused after the
  device saw revision 1; `E2.` offline caption/meta swaps between real v3
  attachments refused.
- `tests/dm-v2-attachments-browser.test.mjs` — real browser attachment
  tamper/replay coverage against v3 sender rows.
