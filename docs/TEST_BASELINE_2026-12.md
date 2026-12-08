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

## Step 06(d) — bcrypt → bcryptjs timing

On 2026-12-08, branch `roadmap/06d-bcryptjs`, `utils/password.js` switched
from native `bcrypt@6.0.0` to `bcryptjs@2.4.3` at the same effective cost (12)
and with the same async call sites. A one-off script (outside the repo)
measured five sequential hashes and compares after one warm-up while the native
package was still installed; the event-loop gap was sampled every 5 ms:

| operation | package | total, 5 ops | average | max event-loop gap |
|---|---|---:|---:|---:|
| hash | native `bcrypt` | 996.2 ms | 199.2 ms | 11.7 ms |
| compare | native `bcrypt` | 989.6 ms | 197.9 ms | 5.6 ms |
| hash | `bcryptjs` | 1389.4 ms | 277.9 ms | 101.2 ms |
| compare | `bcryptjs` | 1501.4 ms | 300.3 ms | 101.2 ms |

bcryptjs is about 1.4–1.5× slower per operation, and its async API still runs
the CPU work on the JS thread in chunks (the sampled gap is ~101 ms) instead of
offloading it to libuv's threadpool. Hashing remains async at the call sites, so
other requests run between chunks, but this is not the same isolation the
native package provided. Removing `bcrypt` removes one native dependency;
`better-sqlite3` is still native, so this is not a claim that installs work
offline.
