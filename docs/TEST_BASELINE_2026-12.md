# Test baseline — December 2026 (code at `3af02b7`)

Full-suite baseline for the roadmap branch. It includes every browser file, so
it is the number to compare later work against. This document records the
observed output; it does not change any test or product code.

## Environment

| item | value |
|---|---|
| tree | `roadmap/01-02-baseline-and-doc-checks` at `e73d831`; code identical to `3af02b7` (`git diff --stat 3af02b7..HEAD` touches docs only) |
| machine | Linux, `x86_64` |
| node | `v22.23.4` (`.node-version` pins `22.23.2`) |
| install | `npm ci`; `better-sqlite3` native module is 2,072,760 bytes |
| browser | `@sparticuz/chromium` 158.0.1, `puppeteer-core` 26.0.0, `HeadlessChrome/158.0.8127.0` |
| harness | `CHROMIUM_DIR=/home/arman/.local/share/opencode/browser-check-roadmap` |
| command | `CHROMIUM_DIR=... npm test` |
| log | `/home/arman/.local/share/opencode/roadmap-logs/full-suite-run2.log` |

`npm test` runs `scripts/run-tests.mjs`: 207 `tests/**/*.test.mjs` files,
`--test-concurrency=1`, with no exclusions (`tests/EXCLUDED_NOT_APPLICABLE.json`
is empty).

## Result

| files | tests | pass | fail | skipped | todo | cancelled | wall time |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 207 | 1529 | 1505 | **5** | 4 | 15 | 0 | 1986 s (33 min 6 s) |

Exact TAP summary from the log:

```text
1..1524
# tests 1529
# suites 0
# pass 1505
# fail 5
# cancelled 0
# skipped 4
# todo 15
# duration_ms 1985897.690032
EXIT 1
END 2026-12-08T00:31:39+03:30
WALL_SECONDS 1986
```

`1..1524` is the top-level TAP plan; the `# tests 1529` total includes nested
subtests. The exit code is 1 because of the five failures below.

## Failures

| test | file:line | error | classification |
|---|---|---|---|
| 306 `CSP_ENFORCE=true: settings/admin/dm delegated actions work with real clicks` | `tests/csp-handlers-enforced-browser.test.mjs:843` | `Node is covered by <div#banner-1> at the click point` at `:410` | deterministic test sequencing / layout |
| 307 `CSP_ENFORCE=false (Report-Only): identical behaviour, nothing blocked` | `tests/csp-handlers-enforced-browser.test.mjs:851` | `Node is covered by <div> at the click point` at `:410` | same |
| 454 `audio attachments play in the app across formats...` | `tests/dm-audio-attachment-browser.test.mjs:121` | `NotSupportedError` for `audio/mp4;codecs=mp4a.40.2` | known environment codec gap |
| 455 `every audio attachment and a voice message have a working download...` | `tests/dm-audio-attachment-browser.test.mjs:231` | same `NotSupportedError` | same |
| 517 `K4(ii): a revoked-token 401 logs out without a reload...` | `tests/dm-key-trust-account-switch-browser.test.mjs:171` | `register k4ii-dave: 429 {"error":"Too many registration attempts..."}` at `:209` | deterministic test isolation against a server limit |

**Step 04 full run (2026-12-08, branch `roadmap/04-csp-enforce-and-fonts`).**
`npm test` produced 1535 tests / 1513 pass / 4 fail / 4 skipped / 14 todo.
The four failures were the two audio tests, K4(ii), and `group lifecycle in
real Chromium` (`tests/groups/group-e2e-browser.test.mjs`). The two CSP handler
tests now pass (see below). The group test is **not** a step 04 regression: it
also fails on unmodified `main` (`8d73b24`) when run alone, after ~195 s with
`Runtime.callFunctionOn timed out`. The last operation it starts is
`page.click('#group-input')` in Alice's first tab, right after a message is
sent from her second tab; the browser process is CPU-busy and stops answering
CDP. Record it as an intermittent multi-tab/renderer hang until investigated
separately.

### 306, 307 — CSP delegated-action clicks

Both tests fail inside `scenario()` at `tests/csp-handlers-enforced-browser.test.mjs:410`:

```text
error: 'Node is covered by <div#banner-1> at the click point'
error: 'Node is covered by <div> at the click point'
```

At `:393-399` the scenario opens the profile card and asserts it is active. It
then calls `window.openNewDmPicker()` at `:404` **without closing the card**, and
tries to click the avatar in the picker row at `:410`. The profile card stays
`active`; on Chromium 158 its banner sits over the picker avatar, so Puppeteer
refuses the click.

Rerun of the file alone: **0/2 pass**, the same two errors. This is test
sequencing / layout fragility, not a crypto, AAD or schema defect. The test
calls the picker opener directly; the real UI's modal backdrop blocks the
underlying picker, so a user click cannot reach this state. Whether
`openNewDmPicker()` should also close the profile card is a separate UX question
and was not changed here.

