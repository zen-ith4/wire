# PR Description — `feat/forward-attachments` (merge of `main`)

Draft for review. **Proposed split into reviewable PRs** (dependencies
noted); branches were not created. Nothing here is pushed.

## Summary

This branch merges `origin/main` (`5b56b10`, Secret Key 13.2b/13.3a,
scheme-3 only, CI + security tooling) into the roadmap work done on
`feat/forward-attachments` (153 branch-only commits). The merge commit
is `e4138b1`; the scheme-2 → scheme-3 fixture ports are in `53910c6`.
See `docs/MERGE_NOTES_MAIN_2026-12.md` for the full conflict inventory
and `docs/TEST_FIX_REPORT.md` for the pre-merge fix pass.

### Roadmap groups (branch work, by roadmap item)

- **R0 (polish)**: own group bubbles no longer repeat the sender name
  (`f97c1c5`); "recipient has no key" explanation instead of a generic
  Send failure (`f6f3457`); remember-me security disclosure (`2dd07ca`).
- **R2 (push)**: group FCM push + server-side mute mirror
  (`a11594d`).
- **R3 (chat)**: session-memory drafts (`29fed40`); group thread parity
  (`ea9a7d7`); forward text messages — picker, per-recipient
  re-encryption, Forwarded label (`ace364e`); in-conversation search
  (`e205d37`); forward attachments (`41cc133`, mirrored forward icon
  `d0c1be7`).
- **R4 (safety)**: block a user, DM-only server enforcement
  (`82ef959`); report a user — admin-only list/dismiss (`43c79e7`).
- **R5 (i18n / RTL)**: string catalog + waves 1–4 (`5d2240c` … `46f900a`);
  RTL mirroring (`c99842b`); logical CSS properties (`3214a71`).
- **R6 (chat features)**: message formatting (`5e322b3`); disappearing
  messages (`42710e7` … `e6cda49`); hostname chips + suspicious-link
  confirmation (`3dbae3f`); signed mentions extension on the `v: 2`
  envelope (`313f3fe` … `b28ea2b`); saved messages (`f862b86` …
  `d3d6137`); link previews (`569ad79` … `ab2bdb6`); polls/votes
  (`2c52ac1` … `2212741`); invite links (`8bec232` … `38d64d7`).
- **R7 (a11y / nav / auth)**: sign out of all devices (`8558f30`);
  `content-visibility` on `.chat-msg` (`77758d8`); focus trap +
  announcer (`e0960f3`); in-chat shortcuts (`047c91a`); nav re-fetch
  on focus (`d04daa0`); socket origin gate (`3002d6e`).
- **Test fix pass**: 30 failing tests/files fixed cluster by cluster
  (`7401279` … `cf1f11a`); final pre-merge run: 2378 tests, 0 fail.

### What `main` brought in

Secret Key server + client service (dark, flag-gated, 13.2b/13.3a),
scheme-3-only cleanup (`d262da0`, `ae9fdb3`), CI workflows + sharded
test runner, security tooling, `utils/envFlags.js`. The merge keeps
main's scheme-3 base everywhere; nothing revives scheme 1/2 code.

## Review these first (security-sensitive)

- Crypto envelope changes: R6.2 signed mentions on the `v: 2`
  envelope (`313f3fe`, `6dbb27b`) and the forward encoder
  (`ace364e`, `446a06d`, `41cc133`) — both re-verified against
  scheme-3-only `dm-v2-wire.js` after the merge.
- Socket origin gate (`3002d6e`, same-origin allowance `37d801d`).
- Token / logout-all (`8558f30`, `bumpTokenVersion`).
- Link-preview fetch proxy (`569ad79`, trusted-domain allowlist).
- Invite links (`8bec232` … `38d64d7`, per-link policy, server-side
  enforcement).
- Secret Key / scheme code from `main` (`d262da0`, `f871dd3`,
  `d6a4aa8`, `c657aaa`) — the merge's base for all auth code.
- Merge conflict resolutions in `controllers/me.controller.js`,
  `services/user.service.js`, `utils/setupWizard.js` /
  `utils/setupFlow.js` (see `docs/MERGE_NOTES_MAIN_2026-12.md`).

## Product bugs fixed along the way

- Login cooldown (`RESEND_COOLDOWN`) returned HTTP 500; now 429
  (`ea25c72`).
- Group reply quotes could render empty when the pending-send preview
  raced the confirmed row (`7b74859`).
- `dm-unencrypted` step `i.` broke from `content-visibility`
  (`ef849f3`); first row / `.dm-not-encrypted` rows stay painted.

## Test evidence

- Pre-merge closing run: `npm test` 2378 tests, 0 fail; UI suite all
  35 files green; `npm run test:docs` 3/3 (`docs/TEST_FIX_REPORT.md`).
- Post-merge: `npm ci` clean; `npm run test:docs` 3/3; full `npm test`
  **2368 tests, 2353 pass, 0 fail**; all 35 UI files green (two
  load-flakes confirmed green on re-run). The first post-merge run
  showed 45 failures in five clusters, all traced to scheme-2-era
  fixtures/helpers meeting main's scheme-3-only world — see
  `docs/MERGE_NOTES_MAIN_2026-12.md`.
- E2E coverage (automated): DM text (`tests/ui/dm-chat.playwright.mjs`),
  attachment forward (`tests/ui/forward-attachments.playwright.mjs` +
  `tests/forward-attachment.test.mjs`), group mention
  (`tests/ui/group-mentions.playwright.mjs` + `tests/mentions.test.mjs`),
  poll (`tests/ui/polls.playwright.mjs` + `tests/polls.test.mjs`),
  disappearing timer (`tests/ui/disappearing-messages.playwright.mjs`),
  saved message (`tests/ui/saved-messages.playwright.mjs` +
  `tests/saved-messages-server.test.mjs`), Secret Key dark config
  (`tests/secret-key-absence.test.mjs`, `tests/secret-key-e2e.test.mjs`).
- Could not be verified: real devices / Electron (R7.6 — no Electron
  scaffold, no physical phone in this environment), low-end Android
  performance for R7.2 steps 2–3, and CI-only checks (CodeQL,
  dependency review) which run on GitHub, not locally.

## Proposed split into reviewable PRs (propose only)

1. **R3 chat core** (drafts, thread parity, forward text) — depends on
   nothing new; independent of R6/R7.
2. **R6.3 disappearing messages + R6.1 formatting** — server + client.
3. **R6.2 mentions + R6.8 polls + R6.6 previews** — wire-format
   extensions; review together with the crypto section above.
4. **R6.7 saved messages + R6.9 invite links** — server + client pairs.
5. **R7 auth/a11y/nav** (logout-all, socket gate, shortcuts, focus,
   content-visibility) — depends on the scheme-3 base from `main`.
6. **Forward attachments + icon** (`41cc133`, `d0c1be7`) — depends on
   PR 1's forward text work.
7. **Merge of `main`** (this branch) — last, after 1–6 land, so the
   scheme-3 base is already in place.
