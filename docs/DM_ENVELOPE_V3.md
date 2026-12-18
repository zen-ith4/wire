# DM envelope v3 (roadmap 12.2 sender; 12.3 — v3 is the only version)

Status: **v3 is the only DM envelope version (12.3 clean break).** Every
production DM SEND path emits v3 (12.2), and since 12.3 the client refuses
any received envelope whose version is not exactly 3 and the server
refuses to store v1 or v2 envelopes on send, edit and upload. Old v2 rows
simply render the fixed placeholders. There are no deployed users and no
data to migrate.

12.3 does **not** touch group messages, attachment chunk encryption, the
schema, the shared directional key derivation or its HKDF labels, or the
v3 wire format fixed in 12.1 (`version: 3`, no header `msgId`,
`keyMaterial.scheme: "ecdh-v2"`, payload
`msgId(16) || revision(u32be) || flags(u8) || body`). Changing any of those
is a new version, not an edit of this one.

## Kept "v2" names mean the key schedule

The v3 envelope keeps the DM key schedule introduced with v2 and keeps its
historical v2 names: `deriveDmV2Key` (`public/js/crypto/messages/dm-v2.js`),
the HKDF labels `Wire-E2EE-DM-v2-a2b` / `Wire-E2EE-DM-v2-b2a`, the `DM_V2_*`
constants (algorithm, validation limits, fingerprint/IV/tag lengths) and the
`dm-v2*.js` file names. `keyMaterial.scheme` is `ecdh-v2` for the same
reason. These names mean the **key schedule**, not the envelope version: the
envelope version is `DM_V3_VERSION` (3), and v2 envelopes are refused
(12.3). Do not rename them as part of a v3 change.

## What 12.2 built, and what it did not

- **Sender switched (12.2), v2 encoders deleted (12.3).** All DM sends go
  through `encryptDmText` / `encryptDmCaption` / `encryptDmAttachmentMeta`
  (`public/js/crypto/messages/message-crypto.js`). A static test fails if any
  production file outside `public/js/crypto/messages/` still calls a v2 DM
  encoder name: `tests/dm-v3.test.mjs` — test `static: no production send
  path calls a v2 DM encoder (12.2 sender switch)`. The v2 sender functions
  themselves were deleted in 12.3.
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
  - A **v2 row** has no authenticated msgId or revision and no longer
    opens at all (12.3): it renders the fixed placeholder with no edit
    affordance. There is no v2-to-v3 row edit path any more.
  - Attachment rows cannot be edited: the server edit path returns 400 and
    the UI hides edit there, so caption/meta revisions stay 0 in practice.
- **UI "Edited" marker.** The marker is shown only from the
  **authenticated** `revision > 0` of a row this client opened as v3; the
  server-supplied `edited_at` is never read for display (a v3 revision-0
  row with an `edited_at` shows nothing, and neither does a refused v2
  row). The text is the existing plain "Edited".
- **v1/v2 refusal (12.3).** The client refuses any received envelope whose
  version is not exactly 3 before key derivation or sender-key selection;
  the server refuses v1 (`DM_V1_REJECTED`) and v2 (`DM_V2_REJECTED`)
  envelopes on send, edit and upload. Old v2 rows render the fixed
  placeholders ("Unable to decrypt" / "Attachment unavailable").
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

Implemented in `openDmV2Payload` (`public/js/crypto/messages/dm-v2-wire.js`),
gated in `message-crypto.js`, with crypto in `dm-v2.js`. Every failure
renders the existing fixed `Unable to decrypt` placeholder; attachment
binding failures render the existing `Attachment unavailable` string. No
new user-visible strings. Internal typed errors:

a. `version` !== 3 (v2 and v1 included) → unsupported, before any key
   derivation or sender-key selection (the `UnsupportedDmEnvelopeError`
   gate in `message-crypto.js`, defence in depth in the wire opener).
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
   `deriveDmV2Key` for `ecdh-v2`, as in v2). That directional key is
   derived from the reader's identity private key and the peer's identity
   public key, so a device that restored the identity from a Recovery Key
   (11.3) derives the same key and opens the same history; nothing here
   depends on the password. Evidence: `tests/recovery-login-ui-browser.test.mjs`
   — test `recovery login UI: fresh profile recovers with the key, keeps
   DM/group history` (the 11.4 test title: `recovery login UI: fresh profile
   recovers with the key, shows the new key before /complete, keeps history`).
g. Payload parse: truncation or any reserved flag bit set →
   `DM_V3_PAYLOAD_INVALID`.
h. Revision rule (below) → `DM_V3_STALE_REVISION` on a lower revision, or
   an equal revision that is not the same-row re-open.
i. Attachment rows: the **caption is mandatory for a v3 attachment** and
   the receiver binds caption and meta by msgId:
   - v3 meta + v3 caption with **equal msgId** → render.
   - v3 meta + v3 caption with different msgIds → `DM_V3_BINDING_MISMATCH`
     → `Attachment unavailable`.
   - v3 meta with no caption at all → `DM_V3_BINDING_MISMATCH` →
     `Attachment unavailable`.
   - any v2 envelope (meta or caption, with or without a caption) is
     refused by the version gate in (a) before binding is even considered;
     a v3 meta whose caption is v2 therefore never renders, and the
     caption row itself renders `Unable to decrypt`.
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

## Server acceptance (12.3: v3 only, unconditional)