**Fixed in step 04 (`roadmap/04-csp-enforce-and-fonts`).** The scenario now
closes the profile card (`window.closeProfileCard()`) before it calls
`window.openNewDmPicker()`, restoring the state a real user can reach. The
avatar/picker assertions are unchanged, and both tests pass. No product code
changed for this.

### 454, 455 — audio attachments (known environment codec failure)

Both fail constructing `MediaRecorder` in `tests/_dm-ui-helpers.mjs:166`:

```text
NotSupportedError: Failed to construct 'MediaRecorder': Failed to initialize
native MediaRecorder the type provided (audio/mp4;codecs=mp4a.40.2) is not
supported.
```

Rerun of the file alone: **0/2 pass**, same error. This is the known AAC gap in
`@sparticuz/chromium`, already listed as a known environment failure in
`docs/TEST_ENGINE_INVENTORY.md`. Not a product regression.

### 517 — K4(ii) registration rate limit

```text
error: 'register k4ii-dave: 429 {"error":"Too many registration attempts, please try again later"}'
```

`tests/dm-key-trust-account-switch-browser.test.mjs` runs K4(i) and K4(ii)
against one server. K4(i) registers alice, carol and dave; K4(ii) registers
alice, carol and dave again. That is six registrations from one IP in one file,
while `middleware/rateLimiter.js:50-53` allows five per fifteen minutes. The
failure happens at `:209`, **after** K4(ii)'s product assertions have run: the
401 logout, the no-reload marker and the cleared held rows all passed; only the
final "second account on the same page" setup hit the limiter.

Rerun of the file alone: **1/2** — K4(i) passes, K4(ii) fails with the same 429.
This is test isolation against an intentional server limit, not a crypto, AAD or
schema defect.

## Not reproduced in the final run: `l. sealed rows`

An earlier full-suite attempt on the same tree and harness recorded:

```text
not ok 571 - l. sealed rows are unaffected: send, read, reply, edit, list
error: 'Waiting for selector `.nav-link[data-view="messages"]` failed'
  at reloadUser (tests/dm-unencrypted-browser.test.mjs:81)
  via reopenBob (:233)
```

The final full run passed that test, and running the file alone passed **14/14**
(including `l.`). Classification: flaky page reload under a long suite; it did
not reproduce. No crypto, AAD or schema change is involved.

## Run stability

- The first full-suite attempt (log
  `/home/arman/.local/share/opencode/roadmap-logs/full-suite-3af02b7.log`)
  reached 1,375 tests with six failures (the five above plus `l. sealed rows`),
  then produced no output for about 52 minutes after
  `tests/remote-two-origin-legacy-media.test.mjs` and was killed by a harness
  restart.
- The next file, `tests/remote-two-origin-media.test.mjs`, passes **6/6 alone**
  in about 30 seconds.
- The second attempt (`full-suite-run2.log`) completed in 33 minutes with the
  numbers above.

This matches the warning in `docs/ci/RUN_ON_LINUX.md`: a browser file can stall;
re-run it alone rather than lowering concurrency.

## Verified and not verified

Verified by the commands and logs above:

- versions, command, full-suite counts and wall time;
- the five failures and their exact errors;
- standalone reruns: CSP **0/2**, audio **0/2**, K4 **1/2**, sealed rows
  **14/14**, `remote-two-origin-media` **6/6**.

Not verified:

- whether the CSP click failure also occurs on Chromium 153 (the previously
  recorded control); only Chromium 158.0.8127.0 was available here;
- the exact cause of the one `l. sealed rows` failure, which did not reproduce;
- a clean-machine run of the harness beyond this host.

## Update 2026-12-12 — `cleanup/baseline-red-tests` (after PRs #8/#9/#10)

Full run on that branch (same host, Node v22.23.2, harness `CHROMIUM_DIR=/home/arman/.local/share/opencode/browser-check-roadmap`):

```text
# tests 1511
# pass 1491
# fail 2
# cancelled 0
# skipped 4
# todo 14
# duration_ms 1934814.940003   (2026-12-12T03:26:34+03:30 -> 03:58:49+03:30)
EXIT 1
```

The only failures by name are the two audio AAC tests (item 7 below,
unchanged by decision). Everything else passes, including the CSP handler
tests, K4(ii), group lifecycle, and dm-verify-ui-browser in this run.

Failures by name: only the two audio AAC tests remain from the old list.

- **CSP handlers (was failing on main, 0/2 solo): root-caused and fixed.**
  Probe (`elementFromPoint` at the click point + screenshot) showed the
  `profile` settings row button at computed `pointer-events:none`, covered
  by `DIV.settings-row` in the detail pane. Cause: settings list/detail
  panes share one grid cell; opening a category (`.category-open`,
  `settings.css`) makes the list pane `opacity:0; pointer-events:none`. The
  sweep clicked a second row in the hidden list — unreachable for a real
  user, who presses `#settings-category-back` first. Test now goes back
  between categories. Solo after fix: **2/2 pass ×5 runs**. The PR #6
  profile-card fix was real but addressed a different click (earlier in the
  scenario); this sweep click was a second instance of the same class.
