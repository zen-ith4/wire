# Group @mentions (R6.2, decision D2 compatibility plan)

Roadmap item R6.2 (P2, L, F-019): group messages gain `@`mentions — composer
autocomplete from the group's member list, a signed list of mentioned user ids
inside the encrypted envelope, chip rendering, and a mention bypass of the R2.2
per-conversation mute on web/Electron. This document is the design of record
for the item; test references are named (file + symbol/test title), and
`tests/docs-claims.test.mjs` checks every citation still resolves.

## 1. The constraint that shapes everything: the envelope is opaque to the server

The server stores `group_messages.content` verbatim and never parses the
envelope (beyond the length check in `sendMessageHandler`, which matches the
column's own CHECK). Everything a mention needs — who was mentioned, whether
that was intended — therefore lives inside the encrypted envelope, produced
and validated client-side. Rule 4 of the roadmap applies directly: mentions
are a client-side feature; the server must never learn who mentioned whom
beyond what it already learns from every envelope (message id, sender key id,
reply target, timestamps).

Rule 6 applies too: older clients are stale (the README says the APK and
Electron builds are not auto-updated), so the extension must be safe for
them — no crash, no misrender, no weakened authentication, and no silent loss
of messages they can still understand.

## 2. The extension mechanism (decision)

**An optional, signed, trailing field on the existing envelope — no version
bump.** The group envelope stays `v: 2`; messages that mention at least one
member carry one extra top-level key, `mentions`, and the signed bytes gain
one optional trailing slot. When a message has no mentions, neither the
envelope nor the signed bytes change by a single byte — which is what keeps
plain traffic 100% compatible with old clients.

This is the same mechanism the attachment slot already uses
(`signing.js`'s `buildAttachmentSlot` + `UNBOUND_ENVELOPE_KEYS`): an optional
slot in `encodeSignedBytes`, empty when absent, validated on every use. D2
(one versioning scheme for all envelope extensions) is satisfied because
this mechanism is the scheme: every future extension (forward label, timers
over the wire, polls) adds one optional signed slot and one optional envelope
key under the same rules, and a receiver that does not know an extension
fails closed on messages carrying it instead of misrendering them. A clean
version bump is reserved for extensions that would have to change the
meaning of existing fields; none does today.

### 2.1 Envelope shape (only for messages WITH mentions)

```json
{
  "v": 2,
  "alg": "AES-GCM",
  "senderKeyId": "...",
  "counter": 17,
  "iv": "...",
  "ciphertext": "...",
  "reply_to_id": null,
  "sig": "...",
  "mentions": [5, 12]
}
```

- `mentions`: array of positive integers (user ids), sorted ascending,
  deduplicated, length 1..32. The sender emits the key only when the array is
  non-empty; an empty array is never sent and never accepted as a state.
- The value on the wire is JSON for the client's convenience; the signed bytes
  carry the canonical form (§2.2), so the wire representation never affects
  verification.

### 2.2 Signed bytes

`encodeSignedBytes` gains an optional `mentions` field, appended after the
attachment slot — **conditionally**: only when the value is a non-empty
array does the field appear at all. This matters: an always-present empty
field would change the signed bytes of every existing message and break the
known-answer vectors in `tests/groups/group-signing.test.mjs` and
`tests/groups/group-attachment-binding.test.mjs`. Absent/null/empty means the
field is not appended, so messages without mentions keep byte-identical
signed bytes.

- present → the decimal ids joined by commas (`"5,12"`), sorted ascending, as
  UTF-8 text (type byte 0). Commas cannot appear inside a decimal integer, so
  the encoding is unambiguous; sorting makes it canonical, and the field's
  presence-or-absence is derived identically by signer and verifier from
  whether the envelope carries the key.

Verification reconstructs the same bytes from the parsed envelope: a receiver
that knows mentions verifies envelopes with and without the key correctly;
an old receiver that does not know the key constructs today's bytes, the
signature does not match, and the message fails verification (§6).

### 2.3 What is NOT bound into mentions

- **AAD unchanged.** `messageAad` keeps its current fields. The AAD is
  derived before decryption from fields every receiver already parses; adding
  mentions there would make old clients fail decryption outright (a dropped
  message, silently) instead of showing the honest placeholder. The signature
  is what authenticates mentions, and it is checked before mentions are read.
- **No schema change.** No column, no migration, no server code path.

## 3. Validation (client, at encrypt time)

`encryptGroupMessage` gains a `mentions` option, validated before anything
is signed:

- must be an array (or absent);
- every element a positive safe integer;
- deduplicated and sorted;
- at most `GROUP_MENTION_MAX` (32) distinct ids — a message mentioning more
  than 32 members is refused with an explicit error rather than silently
  truncated, so the send fails visibly and the user can remove mentions;
- self-mention is allowed and special-cased nowhere: it renders like any
  other chip and never notifies its author (the notification path already
  skips own messages).

On the receive side the parser is deliberately lenient about SHAPE only after
the signature has verified: an envelope carrying a `mentions` value that is
not a valid array of positive integers is treated as "no mentions" (no chip,
no bypass) rather than failing the message — the signature already proved the
sender intended whatever valid value is there, and a garbage value cannot
forge a bypass because bypass keys off verified sender-held ids only.

## 4. Client behavior

### 4.1 Composer autocomplete (new module `public/js/chat/mentions.js`)

- Triggered while typing in the group composer: the text before the caret
  matches `(?:^|[^\w])@([a-zA-Z0-9_]*)$` with at least one fragment character.
- Suggestions: group members whose username starts with the fragment
  (case-insensitive), excluding the current user, capped at 8, stable order
  (member list order).
- Keyboard: ArrowUp/ArrowDown move, Enter/Tab accept, Escape closes; the
  popup is `role="listbox"` with `aria-activedescendant`, and the accepting
  row announces the username.
- Acceptance replaces the `@fragment` token with `@username` plus a trailing
  space, restores caret and focus after the input area.
- The member list comes from the caller (group.js passes the live roster via
  a getter), so membership changes take effect without a refetch hook in the
  module. The popup closes on send start, on Escape, on blur-out, and when
  the group view closes.
- No styling animation: the popup appears/disappears instantly
  (`prefers-reduced-motion` compatible by construction).

### 4.2 Mention resolution at send time

There is no position bookkeeping between the popup and the send: the composer
text is the source of truth. `buildTextBody` (group.js) resolves every
`@token` in the outgoing text against the member roster (case-insensitive
username match, whole token) and passes the resulting ids to
`encryptOutgoingGroupMessage`. A user who types `@al` and sends without
completing simply sends plain text — which is also how it renders (§4.3).
This keeps drafts (session-only, D1), edits and the retry path consistent
without any state that can drift from the text.

### 4.3 Chip rendering

`formatting.js` gains an optional `memberIndex` option; when present it adds
one tokenizer alternative for `@username` tokens (same no-lookbehind,
context-character style as its italic rule). A token whose username is in the
index renders as

```html
<span class="chat-mention" data-user-id="12">@alice</span>
```

and anything else stays escaped plain text. Mentions never render inside code
spans or fenced blocks (code content is literal, as everywhere else in the
pipeline). The index is built from the member roster by the render caller
(group.js passes it through `decorateGroupMessages` → the decorated row →
`messageBodyHtml` → `formatMessageHtml`), so a group whose roster has not
loaded renders plain `@text` until the roster is there — graceful, never an
error. DM rendering passes no index, so DM bubbles are untouched.

The username on screen is always the roster's current username; the chip's
`data-user-id` is the resolved id. Every interpolated value is escaped; the
chip markup itself is a fixed string (rule 3 inventory row + hostile-input
tests).

### 4.4 Notification bypass of the mute (web/Electron only)

`shouldNotifyGroup` changes its mute gate from "muted ⇒ silent" to "muted ⇒
silent UNLESS the verified envelope's `mentions` includes the current user
AND this is not a native build". The received-sound gate in group.js gets the
same bypass so a muted group stays quiet in every other respect. Native
builds keep the mute absolutely: sender-set mention metadata visible to the
server for push would be a privacy tradeoff, and the roadmap defers that
decision separately — so on Android a mention behaves exactly like any other
message in a muted group.

The decorated message carries the parsed `mentions` array (or null) from
`decryptGroupMessageDetailed`, and `onDecrypted`/`onGroupMessageArrived` run
after decoration, so the bypass sees verified data only.

## 5. What deliberately does NOT change

- The server: no route, no column, no validation change. The envelope stays
  opaque ciphertext to it.
- The key agreement, KDMs, sender-key rotation, reply binding, attachment
  binding, replay protection: untouched.
- DMs: no mentions (two parties need none).
- Search, drafts, forwarding: untouched. Forwarding re-encrypts fresh content
  and passes no mentions — a forward of a mention message is plain text,
  because the mention was the original author's intent, not the forwarder's.
  Groups have no message-edit path, so there is no edit edge case.

## 6. Compatibility plan (rule 6)

| Sender | Receiver | Plain message | Message WITH mentions |
|--------|----------|---------------|----------------------|
| new | new | works | works, chips + bypass |
| new | old (no mentions support) | works, unchanged bytes | signature verification fails ⇒ "unverified" placeholder, never silently dropped, never misrendered |
| old | new | works (envelope without the key verifies with the empty slot) | cannot happen — old clients cannot emit mentions |

The placeholder outcome for old receivers is the same honest failure the DM
v3 clean break documents: the user sees that something arrived and could not
be rendered, instead of a silent hole or a corrupted bubble. The server needs
no change because it never inspects the envelope.

## 7. Honest limits

- A mentioned member who changes their username afterwards leaves older
  messages rendering the old `@name` as plain text (the roster no longer
  matches the token). The mention id in the envelope stays signed and intact;
  only the visual chip is lost.
- The server learns nothing about mentions, but it still learns which group
  messages exist, when, and how big they are — the usual metadata exposure,
  unchanged by this feature.
- Muted groups on native builds stay fully silent (deliberate, §4.4).
- 32 mentions per message is a cap, not a budget statement: past it the send
  is refused, not truncated.

## 8. Test plan

### Crypto (`tests/groups/group-mentions.test.mjs`, node WebCrypto)

- round-trip: encrypt with mentions → decrypt returns the same ids (sorted,
  deduped); envelope carries `mentions` and `v: 2`;
- regression: a message without mentions produces byte-identical signed bytes
  and an envelope without the key (the old-client contract);
- tamper: flipping one mention id after signing fails verification
  (`UnverifiedMessageError`), and so does swapping the whole `mentions` array;
- validation: non-integer / negative / duplicate / over-cap inputs refused at
  encrypt time;
- lenient parse: a verified envelope with a malformed `mentions` value
  decrypts with mentions null;
- forward-compat fixture: an envelope without the key verifies through the
  new code path (the old→new row).

### Rendering (`tests/csp-xss-render.test.mjs`, `tests/mentions.test.mjs`)

- hostile tokens: `@<img onerror=...>`, `@a.b`, nested markers around a
  mention, a mention inside a code span stays literal, pathological length
  stays escaped;
- pure logic: token detection boundaries, roster matching (case-insensitive,
  whole token), chip HTML shape, autocomplete fragment matching and exclusion
  of self.

### Server (passthrough insurance)

- one test in the existing groups server suite: a send carrying a `mentions`
  key in the envelope is stored and returned verbatim (the server must never
  grow a strict parser that could reject valid envelopes).

### Acceptance (`tests/ui/group-mentions.playwright.mjs`)

- alice mentions bob in a group; bob's thread shows the chip; a second
  mention of a non-member name renders plain; keyboard-only autocomplete
  flow; muted bob still gets the notification (non-native dispatch path).

### Docs

- `docs/SECURITY_CLAIMS.md` paragraph + citations (claims rule (b));
- `docs/facts.json`: `GROUP_MENTION_MAX` if the cap is repeated in docs;
- `.claude/skills/group-e2ee-sender-keys/` bullet (rule (b) requires the skill
  to move with claims);
- `docs/MANUAL_TEST_CHECKLIST.md` section; sw-manifest regen for the new
  module (rule: every new public/js file).

## 9. Phasing

1. **Crypto** — signed optional slot, envelope field, validation, crypto
   tests, claims/facts/skill, `npm run test:docs`.
2. **Client rendering + composer** — `mentions.js`, formatting integration,
   member-index plumbing through group.js/thread.js/message-body.js, chip
   CSS, XSS tests, i18n if any string is added.
3. **Notification bypass + acceptance** — `shouldNotifyGroup`/sound gate,
   playwright acceptance, manual checklist, full regression sweep.