# DM envelope v3 (roadmap 12.1 — format, receiver rules, revision store)

Status: **12.1 implemented receiver-side only.** Senders still produce v2.
v2 remains fully readable and writable in this stage. A later stage (12.2)
switches senders to v3; a later stage again (12.3) removes/refuses v2
(clean break — there are no deployed users or production data, so no
migration is owed). No user-facing claim is made yet: this document is the
format contract for the receiver, the revision store, and server-side shape
acceptance of v3.

## What is NOT built yet

- Sender still v2: no production code path calls the v3 encoders (a static
  test pins this). 12.2 switches send paths, the edit flow, attachment
  upload, and the UI "edited" marker (from `revision > 0`).
- v2 is **not** refused anywhere in 12.1 (that is 12.3): the client reads
  v2 exactly as before, the server accepts v2 exactly as before, and v1
  refusal is unchanged.
- No `sentAt` (flags bit 0 reserved, must be 0), no forward-secrecy scheme
  (`keyMaterial.scheme` has exactly one implemented value, `"ecdh-v2"` — the
  same directional X25519+HKDF derivation as v2), no group change, no
  attachment **chunk** change, no schema change, no UI change.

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
the two labels, as in v2.

## Encrypted payload

Inside the ciphertext, a canonical binary prefix followed by the body:

```text
payload := msgId(16 random bytes) || revision(u32be) || flags(u8) || body
flags   := bit 0 reserved for a future sentAt; MUST be 0 in this version —
           receivers reject any set bit
text body := UTF-8 plaintext
meta body := the existing attachment-metadata JSON bytes, unchanged
```

- One message = one `msgId` (16 random bytes, sender-chosen): the caption
  and the attachment metadata of the same message carry the **same** value.
- An edit keeps `msgId`, increases `revision`, and uses a fresh IV.
  (Today — v2 — attachment rows cannot be edited at all: the server edit
  path rejects attachment rows and the client hides edit there, so in
  practice both envelopes of an attachment message stay at revision 0.
  The receiver rules nevertheless treat caption and meta revisions
  independently, as below.)
- `msgId` is now inside the ciphertext and therefore authenticated;
  the server can no longer swap it. The v2 header `msgId` (8 random bytes,
  unauthenticated by design) does not exist in v3.

## Receiver rules (in order)

Implemented in `openDmV2Payload` (`public/js/crypto/messages/dm-v2-wire.js`)
dispatching on version, with crypto in `dm-v2.js`. Every failure renders
the existing fixed `Unable to decrypt` placeholder; no new user-visible
strings. Internal typed errors:

a. `version` not in {2, 3} → unsupported, before any key derivation
   (existing `UnsupportedDmEnvelopeError` gate in `message-crypto.js`,
   extended to admit 3). v2 then follows the old path byte-for-byte.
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
i. Attachment rows, when both the caption and the meta are v3: they must
   have **equal `msgId`** (compared as raw bytes), else
   `DM_V3_BINDING_MISMATCH` for the row. Their revisions are independent
   and are **not** required to be equal. A mixed pair (v3 caption + v2
   meta, or v2 caption + v3 meta) and a caption-less attachment (meta
   only) have no caption `msgId` to compare; they are not bound by this
   check in 12.1 — see limits below.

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

**Honest limits (also the claims boundary):** a rolled-back row older than
the FIFO window is accepted again; a fresh device has no memory and accepts
whatever revision the server presents first. This store closes rollback
*on devices that have seen a newer revision*; it is **not** fresh-device
rollback protection, and no such claim is made.

**Binding scope limits (12.1):** the caption/meta `msgId` equality check
applies only when **both** envelopes are v3. A mixed-version attachment row
is not bound (v2 has no authenticated `msgId` to compare), and a
caption-less attachment row has no caption to compare against. For a
caption-less v3 row the revision store still rejects a lower or equal
revision of the same `msgId`, and the IV replay store still blocks a re-used
IV, but an unseen historical meta envelope carrying a different `msgId` is
not detected as a swap. No 12.1 sender emits v3; 12.2 must decide whether to
reject mixed pairs and how (if at all) caption-less attachment rows are
bound. For caption+meta v3 pairs, the rules are pinned by
`tests/dm-v3-wire.test.mjs` — test `v3 attachment: caption and meta with the
same msgId render; a swapped meta is refused as a binding mismatch` and
test `v3 attachment: a refused binding does not record the meta revision, so
the honest row can still open`.

## Server acceptance (12.1 scope)

`controllers/dm.controller.js` accepts the v3 shape on send, edit, and
attachment upload (caption and meta independently), validated **strictly
regardless of `DM_E2EE_TEXT_ENFORCED`**: version exactly 3, algorithm
`AES-GCM`, iv 12 bytes, ciphertext non-empty, senderFp 32 bytes, **no**
header `msgId`, `keyMaterial.scheme` exactly `"ecdh-v2"` (no
`ephemeralPublicKey` field for this scheme). An envelope claiming version
3 that fails any of this is rejected even with enforcement off (a
half-valid v3 must never be stored as if it were plaintext-era leniency).
v2 handling and the unconditional v1 refusal are exactly as before.