- **K4(ii) registration limit: fixed by test isolation.** File made 6
  registrations on one shared server (3 per variant) against
  `registerRateLimiter`'s 5/15 min per IP; `LOADTEST_DISABLE_RATE_LIMITS`
  does not exempt that limiter. Each variant now boots its own server (3
  registrations). Limiter unchanged. Before: 1/2 (`429` at `k4ii-dave`),
  twice solo. After: **2/2 pass ×5 runs**.
- **`group lifecycle in real Chromium`: not reproduced.** 10/10 solo passes
  (15–18 s each) plus 3/3 when run immediately after the CSP file in the
  same invocation. The earlier full-run hang (`Runtime.callFunctionOn
  timed out` on `page.click('#group-input')` in Alice's first tab after a
  send from her second tab) did not occur; no change made (no guess-fix).
  Keep classified intermittent/hang until it reproduces with diagnostics.
- **`dm-verify-ui-browser`: 10/10 solo passes** (2 tests each). Not
  reproduced; no change.
- **New named tests** for two previously test-less claims:
  `tests/constants-production-guards.test.mjs` (production refuses
  `ALLOWED_SUBNET=0.0.0.0/0` and `::/0`, starts on a restricted subnet) and
  `migration leaves token_version unchanged and the pre-migration session
  token still valid` in `tests/credentials/f12-server-legacy.test.mjs`.
  Citations added to `docs/SECURITY_CLAIMS.md`; `test:docs` green.
- **Backup permissions:** `database/backup.js` backups (F12 and
  pre-dm-min-version-drop) are now chmodded `0600` after creation (POSIX,
  best effort), still unencrypted; the pre-drop backup is now taken only
  once per database state instead of on every boot while the drop is
  skipped (column still referenced). Pinned by
  `tests/database/backup-permissions.test.mjs`.
- **Audio AAC (unchanged, report only):** both tests in
  `tests/dm-audio-attachment-browser.test.mjs` still fail at fixture
  creation — `MediaRecorder` with `audio/mp4;codecs=mp4a.40.2` throws
  `NotSupportedError` — so on this host they never reach any product
  playback/download assertion (wav/mp3/webm-opus coverage included).
  Probed 2026-12-12: neither `@sparticuz/chromium` 158.0.1 (harness) nor
  system Google Chrome 158.0.8127.107 at `/opt/google/chrome/chrome` on
  this Linux host supports that MIME type (`isTypeSupported` false in
  shell and new headless; plain `audio/mp4` is true, `webm;opus` true).
  Options recorded in the PR: leave failing; capability-gate (recommended
  form: skip only the m4a fixture when unsupported, print a loud
  `SKIPPED: AAC unsupported` line, keep wav/mp3/webm assertions running,
  record in `docs/TEST_ENGINE_INVENTORY.md`); or run on a platform whose
  Chrome supports AAC MediaRecorder. Owner decision pending.

## Update 2026-12-12 (2) — `cleanup/aac-gate-and-backup-policy`

Full run on that branch (same host and harness):

```text
# tests 1517
# pass 1498
# fail 1
# cancelled 0
# skipped 4
# todo 14
# duration_ms 1956539.755373   (2026-12-12T05:13:10+03:30 -> 05:45:47+03:30)
EXIT 1
```

- **AAC gate (owner decision, PR #11 item 7 option b):** both audio tests
  now pass on hosts without AAC. They probe
  `MediaRecorder.isTypeSupported('audio/mp4;codecs=mp4a.40.2')` once in the
  page; when unsupported they print
  `SKIPPED: AAC unsupported in this Chromium (m4a fixture)` and skip only
  the m4a fixture — wav/mp3/webm assertions run for real (here: 3 formats +
  broken-file path in the playback test, 3 fixtures + voice download in the
  download test). The baseline therefore has **zero deterministic failures
  on hosts without AAC**, and m4a coverage exists only where AAC exists.
  Gate logic is unit-tested with a stubbed probe in
  `tests/aac-gate.test.mjs`.
- **One intermittent failure observed:** `row: the voice blob URL is
  revoked when the player render throws, and the download content is shown`
  (`tests/groups/group-attachment-hostile.test.mjs`) failed once in this
  full run (`created.length` 1 !== 2 at its assertion) and passed 5/5 solo
  reruns immediately after (15/15 each run); it also passed in the three
  preceding full runs. Suspected test-synchronisation race: `settle()`
  polls row state, while the fallback blob mint after the player throw is a
  separate async step — under full-suite load the assertion can run before
  that mint lands. Not reproduced solo; recorded here with counts
  (1 full-run failure, 5/5 solo passes) rather than fixed sight-unseen.
- **Backup policy:** the pre-dm-min-version-drop backup is now taken only
  when the drop will run in that boot (shared scan in
  `database/dmMinVersion.js`); skipped-drop boots create no backup and
  accumulate none; the drop boot creates exactly one fresh backup. Both
  backups' `VACUUM INTO` runs under a temporary `umask(077)` (chmod kept as
  fallback), pinned by `tests/database/backup-permissions.test.mjs`.

