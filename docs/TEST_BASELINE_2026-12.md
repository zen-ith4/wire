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