## Encoders (for tests and 12.2)

`encryptDmV3` / `encryptDmAttachmentV3` in `dm-v2.js` and
`buildDmV3Content` / `buildDmV3AttachmentMetaContent` in
`dm-v2-wire.js` mirror their v2 counterparts (same key derivation, same
gate on the send side) with injectable `msgId`/`revision`/`iv` for tests.
Production send paths do not call them in 12.1 — a static test asserts
that, so "sender still v2" stays honest until 12.2.

## Named tests (evidence)

The format, receiver-rule, revision-store and server-acceptance claims above
are pinned by these named tests (no line-number citations):

- `tests/dm-v3.test.mjs` — test `v3 KAT: oracle reproduces the pinned literals (text rev 0/1, meta rev 0)`; test `v3 KAT: module AAD, payload, envelope and ciphertext match; module decrypts oracle bytes`; test `v3 AAD tamper matrix: changing any committed field fails the open`; test `v3 payload: truncation and reserved flags rejected; builder refuses flags`; test `v3 unknown scheme: DM_V3_UNSUPPORTED before any decryption attempt`; test `v3 validate: header msgId present is invalid; v2 shape rejected by v3 validator and vice versa`; test `v3 msgId: fresh mints are 16 bytes and encrypt defaults to revision 0`; test `static: production send paths do not call the v3 encoders`.
- `tests/dm-v3-wire.test.mjs` — test `revision store: key shape is wire.dm.v3.revisions.v1 -> endpoint|own|peer -> kind|senderFp|msgId`; test `revision store: lower revision is stale, equal revision is stale unless same-row re-open, higher is accepted`; test `revision store: kind and senderFp are separate marks for the same msgId`; test `revision store: FIFO eviction at 2000 entries per conversation`; test `revision store: above 50 conversations the oldest scope is dropped wholesale`; test `revision store: corrupt or non-object storage reads as empty and never throws`; test `revision store: a throwing localStorage cannot break receive (no mark, no throw)`; test `revision store: isolation across accounts and endpoints`; test `v3 text: a real v3 row opens and reports version, msgId bytes, revision and replay verdict`; test `v3 text: same row re-read is accepted; an edit (higher revision, new iv) is accepted; a rollback is not`; test `v3 text: caption and meta revisions are tracked independently for one msgId`; test `v3 replay store: copied row is rejected with DM_V2_REPLAY and the copy is not recorded`; test `v3 receive: unknown scheme and header msgId are refused before any key work or pinning`; test `v3 receive: a substituted peer key does not open a forged v3 row`; test `v3 receive: a row forged as our OWN does not open under a key the server supplies`; test `v3 receive: the stored replyToId is AAD-bound`; test `v3 receive: relabelled sender/recipient ids do not open`; test `v3 receive: altering the AAD-bound keyMaterial / senderFp / iv fails the open`; test `message-crypto: decryptDmTextV2 opens v3 and reports {version:3, msgIdHex, revision} through onEnvelopeInfo`; test `message-crypto: decryptDmTextV2 still opens v2 and reports its header msgId with revision null`; test `message-crypto: v1 is still refused before any key work, and onEnvelopeInfo does not fire on a stale v3 row`; test `v3 attachment: caption and meta with the same msgId render; a swapped meta is refused as a binding mismatch`; test `v3 attachment: a refused binding does not record the meta revision, so the honest row can still open`; test `v3 attachment: a stale meta revision is refused as a placeholder, not rendered`; test `v3 attachment: reply-quote meta is bound the same way`.
- `tests/dm-v3-server.test.mjs` — test `send: a well-formed v3 envelope is accepted and stored byte-identically`; test `send: a v2 envelope is still accepted unchanged (positive control)`; test `send: malformed v3 shapes are refused with 400 DM_NOT_ENCRYPTED and nothing is stored`; test `send: v1 is still refused unconditionally with DM_V1_REJECTED`; test `send: with DM_E2EE_TEXT_ENFORCED=false plaintext returns, but invalid v3 and v1 are still refused`; test `edit: a v3 envelope replaces a v2 message and is stored verbatim`; test `edit: malformed v3 shapes are refused and leave the stored row byte-identical`; test `edit: with DM_E2EE_TEXT_ENFORCED=false a malformed v3 edit is still refused; v1 edit too`; test `upload: v3 meta and a v3 caption are accepted and stored verbatim`; test `upload: a v3 meta with no caption is accepted`; test `upload: malformed v3 meta or caption is refused and nothing is stored`; test `upload: v1 in either field is still refused with DM_V1_REJECTED; valid v3 passes while enforcement is off`.