## Update 2026-12-12 (3) — `roadmap/13-1-secret-key-primitives` side tasks

- **`group lifecycle in real Chromium` hang — root cause and fix
  (Side Task A).** The timeout was a test-harness interaction, not a product
  bug: after Alice's second tab sent a message, her first tab was hidden, and
  Puppeteer's `page.click('#group-input')` entered
  `ElementHandle.click()` → `scrollIntoViewIfNeeded()` →
  `isIntersectingViewport()`, which awaits an `IntersectionObserver` promise.
  Headless Chromium does not deliver `IntersectionObserver` callbacks in a
  hidden tab, so the CDP `Runtime.callFunctionOn` stayed pending until
  `protocolTimeout` (~180 s). A raw CDP probe showed both tabs were responsive,
  and an `IntersectionObserver` promise on `#group-input` resolved immediately
  in the visible tab but never in the hidden tab. Fix in
  `tests/groups/group-e2e-browser.test.mjs` helper `send`: call
  `await page.bringToFront()` before clicking the composer, matching a real
  user switching tabs. Baseline before the fix was 3/3 timeouts with
  `Runtime.callFunctionOn timed out`; solo verification after the fix was
  **3/3 pass** (19.2 s, 18.1 s, 17.8 s).
- **`xss sink guard` attribution (Side Task B).** The blob-URL `href` sink in
  `public/js/core/auth.js` was attributed to `clearKeyDisplay` by the guard's
  last-named-function heuristic; the sink actually lives in the download
  handler inside `renderRecoveryNewKey`. The guard now honors an explicit
  `// xss-sink-owner: <function>` marker on the line immediately before a
  sink, used for the previously heuristic rows in `public/js/core/auth.js`,
  `public/js/settings/admin.js` and `public/js/settings/settings-security.js`.
  The allowlist and `docs/XSS_SINK_INVENTORY.md` now use the real enclosing
  functions. New test `xss sink guard: a new unlisted href or innerHTML sink
  is rejected (negative control)` injects one unlisted `href` and one
  unlisted `innerHTML` sink into copies of the auth source and asserts the
  existing allowlist rejects both.

Full root suite on this branch (same host/harness, `CHROMIUM_DIR` set to the
project Chromium):

```text
# tests 1811
# pass 1796
# fail 0
# cancelled 0
# skipped 1
# todo 14
# duration_ms 1986194.013809
EXIT 0
```

- `group lifecycle in real Chromium: create, send, receive, reply, delete,
  add/remove member, rotation, two tabs` passed in this full run.

## Update 2026-12-20 — roadmap 14.1 GitHub Actions CI

- **Workflow and gate.** `.github/workflows/ci.yml` runs the suite on
  GitHub-hosted `ubuntu-latest` for pull requests into `main`, pushes to
  `main`, and `workflow_dispatch`. The jobs are `fast`, `server`, four
  deterministic `browser` shards (`1/4` ... `4/4`), and `electron`; the
  aggregate `CI` job has `needs: [fast, server, browser, electron]` and
  `if: always()`, so it fails unless every job above succeeded. No secrets
  are used. Third-party actions are pinned to full commit SHAs:
  `actions/checkout` `3d3c42e5aac5ba805825da76410c181273ba90b1` (v7.0.1),
  `actions/setup-node` `8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce` (v7.2.0),
  `actions/upload-artifact` `cf430e030ddbb5b0abf93d22962f4752f3646cd9`
  (v7.0.2). `actionlint -no-color .github/workflows/ci.yml` exits 0.
- **Runner, as measured by the cloud runs.** `ubuntu-latest` resolved to
  Ubuntu 26.04 image `20261214.36.1`; Node `v22.23.2` from `.node-version`;
  Chromium `158.0.8127.0` from `@sparticuz/chromium@158.0.1` with
  `puppeteer-core@26.0.0` installed outside the repo in `/tmp/browser-check`;
  Electron `45.4.1`; apt packages used by the Electron job included
  `gnome-keyring 50.0-1`, `dbus-x11 1.16.2-2ubuntu4.1` and
  `libsecret-1-0 0.21.7-2build1`.
