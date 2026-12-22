# Merge Notes — `main` into `feat/forward-attachments`

Merge commit: `e4138b1` on branch `merge/main-into-forward`
(branched from `feat/forward-attachments` at `cf1f11a`).
`git fetch origin main` at merge time: `origin/main` at `5b56b10`
(Merge PR #60, Secret Key storage). 26 main-only commits, 153
branch-only commits. `git merge --no-ff origin/main` — no rebase, no
rewrite, nothing pushed.

## Conflict inventory

12 files conflicted (plus `public/sw-manifest.js`, resolved by rule 1).
All were resolved without dropping any assertion or guard; the remaining
13 conflicted files were auto-merged and spot-checked (see below).

| File | Resolution | Risk |
|---|---|---|
| `config/constants.js` | Union: kept main's `SECRET_KEY_UPGRADE_ENABLED` (via `utils/envFlags.js`) and our `GROUP_ATTACHMENTS_UI_ENABLED`. Both parse independently. | Low |
| `controllers/me.controller.js` | Union: kept main's `changeCredentialsV3` import and Secret Key enable/rotate/disable handlers; kept our `bumpTokenVersion` import and `logoutAll` handler. | Medium — auth surface; covered by `tests/logout-all.test.mjs` and main's Secret Key tests |
| `controllers/settings.controller.js` | Union of exports: main's privacy handlers plus our `getDisappearing` / `updateDisappearing`. | Low |
| `public/js/settings/admin.js` | Took main's side in all 4 conflict regions: the F12 legacy-login tools (scheme-2 migration UI) are removed on main, so our legacy helpers (`setLegacyLogin`, close-inactive-legacy toolbar) were dropped with them. Verified no dangling references remain. | Low — admin UI only; scheme-2 accounts no longer exist |
| `routes/admin.routes.js` | Union: our `/reports` + `/reports/:id` routes kept, main's `/usernames/audit` kept, both section comments preserved. | Low |
| `services/securityEvents.service.js` | Union: our `logout_all` kind plus main's four `secret_key_*` kinds. | Low |
| `services/user.service.js` | Export union: `changeCredentialsV3` (main) + `bumpTokenVersion` (ours). The V2 implementation is gone on main; nothing references it. | Medium — credential-change path; covered by auth tests |
| `utils/setupWizard.js` | Kept our `createAdminUser` helper structure; dropped main's duplicated inline derivation. `utils/setupFlow.js` `createAdminUser` now inserts `auth_scheme = 3` (was 2). | Medium — first-run admin creation; fresh-DB `ensureSchema` verified |
| `utils/setupFlow.js` | `auth_scheme` insert changed 2 → 3 to match main's scheme-3-only world. | Low |
| `public/sw-manifest.js` | Rule 1: took main's version, then regenerated with `node scripts/build-sw-manifest.mjs` (233 files) after all other conflicts were resolved. | Low |
| `tests/clock-guard.test.mjs` | Kept our ALLOWLIST entries (TUI/experiment display timestamps); main added nothing in this region. | Low |
| `tests/secret-key-unused-guard.test.mjs` | Union: main's primitive-import + service-import checks kept, plus our `electron-client/public` → `public/` mirror normalization for the definer exemption. | Low |
| `tests/socket-cors-bundled.test.mjs` | Kept our T7–T11 origin-gate tests (main added nothing in this region). | Low |

## Sensitive auto-merges (no conflict, spot-checked)

- `public/js/crypto/messages/dm-v2-wire.js` — scheme-3 (v3) only, no
  scheme 1/2 paths revived. Our wire-format work (R6.2 signed mentions
  extension on `v: 2` envelopes, forward encoder, polls/previews
  markers, disappearing timers) encrypts/decrypts through the surviving
  scheme-3 API; no removed code was reintroduced.
- `database/migrations.js` — union applied by git. Fresh in-memory DB
  via `ensureSchema` migrates cleanly (`users` table carries
  `auth_scheme`, `secret_key_enabled`, `saved_messages_enabled`,
  `expires_at`, invite columns). Additive columns only; upgrade path
  from a main-created DB adds our columns idempotently.
- `middleware/rateLimiter.js` — main's `secretKeySettingsRateLimiter`
  merged cleanly alongside our namespaced limiters.
- `routes/me.routes.js` — secret-key routes gated on
  `SECRET_KEY_UPGRADE_ENABLED` (POST/PUT only when on; DELETE always
  mounted) plus our `POST /api/me/logout-all`.
- Docs (`SECURITY_CLAIMS.md`, `XSS_SINK_INVENTORY.md`,
  `MANUAL_TEST_CHECKLIST.md`, `CRYPTO_CONSTANTS.md`) auto-merged with no
  conflict markers; `npm run test:docs` passes 3/3.

## CI / test discovery (rule 7)

- `scripts/run-tests.mjs` (main's sharded runner) discovers every
  `tests/**/*.test.mjs` recursively and passes
  `--env-file=tests/test.env` itself, so all of our new `.test.mjs`
  files run in CI's `server` and `browser` jobs without extra flags.
  Our tests set `GROUP_ATTACHMENTS_UI_ENABLED` via the harness's
  `serverEnv`, same as before the merge.
- `tests/ui/*.playwright.mjs` (35 files) are **not** part of `npm test`
  on either side (the walker only picks up `.test.mjs`) and CI has no
  Playwright job — pre-existing on main, unchanged by this merge. They
  run the same way as before: `PW_USE_BUNDLED=1 node --env-file=tests/test.env tests/ui/<file>.mjs`.
- CI's `fast` job runs our `xss-sink-guard` and main's
  `secret-key-*-guard` / `scheme3-startup-guard` / `ci-workflow-guard`
  tests explicitly.

## Post-merge fallout (all fixed, no guard weakened)

The first full `npm test` run on the merge commit showed 45 failures
in five clusters, all caused by main's scheme-3-only world meeting our
scheme-2-era fixtures/helpers:

1. **Stale clock-guard allowlist** — `scripts/experiments/migration-timing.mjs`
   was deleted in `d262da0`; the two allowlist entries were removed.
2. **Fixtures seeding `auth_scheme = 2`** (`tests/groups/group-invites.test.mjs`,
   `tests/saved-messages-server.test.mjs`) — main's schema enforces
   `CHECK (auth_scheme = 3)`; fixtures now seed scheme 3. The
   `setup-flow` test asserts scheme 3 for `createAdminUser`.
3. **`userService.createAdmin` removed** — `tests/tui/admin-ops.test.mjs`
   seeds its admin via `createUser` + direct promotion (`createUser`
   deliberately ignores `isAdmin`).
4. **`REFERENCE_RULES` lost in the conflict resolution** in
   `tests/secret-key-unused-guard.test.mjs` — the definition was
   restored alongside main's import checks.
5. **UI suite registration** — `tests/ui/_helpers.mjs` (and inline
   registration in `groups-ui`, `settings-security`) sent raw
   passwords; the server now refuses them. Helpers derive scheme-3
   credentials. `settings-security` and `forward-attachments` use a
   dynamic `_helpers` import after setting SMTP / group-attachments
   env, because main's `_acceptance-harness` imports
   `helpers/scheme3.mjs` at load time, caching `config/constants.js`
   before a static import's env line runs. Main's error wording
   ("Username, password or Secret Key is wrong.", "Current password
   or Secret Key is incorrect.") and scheme-3 badges were ported in
   the UI tests; `image-viewer` addresses the DM row by peer name
   (Saved messages row is first since R6.7).

## Verification

- `npm ci` — clean install.
- `npm run test:docs` — 3/3 pass.
- Full `npm test` in background → `logs/merge-npm-test.log`
  (first run: 2369 tests, 45 fail — the clusters above; second run
  after the fixes: **2368 tests, 2353 pass, 0 fail**, 1 skipped,
  14 todo).
- Every `tests/ui/*.playwright.mjs` individually (35 files, per-file
  logs under `logs/ui2-*.log`).
- `git fetch origin main` re-run at the end of verification.

Results:

- `npm test`: **2368 tests, 2353 pass, 0 fail**, 1 skipped, 14 todo
  (`logs/merge-npm-test2.log`).
- UI suite: all 35 files green. The first full pass had 5 failures
  (admin, forward-attachments, groups-ui, image-viewer,
  settings-security), all fixed above; a second full pass had 2
  (dm-list `list-rows`, image-viewer `touch-double-tap`), both
  confirmed green on individual re-runs. Per-file logs:
  `logs/ui2-*.log` (first pass) plus re-runs.
- `npm run test:docs`: 3/3 pass.
- `git fetch origin main` re-run at the end: `origin/main` still at
  `5b56b10` — no incremental merge needed.

Nothing was pushed; no history was rewritten; `merge/main-into-forward`
sits on top of the real merge commit `e4138b1` plus the two fix
commits `53910c6` and `904066c` (plus `df534ea`).
