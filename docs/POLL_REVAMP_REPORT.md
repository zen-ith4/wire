# Poll revamp report

Branch `banana` (from `merge/main-into-forward`, `bf9511f`). Commits:
`415420b` (preview helper, group-only), `c2adb3e` (modes/retraction),
`1e47f68` (card), `78c137a` (dialog), `121b1d6` (tests). No push.

## Decisions
- Polls are group-only for creation; old DM polls still render.
  DM list/search previews and notifications use the shared
  `pollPreviewText` helper (`public/js/chat/poll-preview.js`).
- Modes: `anonymous` (hide voter names), `locked` (first vote wins),
  `quiz` (locked + correct index, self-grading). All are plain
  booleans in the existing `⟦poll⟧` JSON; no wire-format change.
- Locked polls keep the first vote per sender in aggregation;
  retractions only remove votes on unlocked polls.
- "Anonymous" is UI-level only; vote messages still identify the
  sender. A modified client can read a quiz answer early.

## Verification
- `tests/polls.test.mjs` — 9 tests pass.
- `tests/ui/polls.playwright.mjs` — all steps pass (create-vote,
  dm-no-poll-creation, locked-and-retract, anonymous-and-quiz, phone).
- Screenshots: `../wire-notes/poll-screens/` (dialog, card before/after
  vote, quiz dialog, quiz correct).