- **Green run evidence on `a7ad606` (run `50552671557`).** Attempts 1 and 2
  passed every job. Attempt 1 wall was 11m35s: `fast` 29s, `electron` 4m14s,
  `browser (1/4)` 6m34s, `browser (2/4)` 3m32s, `browser (3/4)` 8m34s,
  `browser (4/4)` 6m03s, `server` 10m57s, aggregate `CI` 5s. Attempt 2 wall
  was 12m49s: `fast` 32s, `electron` 4m26s, `browser (1/4)` 7m47s,
  `browser (2/4)` 4m47s, `browser (3/4)` 10m32s, `browser (4/4)` 6m11s,
  `server` 12m36s. Counts in those runs:
  - `fast`: docs tests 3/3; `sw-manifest.js is current (version 7108da58b563,
    191 files)`; four fast guards 16/16; production audit clean; non-blocking
    dev audit 19 findings (11 moderate, 6 high, 2 critical), all accepted
    debt.
  - `server`: non-browser root tests **1597 tests, 1584 pass, 0 fail,
    13 todo**; blackout set **10 tests, 10 pass, 0 fail** across its five
    files.
  - `browser`: 200 tests across the four shards (76 / 33 / 60 / 31), with
    **198 pass, 1 skip, 1 todo, 0 fail** in the green runs. The one skip and
    one todo are the existing environment-dependent browser cases.
  - `electron`: Electron unit tests **191/191**; real-Electron e2e
    **112 passed / 114 total, 0 failed, 2 skipped** (the two environment
    skips are `notification:shown` and `bundled:socketio-origin-header`); SPKI
    pinning **94 passed / 94 total, 0 failed**, with the suite's `pgrep`
    check finding 0 leftover Electron processes.
- **`2308a13`: connect-screen start-up race fixed in the pinning harness.**
  Run `50552671557` attempt 3 failed the `electron` job at the invite
  scenario with `app did not exit for the pin-change restart` after 30s,
  after 77/77 pinning checks had passed. Root cause was a harness race:
  `run-spki-pinning-test.js` could type the invite code and submit the
  connect form before `connect.js` had applied the saved server / client
  mode, so the restart did not happen in time. `initConnectScreen()` now
  sets `document.documentElement.dataset.connectReady = '1'` in a `finally`
  after start-up; the pinning harness waits for `data-connect-ready` before
  submitting (`waitForConnectInit`), and restart-timeout errors include safe
  diagnostics (page URL, sanitized connect state with the address value and
  body text removed, last 20 `[e2e]` lines). Local verification:
  `xvfb-run -a npm test` in `electron-client` **191/191 pass**; pinning with
  `electron-client/public` present **94/94 pass**.
  - **Implicit dependency noted:** the pinning/e2e suites need the generated,
    gitignored `electron-client/public`. In CI the Electron job's unit step
    runs `electron-client/tests/copy-public.test.mjs`, which runs
    `scripts/copy-public.js` and materializes `public` before e2e/pinning. On
    a clean local checkout without `public`, pinning reaches 77/77 assertions
    and then fails the invite scenario with `Not found` because the bundled
    app has no shell; run `npm run build:public` (or `npm test` first) before
    pinning. This is documented in `electron-client/README.md`; it is not a
    regression from `2308a13`.
