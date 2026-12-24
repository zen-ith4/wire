# Polls (R6.8)

Roadmap item R6.8 (P3, L, F-023): polls as a special message type,
votes as small encrypted messages, aggregation in the client. The
roadmap gated this on R3.3 and R6.2 settling the envelope approach —
both are done, and both settled on **no envelope change**: mentions
ride as a conditional signed field, previews as a plaintext marker.
Polls follow the same precedent: **a plaintext marker inside the
encrypted content**, so no version bump, no AAD change, and old
clients see the marker as text at worst.

## 1. Markers

Two suffix/whole-content markers, both in `public/js/chat/poll.js`:

- **Poll creation**: the message text is the question, plus a suffix
  marker `⟦poll⟧{"options":["A","B"]}`. The poll's id is the server id
  of the creation message (known only once confirmed, which is when
  cards render).
- **Vote**: a message whose entire content is
  `⟦vote⟧{"poll":<creation message id>,"option":<index>}`. Votes are
  normal encrypted messages through the normal send path — no
  dedicated endpoint, no envelope field.

Limits: 2–10 options, each 1–120 chars, question 1–200 chars. A
malformed marker (bad JSON, out-of-range counts, empty options) is
stripped silently and renders no card — never raw marker text.

## 2. Aggregation (client-side, honest)

- A poll tracker scans the loaded message history for poll and vote
  markers. Votes keyed by `poll` id; per sender, the **latest** vote
  (highest message id) wins, so changing your vote is just sending
  another vote message.
- Votes for unknown polls, or with an out-of-range option index, are
  dropped. Aggregation is eventually consistent per client: two
  clients that have seen different vote sets show different counts,
  which is inherent to "votes are messages".
- Vote messages render **no bubble** — they only update the poll
  card. Search and copy use marker-stripped text, as with the forward
  and preview markers.

## 3. Rendering and interaction

- The poll card renders below the bubble: the question, one button per
  option showing its count, and your current vote highlighted. Buttons
  are real `<button>`s (keyboard-operable, `aria-pressed` for the
  selected option, `role="radiogroup"` on the option list).
- Clicking an option sends a vote message via the composer's normal
  `setInputText` + `send()` path; the pending preview strips the vote
  marker so no `⟦vote⟧…` text ever paints. The card re-renders from
  tracker state when the vote (yours or anyone's) arrives.
- Creation UI: a poll button in the composer opens a dialog
  (question + option rows, add/remove, 2–10 options). Submit sets the
  input to `question + marker` and sends through the normal path.
- Forwarding a poll message carries the marker, but votes reference
  the original message id, so a forwarded poll shows fresh results.
  Documented, not hidden.

## 4. What deliberately does NOT change

- Envelopes, key material, AAD, signatures, server storage: untouched.
  The markers are ciphertext to the server.
- No close/reopen, no anonymous votes, no multiple-choice — v1 is
  single-choice, attributed, always-open.
- No recipient-side fetching of anything; a poll is data the sender
  embedded.

## 5. Test plan

### Unit (`tests/polls.test.mjs`)

- marker round-trip and validation (option count bounds, lengths,
  malformed JSON stripped, vote shape validation);
- aggregation: latest vote per sender wins, unknown polls and
  out-of-range options dropped;
- card HTML: hostile option text escaped, `aria-pressed` on the
  selected option only.

### Acceptance (`tests/ui/polls.playwright.mjs`)

- `create-vote`: alice creates a poll in a group; bob votes; both
  clients show updated counts; alice changes her vote and the count
  moves;
- `dm-poll`: a poll in a DM works the same way;
- `phone`: 390px viewport — the card fits without sideways scroll.

### Docs

- `docs/SECURITY_CLAIMS.md` paragraph + citations; checklist section;
  sw-manifest regen for the new module.

## 6. Phasing

1. **Core** — `poll.js` markers, tracker, card HTML + unit tests.
2. **Client** — composer poll button + dialog, send wiring,
   rendering in thread.js/dm.js, pending-preview stripping, i18n.
3. **Acceptance** — Playwright test, checklist, claims, full sweep.