`controllers/dm.controller.js` accepts **only** the v3 shape on send, edit,
and attachment upload (caption and meta independently), validated
strictly: version exactly 3, algorithm `AES-GCM`, iv 12 bytes, ciphertext
non-empty, senderFp 32 bytes, **no** header `msgId`,
`keyMaterial.scheme` exactly `"ecdh-v2"` (no `ephemeralPublicKey` field
for this scheme). There is no enforcement switch any more
(`DM_E2EE_TEXT_ENFORCED` was removed in 12.3): plaintext, malformed v3
and every other version are refused. Legacy envelopes are refused by
version first, unconditionally, with frozen bodies: v1 →
`DM_V1_REJECTED`, v2 → `DM_V2_REJECTED` (checked on send, edit, and on
upload for meta or caption, before shape validation).

For attachment uploads the server additionally enforces the caption pair,
because it cannot see inside either ciphertext:

- v3 metadata requires a present v3-shaped caption (including an empty
  plaintext caption envelope — the ciphertext is still non-empty);
- a missing caption uses the existing 400 `'Caption must be end-to-end
  encrypted'` response; any v2 field uses `DM_V2_REJECTED` instead.
- **The server cannot compare the caption msgId with the metadata msgId:**
  both live inside ciphertexts. It enforces the version pair and shape
  only; the msgId equality is enforced by the receiver's authenticated
  binding check. This is a deliberate, documented limit, not an implied
  guarantee.

The v1 refusal is unchanged; v2 now has the same unconditional frozen refusal.

## Claims this stage may make (each with its named evidence and limit)

0. **v1 and v2 envelopes are refused by client and server alike.** A
   received envelope whose version is not exactly 3 is refused before any
   key derivation or sender-key selection and renders the fixed
   placeholder; the server refuses v1 (`DM_V1_REJECTED`) and v2
   (`DM_V2_REJECTED`) on send, edit and upload. Evidence:
   `tests/dm-v2-refusal.test.mjs` — test `12.3 refusal: v2 text is refused
   with DM_ENVELOPE_UNSUPPORTED and zero derivations`,
   `tests/dm-v2-refusal-server.test.mjs` — test `send: v2 is refused with
   the frozen DM_V2_REJECTED body even with DM_E2EE_TEXT_ENFORCED=false set`;
   `tests/dm-v3-server.test.mjs` — test `upload: a v3 meta requires a v3
   caption; missing caption refused, any v2 field refused with
   DM_V2_REJECTED`.
   Limit: refusal is by header version on the server (shape-only, as
   always); a v2-labelled row a hostile server rewrites to claim v3 still
   fails the receiver's shape/AAD checks and renders the placeholder.
1. **A server that swaps attachment metadata between v3 messages cannot
   make the receiver pair one message's caption with another message's
   metadata.** Receivers require equal authenticated msgIds for a v3
   caption+meta pair and render `Attachment unavailable` on a mismatch.
   Evidence: `tests/dm-v3-wire.test.mjs` — test `v3 attachment: caption
   and meta with the same msgId render; a swapped meta is refused as a
   binding mismatch`; test `12.3 receiver: v3 meta + v2 caption, v2 meta +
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
   `d2. a legacy v2 row renders the fixed placeholder and no Edited marker
   (12.3 refusal)`.
   Limits: this says nothing about the authenticity of delete, reaction,
   or delivery events; `edited_at` is server metadata and is never used
   for the marker (a v2 row that somehow carries one shows nothing).

**Not claimed:** fresh-device rollback protection; rollback
protection older than the FIFO window; authenticity of delete/reaction
events; server-side msgId equality (the server cannot see msgIds);
attachment metadata confidentiality against a decrypting party.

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
  `12.3 receiver: v2 meta is refused with its v2 caption and caption-less
  ("Attachment unavailable")`; `12.3 receiver: v3 meta + v2 caption, v2
  meta + v3 caption and v3 meta with no caption are all "Attachment
  unavailable"`.
- `tests/dm-v3-server.test.mjs` — send/edit/upload v3 shape acceptance,
  v1/v2 refusal and plaintext refusal; `upload: v3 meta and a v3 caption
  are accepted and stored verbatim`; `upload: a v3 meta requires a v3
  caption; missing caption refused, any v2 field refused with
  DM_V2_REJECTED`; `upload: malformed v3 meta or caption is refused and
  nothing is stored`.
- `tests/dm-v2-refusal.test.mjs` — client refusal with a derivation spy:
  v2 text/meta and v1 refused with zero `deriveDmV2Key` calls.
- `tests/dm-v2-refusal-server.test.mjs` — frozen `DM_V2_REJECTED` body on
  send/edit with the leftover rollback env var set in the server env.
- `tests/dm-v2-wire-browser-paths.test.mjs` — real composer/reload/edit
  paths plus tests `d.` (v3 edit same msgId/revision 1/Edited marker), `d2.`
  (legacy v2 row renders the placeholder, no Edited marker) and
  `d3.` (an edit on a second device reaches this device through the
  `dm-message-edited` push and the next edit continues the same msgId at
  revision 2).
- `tests/dm-v3-sender-live.test.mjs` — real server + real Chromium, real
  v3 senders: `E1.` offline pre-edit ciphertext restore refused after the
  device saw revision 1; `E2.` offline caption/meta swaps between real v3
  attachments refused.
- `tests/dm-v2-attachments-browser.test.mjs` — real browser attachment
  tamper/replay coverage against v3 sender rows.