- **`50557939194` on `2308a13`: browser shard 1 reload flake, not a
  regression.** Attempt 1 failed only `browser (1/4)` (75 pass / 1 fail of
  76); all other jobs passed, including `electron` with the connect-ready
  fix. The single failure was test
  `l. sealed rows are unaffected: send, read, reply, edit, list`
  (`tests/dm-unencrypted-browser.test.mjs`), duration **81129 ms**, error
  ``Waiting for selector `.nav-link[data-view="messages"]` failed`` from
  `reloadUser` (the 20s `#unlock-password` wait plus the 60s nav wait).
  Re-running the failed job (attempt 2) passed shard 1 **76/76** in 6m16s;
  the overall run is green. This is the same intermittent reload failure
  already recorded above under "Not reproduced in the final run: `l. sealed
  rows`": it is a page-reload/app-startup timing flake under cloud-run
  timing, not a crypto, AAD or schema failure. The observed 81s (unlock wait
  + nav wait) and the null current user after the failed reload are
  consistent with an app start-up error falling back to the login screen;
  the exact trigger is not proven. It does not reproduce solo:
  `tests/dm-unencrypted-browser.test.mjs` passed 14/14 independently (57.6s),
  and a diagnostic copy pinned to two CPUs with a CPU hog also passed 14/14.
  Run
  `50552671557` attempt 3 had failed test `i.` in the same file at 82.9s
  (and then `j`, `k`, `k2`, `l` failed on the unset user after the failed
  reload: 76 tests, 71 pass, 5 fail); all other shards and both earlier run-3
  attempts passed it. No product code was changed and no test retry or
  allowlist was added; the human rerun evidence is the classification.
  Failure evidence is in
  `/home/arman/kossher/ci-evidence/finalA1-full.log`,
  `finalA1-artifact-b1/browser-1.log`, `finalA2-browser1.log` and
  `final3-browser-1.log`.
- **Three-run confirmation.** The final docs head is confirmed with three
  consecutive green full-workflow runs after these fixes; the run IDs and
  timings are recorded in PR #41. Manual GitHub settings that are not changed
  by the workflow (branch protection requiring the `CI` check, Actions
  permissions, no secrets) are listed in `docs/CI.md`.

## Roadmap 14.2 security tooling cloud run (2026-12-20)

This section appends the first cloud run of PR #42
(`roadmap/14-2-security-tooling`, head
`cab15ccd72a50f5d8391e9631f6fa8c2440a8910`, base
`292cafea6cf1f14f4b0596e91f44879fa07b47fa`, merge commit
`aec9859be6943644d26afee438596321b7decd6e`). It does not replace the 14.1
measurements above. Raw evidence is in
`/home/arman/kossher/ci-evidence/pr42-cloud-evidence-2026-12-20.txt` and the
`pr42-*-job.log` files.

- **CI run `50573937562` (attempt 1, `03:08:00Z`–`03:19:22Z`) failed only
  `electron`; attempt 2 (`03:19:46Z`–`03:24:58Z`, one human failed-job rerun)
  was green.** At `03:19:22Z` the aggregate `CI` job correctly failed because
  `electron` failed. `gh run rerun 50573937562 --failed` reran `electron` and
  the aggregate `CI` job; `electron` passed and `CI` passed in 5s. Final
  `gh pr checks 42`: `CI`, `CodeQL`, `CodeQL (javascript-typescript)`,
  `fast`, `server`, all four `browser` shards and `electron` pass;
  `Dependency Review` is red for the separate dependency-graph setting
  blocker recorded in `docs/SECURITY_TOOLING.md` (outside the `CI` gate).
- **Per-job measurements (attempt 1 unless noted; same harness and runner as
  14.1):**

  | job | checks/tests | wall time |
  |---|---|---|
  | `fast` | docs 3/3; `sw-manifest.js is current (version 7108da58b563, 191 files)`; five fast guards 18/18 (new guard file 2/2); production audit high gate passed with 1 moderate `semver` advisory shown below the high threshold; non-blocking dev audit 19 visible findings (11 moderate, 6 high, 2 critical) | 34s |
  | `server` | 1599 non-browser tests: 1586 pass, 0 fail, 13 todo (up 2 tests/pass from the new guard file); blackout 10/10 | 10m56s |
  | `browser (1/4)` | 76/76 pass | 8m0s |
  | `browser (2/4)` | 31 pass, 1 skip, 1 todo of 33 | 3m47s |
  | `browser (3/4)` | 60/60 pass | 8m3s |
  | `browser (4/4)` | 31/31 pass | 6m28s |
  | `electron` attempt 1 | unit 191/191; e2e 112 passed / 114 total, 2 skipped; SPKI pinning **91 passed / 92 total, 1 failed** | 4m27s (failed) |
  | `electron` attempt 2 | unit 191/191; e2e 112 passed / 114 total, 2 skipped; SPKI pinning **94/94**; 0 leftover Electron pids in both process checks | 4m34s (passed) |
  | `CI` aggregate | attempt 1 failed in 3s because `electron` failed; attempt 2 passed in 5s | 3s / 5s |

  The wall span from run creation (`03:08:00Z`) to the green attempt-2 finish
  (`03:24:58Z`) was 16m58s including the failed-job rerun; the first attempt's
  jobs finished by `03:19:22Z`. As in 14.1, the `server` job dominates the
  critical path. The production audit difference from the 14.1 baseline
  ("production audit clean") is a single moderate `semver` advisory
  (GHSA-rfgr-cjwv-66j6) under the blocking `--audit-level=high` threshold;
  this PR changes no dependency manifest or lockfile. The dev-only 19
  findings are unchanged accepted debt and are kept visible.
- **CodeQL:** run `50573937614` passed in 1m26s; analysis `2445344376`,
  `results_count: 0`, `rules_count: 103`, CodeQL 2.27.7, ref
  `refs/pull/42/merge`; alerts API returned `[]`; `CodeQL` check passed.
  Details and the first-run triage table are in
  `docs/CODEQL_TRIAGE_2026-12.md`.
- **Dependency Review:** run `50573937639` failed in 7s with
  `Forbidden - .../dependency-review#get-a-diff-of-the-dependencies-between-commits`;
  read-only probes show the repository dependency graph is disabled
  (`dependency-graph/sbom` 404, compare 403, GraphQL manifests 0). This is a
  classified infrastructure block, not a dependency/license finding; control
  PR #44 failed the same way. It is not in the `CI` aggregate gate. Enable the
  dependency graph and rerun as documented in `docs/SECURITY_TOOLING.md`.
