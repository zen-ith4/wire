# Merge notes — origin/main → apple (uncommitted, in progress)

Merge started: 2026-12-07. HEAD before merge: `bb92b6b` ("Complete UI test
suite; fix DM list a11y and ambient default bugs").
Merged in: `origin/main` = `3af02b7`, 2 commits ahead of the merge base
`998fa50`:

| Commit | Subject |
|---|---|
| `794f10c` | Electron bundled client (opt-in) + review fixes (#2) |
| `3af02b7` | fix(delete-user): never remove an allowed root recursively (#3) |

142 files changed upstream (+19,092 / −649). Nothing committed — the tree is
left in the "all conflicts fixed, still merging" state (`.git/MERGE_HEAD`
present). No rebase, reset, stash or push was used.

## Files changed on BOTH sides (overlap)

Only 4 files overlapped; none of my UI files (chat/dm.js, chat/group.js,
chat/thread.js, chat/dm-layout.js, chat/reactions.js, core/app.js nav,
ui/mobile-shell.js, settings/theme.js, css/features/groups.css,
css/layout/sidebar.css, tests/ui/**) were touched by upstream except
`public/js/core/app.js`.

### 1. `.gitignore` — CONFLICT (both sides appended)
- Mine: `shots/`, `Caddyfile`, `.playwright-mcp/`, `.codegraph/`.
- Upstream: `electron-client/public/`.
- **Resolution:** union — all four entries kept (upstream's line got a comment).

### 2. `public/js/core/app.js` — auto-merged (both sides kept)
- Mine: nav order Files/Messages/Groups/Settings (`primaryItems`), nav-link
  `role="link"`/`tabindex="0"`/Enter-Space keydown.
- Upstream: remote-mode fail-closed bootstrap (`isRemoteServerMode()` guard +
  `showRemoteModeErrorScreen()` before any auth/API/socket code).
- Both intentions preserved; verified with `node --check` and grep (both code
  paths present, no markers).

### 3. `public/sw-manifest.js` — CONFLICT (generated file, both regenerated)
- **Resolution:** took ours as base, then REGENERATED from the merged tree with
  `node scripts/build-sw-manifest.mjs` (the file says "do not edit by hand");
  verified with `--check`. Version `33a81f6baaf3`, 193 files. Contains both
  sides' file/revisions.

### 4. `tests/csp-confirm-enforced-browser.test.mjs` — auto-merged (both sides kept)
- Mine: group-row delete click hovers the row first (action bar is hover-only).
- Upstream: token wait accepts `token` OR origin-scoped `token::<origin>`.
- Both hunks kept, no conflict.

## Adaptations made to MY code/tests (upstream renames/restructures)

Upstream `public/js/core/auth.js` moved the auth token from
`localStorage['token']` to a per-server scoped key
`'token::' + location.origin` (with a one-time migration from the legacy key
in `auth.js` itself; `tests/_acceptance-harness.mjs` `loginUi()` was already
upstream-adapted to accept both keys). My UI tests read the raw key in 10
places, so they were adapted:

- `tests/ui/_helpers.mjs` — `tokenFromPage()` now reads
  `localStorage['token::' + location.origin]` with the legacy `token` as
  fallback (single source of truth for the key).
- `tests/ui/admin.playwright.mjs` — import `tokenFromPage`; `/api/admin/users`
  probe passes the token as an evaluate argument.
- `tests/ui/files-browse.playwright.mjs` — same (the `/api/me` probe).
- `tests/ui/settings-appearance.playwright.mjs` — same (`getMe()`).
- `tests/ui/settings-profile-account.playwright.mjs` — same (privacy-state
  probe, post-password-change `/api/me` probe) + the two sign-out assertions
  now assert the scoped key (with legacy fallback) is cleared instead of the
  legacy key.
- `tests/ui/settings-security.playwright.mjs` — same (2FA cooldown probe,
  `/api/settings/security` probe).
- `tests/ui/auth.playwright.mjs` — local `tokenOf()` helper scoped with legacy
  fallback.

No older (pre-tests/ui) test read the token directly; they all go through
`tests/_acceptance-harness.mjs` (`loginUi`/`sessionFromPage`), which upstream
already adapted (sessionFromPage reads the app's own `getToken()`).

## Other upstream changes that matter for this tree (accepted as-is)

- `middleware/adminOnly.js` deleted; `adminOnly` moved into
  `middleware/authenticate.js` — all route imports already pointed at
  `authenticate.js`, no dangling references (verified by grep).
- `public/js/settings/settings-security.js`: password change now reconnects
  the socket with the new token — interacts with my settings-security UI
  suite only through behaviour (covered by the UI run).
- `utils/envSecrets.js` (new): startup pre-flight requires
  `JWT_SECRET`/`EMAIL_VERIFICATION_SECRET` (≥32 chars, non-placeholder) in
  production; in dev they fall back to random. `.env` (repo, not tracked) has
  `SETUP_COMPLETED=true` + real secrets, and `tests/test.env` now carries
  `JWT_SECRET`, so test runs skip the wizard and cannot rewrite `.env`.
- `tests/test.env`: upstream added `JWT_SECRET=test-secret-key-that-is-at-least-32-chars-long`.
- New `electron-client/` tree + ~25 new test files (all upstream-authored,
  auto-merged, untouched by me).

## Test results (verification run, 2026-12-07)

UI suite (`STRICT=1 tests/ui/run-all.mjs`): **20 files pass, 1 known
finding, 0 regressions** — 200 steps pass, the single failure is the
documented [AUTH-1] (`settings-security.playwright.mjs` →
`login-cooldown-500`, left failing on purpose). All 7 adapted
token-reading test files pass with the scoped-key `tokenFromPage()`.

Older suites (`node --experimental-test-module-mocks --test-concurrency=1
--test`, `CHROMIUM_DIR=$PWD`):

| Stage | Scope | Result |
|---|---|---|
| B1 | `tests/groups/` non-browser (43 files, 290 tests) | 289/290 — 1 pre-existing failure (below) |
| B2 | `tests/groups/` browser (11 files, 32 tests) | 32/32 |
| C | `mobile-groups-tab-browser`, `csp-xss-render`, `csp-confirm-enforced-browser`, `csp-handlers-enforced-browser`, `dm-blob-url-cleanup`, `credentials/f12-browser-login`, `dm-v2-wire-browser-paths`, `dm-key-trust-banner` (59 tests) | 58 pass, 0 fail, 1 author-marked `todo` (passing) |
| D | 24 merge-affected unit tests (secrets-config, dm-v2-*, session-*, identity-service-*, delete-user-*, setup-wizard-secrets, first-run-secrets-startup, socket-*, token-version-socket-disconnect, client-socket-reconnect, …) (113 tests) | 113/113 |

Full `npm test` was skipped: 169 test files with 49 browser-test files
running serially cannot finish inside the ~5-minute budget.

### The one failure — pre-existing, not from the merge

`tests/groups/group-attachment-server.test.mjs` › "3C-2b: exactly MAX
plaintext + the 16-byte GCM tag is accepted; one byte more is rejected"
fails with `400 {"error":"Upload failed"}` instead of 200. **Proven
pre-existing**: the identical test fails identically on a clean
`origin/main` checkout in a throwaway git worktree (`/tmp/main-check`,
removed afterwards). Nothing in the merge touches the group-upload path
(`config/multer.js`, `controllers/groups.controller.js` and the route are
untouched upstream and on my branch; the only `files.controller.js` change
is a Content-Disposition encoding tweak on the preview route). Left failing
as-is; not caused by the merge resolution.

## How to finish / undo

- Finish: `git commit` (message suggestion in the report).
- Undo everything and return to `bb92b6b` with a clean tree: `git merge --abort`.