- **Control PRs (all closed unmerged, branches left in place):**
  PR #43 (`roadmap/14-2-control-1`) produced 5 CodeQL alerts on the throwaway
  sink file and a red `CodeQL` check; PR #44
  (`roadmap/14-2-control-2`, `lodash@4.17.20`) hit the same Dependency
  Review 403 without reaching the diff; PR #45
  (`roadmap/14-2-control-3`, unpinned `pull_request_target` workflow) failed
  the `fast` guard with 4 findings (guards 17/18) and cancelled CI. Full
  details are in `docs/SECURITY_TOOLING.md`.
- **Electron attempt-1 failure classification (fail-closed transient).**
  Attempt 1's SPKI-pinning step failed one assertion:
  `bundled valid cert: pinned key accepted` returned the CA-trusted refusal
  (`PIN_NOT_NEEDED` / "This server's certificate is already trusted by a
  public CA, so a fingerprint is not needed..."), while all other pinning
  cases passed. The security-relevant assertion failed on a refusal of the
  supplied pin, not on a pin being accepted; the later CA-trusted
  `pin not needed` cases (including `pin not needed: no pin stored`) passed in
  the same run, but the failed case's post-refusal assertions were not
  reached. PR #42 touches no Electron product code, harness or existing test
  (its files are the security workflows, docs and the new
  `tests/ci-workflow-guard.test.mjs`). The failure did not reproduce:
  after `gh run rerun 50573937562 --failed`, the `electron` job passed in 4m34s
  with pinning 94/94 and both process checks at 0, as recorded above. No test
  was edited, skipped, or automatically retried; there is no retry or
  allowlist. The original failure stays in run `50573937562` history and its
  logs are saved at `/home/arman/kossher/ci-evidence/pr42-electron-job.log`,
  `pr42-electron-job-summary.json` and
  `/home/arman/kossher/ci-evidence/pr42-electron-artifact/`
  (`electron-pinning.log`, `electron-e2e.log`, `electron-unit.log`). If it
  recurs, capture the full pinning/e2e logs and page/console diagnostics;
  do not change tests or product code to hide it. No security finding is
  associated with it.

## Update 2026-12-30 — roadmap 14.5: buffered shell cache-hit workaround (Chromium 587018903)

- **Scope:** product workaround for Chromium bug **587018903** in `public/sw.js`
  `fromShell()`. A shell cache hit is now read with `await cached.arrayBuffer()`
  and returned as a new `Response` with the cached `status`, `statusText` and
  all `headers`, instead of returning the cached `Response` object. Cache
  misses (`fetch(request)`) and every other route are unchanged, and the
  change is limited to that cache-hit branch. New regression test file
  `tests/sw-buffered-shell.test.mjs`; existing service-worker tests were not
  edited. `docs/KNOWN_ISSUES.md` carries the symptom, affected path and removal
  condition. No test Chromium or harness change; no retry, skip or flaky
  allowlist; `tests/dm-unencrypted-browser.test.mjs` is unchanged in the
  committed diff.
- **Root cause and affected path:** upstream Chromium bug **587018903**.
  `ServiceWorkerSubresourceLoader` can see body completion for a streamed
  service-worker response before the cached metadata/side-data read finishes;
  a major GC on the service-worker thread can then collect `FetchLoaderClient`
  and abort the stream. Upstream fix: commit
  `bba627ef8072e7a1ab29a448e147c8f38df4e650` ("[ServiceWorker] Reset
  StreamWaiter before waiting on cached metadata", Chromium review
  https://chromium-review.googlesource.com/c/chromium/src/+/8910645). The
  pinned test browser (`@sparticuz/chromium` 158.0.1,
  `HeadlessChrome/158.0.8127.0`) predates the fix. The affected Wire path is
  `public/sw.js` `fromShell()` on a shell cache hit: returning the cached
  `Response` hands Chromium a streamed body, and the observed failures are
  cached shell `/js/...` module requests ending as `net::ERR_ABORTED` during a
  reload in `tests/dm-unencrypted-browser.test.mjs` (`reloadUser`). The
  workaround hypothesis is that serving a fully buffered new `Response` avoids
  that streaming path; the acceptance evidence below is that the failure
  disappears with the workaround and reproduces on the unbuffered code.
- **Environment:** fresh `github/main` at `e2ffb14` (PR #68 merge), branch
  `roadmap/14-5-sw-buffered-shell`; Node v22.23.2; pinned test browser
  `@sparticuz/chromium` 158.0.1 (`HeadlessChrome/158.0.8127.0`) with
  `puppeteer-core` 26.0.0 and `CHROMIUM_DIR=/home/arman/browser-check-158`;
  same host and command for before/after; browser runs serial
  (`--test-concurrency=1`) with no other Chromium tests running.
- **Deterministic forced service-worker GC reproduction:**
  - A diagnostic-only patch (kept local, reverted before commit) wraps
    `reloadUser` in `tests/dm-unencrypted-browser.test.mjs`: it finds the
    browser's `service_worker` target, attaches CDP, and runs a continuous
    `HeapProfiler.collectGarbage` loop while the reload runs, capped at
    2,000 ms so it cannot starve the rest of the test. That places a
    service-worker major GC inside the cached shell response window.
  - Command (before: `public/sw.js` from `github/main`; after: workaround):

    ```sh
    PATH=/home/arman/.local/share/fnm/node-versions/v22.23.2/installation/bin:$PATH \
      CHROMIUM_DIR=/home/arman/browser-check-158 \
      node --experimental-test-module-mocks --env-file=tests/test.env \
      --test --test-concurrency=1 tests/dm-unencrypted-browser.test.mjs
    ```

  - Results:

    | run | `public/sw.js` | result | first failed reload | aborted cached shell requests | wall |
    |---|---|---|---|---|---|
    | `gc-02` | main | 0/14, exit 1 | third `reloadUser`; `reloadMs` 82, stage `.nav-link[data-view="messages"]` | 19 (`net::ERR_ABORTED`) | 86.40s |
    | `gc-before-03` | main | 0/14, exit 1 | third `reloadUser`; `reloadMs` 94 | 18 | 86.45s |
    | `gc-before-04` | main | 0/14, exit 1 | third `reloadUser`; `reloadMs` 131 | 6 | 86.43s |
    | `gc-after-01` | workaround | 14/14, exit 0 | none | 0 | 60.20s |
    | `gc-after-02` | workaround | 14/14, exit 0 | none | 0 | 60.75s |
    | `gc-after-03` | workaround | 14/14, exit 0 | none | 0 | 60.94s |

    On the three before runs the first aborted requests arrived 87, 98 and
    137 ms after reload start; `unlockWaitMs` was 20,097–20,146 ms and the
    failing wait ended at 80,147–80,188 ms. All 19, 18 and 6 aborts were
    `net::ERR_ABORTED` on cached shell `/js/...` modules (for example
    `/js/crypto/keys/unlock-key-store.js` and `/js/notifications/message-sounds.js`
    in `gc-02`); console/page errors were empty, matching the reload
    diagnostics from PR #68. All 14 tests failed as cascades after the first
    failed reload. On the three after runs there were 42 reloads per run (126
    total) and 19,996 `HeapProfiler.collectGarbage` operations (104–206 per
    reload), with zero failed requests. Raw logs are in
    `/home/arman/kossher/sw-repro/logs/`.
  - Baseline without forced GC: `baseline-01.log` passed 14/14 in 60.25s on
    main. That is the expected result for a low-frequency race, so this change
    uses the deterministic forced-GC reproduction rather than a separate
    N>=40 series. An earlier exploratory run with an uncapped GC loop also
    failed on its first reload (`/js/notifications/message-sounds.js`,
    `net::ERR_ABORTED`), but the loop continued through the 80s wait and
    starved later tests, so it is excluded from the table.
  - Clean post-workaround run without the diagnostic patch
    (`clean-after-01.log`) passed 14/14 in 58.09s.
- **New regression test:** `tests/sw-buffered-shell.test.mjs` runs the real
  `public/sw.js` fetch handler in `node:vm` with cache, fetch and event stubs
  and checks navigation and manifest-file cache hits. Against the unmodified
  `public/sw.js` from `github/main`, `SW-B1: cached shell navigation and
  shell-file responses keep body bytes, status and headers` and `SW-B2:
  buffered shell responses preserve non-UTF-8 body bytes` fail, while `SW-B3:
  cache misses, query-string URLs and non-shell URLs keep their existing
  behaviour` passes; with the workaround all 3 pass. SW-B1/SW-B2 check exact
  bytes (including non-UTF-8), status/statusText, all headers (including CSP
  and Content-Type), that the matched cached Response is consumed, and that a
  different Response object is returned.
- **Removal condition:** as recorded in `docs/KNOWN_ISSUES.md`, remove the
  buffering only once the pinned test browser and the minimum supported
  Electron/Chrome Chromium builds include upstream fix
  `bba627ef8072e7a1ab29a448e147c8f38df4e650`. Re-run the forced-GC
  reproduction against unbuffered `fromShell()` and confirm it no longer
  fails, then run the full `dm-unencrypted-browser` suite and update or remove
  SW-B1/SW-B2 (which deliberately assert the buffered copy). A flake-free
  normal CI run is not enough to remove it because the natural failure is
  low-frequency.
- **Local checks on the final branch:** `tests/sw-buffered-shell.test.mjs`
  3/3 pass; existing `tests/sw-manifest.test.mjs` plus
  `tests/sw-flag-guard.test.mjs` 12/12 pass (15/15 together with the new
  file); existing `tests/remote-two-origin-transport-sw.test.mjs` 5/5 pass;
  `node scripts/build-sw-manifest.mjs --check` reports
  `sw-manifest.js is current (version b6eb0c719b37, 192 files)`;
  `npm run test:docs` 3/3 pass; the five fast guards (18 tests) pass.
