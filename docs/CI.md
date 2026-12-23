# Continuous integration (GitHub Actions)

`.github/workflows/ci.yml` is the live CI workflow for this repository. It runs
the whole test suite on GitHub-hosted `ubuntu-latest` for every pull request
into `main`, every push to `main`, and manual `workflow_dispatch` runs. It
replaces the never-executed draft in `docs/ci/linux-tests.yml`; that file is
kept only as history and marked superseded.

**Scope:** `.github/workflows/ci.yml` remains the full-suite CI gate; deployment
and release jobs are deliberately not part of it. Roadmap 14.2 adds **separate**
CodeQL, Dependency Review and Dependabot configuration. Roadmap 14.3 adds a
separate AppImage build/test/artifact workflow; it does not deploy or release the
binary and is not part of the `CI` aggregate gate. These capabilities are
documented in `docs/SECURITY_TOOLING.md`. No repository secrets are referenced
by the CI or AppImage workflows.

## Required check and job names

The stable job names are the contract with branch protection:

| job id | display name | what it proves |
|---|---|---|
| `fast` | `fast` | docs tests, service-worker manifest, five fast security guards (including the Actions workflow guard), AppImage content-policy unit tests, production audit, absence of generated `electron-client/public` |
| `server` | `server` | all non-browser root tests serially, then the blackout set |
| `browser` | `browser (1/4)` ... `browser (4/4)` | the browser root tests, split into four deterministic shards |
| `electron` | `electron` | Electron unit tests, real-Electron e2e, and the SPKI-pinning e2e |
| `ci` | **`CI`** | aggregate gate: fails unless every job above succeeded |

`CI` is the single required status check to configure in branch protection. It
has `needs: [fast, server, browser, electron]` and `if: always()`, so a failed or
cancelled dependency makes `CI` fail even though the gate job itself runs. A
new required job must be added to that `needs` list as well as to the workflow.
The AppImage workflow is intentionally **not** a required check; it does not
change this aggregate or its `needs` list.

## Triggers, permissions, and concurrency

- `pull_request` with `branches: [main]` (never `pull_request_target`).
- `push` with `branches: [main]`.
- `workflow_dispatch`.
- Top-level `permissions: contents: read`; no job adds permissions.
- Every job has `timeout-minutes`; the aggregate gate has its own short timeout.
- Concurrency groups PR runs by PR number and cancels superseded PR runs
  (`cancel-in-progress: ${{ github.event_name == 'pull_request' }}`). Runs on
  `main` are grouped by ref and are not cancelled; a newer main run waits.
- `actions/checkout` uses `persist-credentials: false`.
- No `${{ github.* }}` value is interpolated into a `run:` script; values reach
  scripts through `env:` or shell variables. The matrix shard number reaches the
  runner through `env: SHARD`.
- No secrets are referenced. The workflow uses the default `GITHUB_TOKEN` only
  for checkout and artifact upload.

## Pinned actions

Every third-party `uses:` in `ci.yml` and `appimage.yml` is pinned to a full
40-character commit SHA with the release version in a trailing comment. Both
workflows pin `actions/checkout`, `actions/setup-node`, and
`actions/upload-artifact`; the AppImage workflow additionally pins
`actions/download-artifact` v8.0.2
(`9000827ccba6bdab643e8b6fd33ac0654aef8333`). To update one, resolve the tag
through the GitHub API (`repos/<owner>/<repo>/git/ref/tags/<tag>`, dereferencing
annotated tags), replace the SHA, update the comment, and run the workflow again.
Do not use floating major tags.

## What each job runs

### `fast`

1. Installs Node from `.node-version` and `npm ci`.
2. Rebuilds `better-sqlite3` if its native module is 0 bytes and requires it to
   load; the scheme-3 startup guard runs the real server against it.
3. Fails if `electron-client/public` exists or is tracked: the root suite must
   never run with that generated directory present (the XSS sink guard scans
   it and the suite's own rule forbids it).
4. `npm run test:docs`.
5. `node scripts/build-sw-manifest.mjs --check`.
6. The five fast guards: `tests/xss-sink-guard.test.mjs`,
   `tests/secret-key-unused-guard.test.mjs`,
   `tests/secret-key-writer-guard.test.mjs`,
   `tests/database/scheme3-startup-guard.test.mjs`, and
   `tests/ci-workflow-guard.test.mjs`. The last one scans every file under
   `.github/workflows` for unpinned actions, `pull_request_target`, excess
   permissions, secrets references, untrusted `run:` expressions, missing
   checkout `persist-credentials: false`, and missing job timeouts; its two
   tests are `Actions hardening guard: every workflow under .github/workflows
   passes` and `Actions hardening guard: positive controls detect each
   violation in a temp copy`. The same non-browser file also runs in `server`
   with the rest of the root suite; it is listed explicitly here so `fast`
   alone gates it.
 7. The separate AppImage content-policy unit-test step runs
    `tests/appimage-content-policy.test.mjs` against synthetic listings. The
    same non-browser test also runs in `server` with the root suite.
 8. Blocking `npm audit --omit=dev --audit-level=high`. A finding at high or
    critical fails the job. The production dependency tree currently reports
    only moderate `semver`; that is below this gate and is not ignored in the
    log.
 9. A separate **non-blocking** `npm audit --audit-level=high` step prints the
   full audit. The known dev-only findings (19 on 2026-12-20: 11 moderate,
   6 high, 2 critical) are accepted debt; the step keeps them visible and never
   hides them, but does not fail CI. The blocking production audit above is the
   gate.

### `server`

Installs root dependencies and the Chromium harness, then runs:

1. `node scripts/run-tests.mjs --no-browser` — every non-browser root test,
   serially (`--test-concurrency=1` inside the runner for the shared browser
   binary/load reason).
2. `npm run test:blackout` — the blackout set from `tests/BLACKOUT_SET.json`
   with `BLACKOUT=1`. These are browser tests too, so this job installs
   Chromium and its runtime libraries even though it is the "server" job.

### `browser`

A four-shard matrix (`1/4` ... `4/4`, `fail-fast: false`) runs
`node scripts/run-tests.mjs --browser --shard "<shard>/4"`. Each shard runs its
files serially, one file at a time, because all browser files share one
`@sparticuz/chromium` binary and heavy full-page load.

`--browser` is **name-based** (`tests/**/*-browser.test.mjs`) plus the explicit
`BROWSER_EXTRA_TESTS` list in `scripts/run-tests.mjs` for files that launch the
browser harness without that suffix. The extras are the six
`tests/remote-two-origin-*.test.mjs` files, `tests/remote-mode-exit.test.mjs`,
`tests/acceptance-no-plaintext.test.mjs`,
`tests/dm-v2-wire-browser-paths.test.mjs`,
`tests/dm-v2-vanishing-row.test.mjs`, and `tests/dm-v3-sender-live.test.mjs`.
`tests/browser-launcher.test.mjs` is intentionally not on the list: it exercises
launcher fallback decisions without launching Chromium.

`--shard i/n` splits the sorted, filtered file list with
`index % n === i - 1`. The union of all shards is the full `--browser` list,
shards never overlap, and `--browser` plus `--no-browser` partitions all test
files. `tests/run-tests-sharding.test.mjs` asserts this for several shard
counts. `npm test` with no flags behaves exactly as before (`--test-concurrency=1`,
all non-excluded files).

### `electron`

Runs in a separate fresh checkout with no root test run:

1. Root `npm ci` (the e2e scripts start the real root server and require
   `better-sqlite3`, `socket.io`, `selfsigned`, etc.) and
   `cd electron-client && npm ci`.
2. `xvfb-run -a npm test` (unit tests).
3. `bash e2e/run-with-keyring.sh 1` — the real-Electron e2e suite under a
   throwaway `gnome-keyring`. Do not run raw `npm run test:e2e` without a
   keyring: the identity/keyring sessions fail by design
   (`electron-client/README.md` "Testing").
4. `env -u APPIMAGE npm run test:e2e:pinning` (the suite re-executes itself
   under one throwaway `xvfb-run -a`; the npm script loads
   `../tests/test.env` for the real root server the invite scenario starts).

The unit step also materializes the generated, gitignored
`electron-client/public` through `electron-client/tests/copy-public.test.mjs`
(`scripts/copy-public.js`). The e2e and pinning suites launch the bundled app
and need that directory: on a clean local checkout run `npm run build:public`
or `npm test` in `electron-client` before e2e/pinning. The pinning harness
waits for `data-connect-ready` (set by `initConnectScreen()` in
`electron-client/renderer/connect.js`) before submitting the connect screen;
this removed the start-up race that timed out the pin-change restart in run
`50552671557` attempt 3.

The e2e harness's no-keyring session D likewise waits for
`document.readyState === 'complete'` and for `window.electronAPI`
(`waitForPageReady`, `waitForBridge` in `electron-client/e2e/run-e2e-test.js`)
before evaluating its in-page checks. When any check fails, the harness prints
the last 80 lines of the app's stdout/stderr, the last 80 main-process `[e2e]`
log lines, and the throwaway keyring daemon state from
`electron-client/e2e/run-with-keyring.sh` (daemon PID/comm/state and
keyring-file metadata only; no keyring contents or password).

The identity unlock-key handlers also emit a gated `[e2e] identity-unlock-key-null reason=<token>` line (with `available=false ms_since_app_ready=<ms>` on `async-unavailable`, or a sanitized error name on `decrypt-error`; `clearUnlockKey` false paths use `identity-clear-unlock-key-false`) only when `WIRE_E2E=1` and the app is unpackaged; it logs no key, ciphertext, user id or origin and is instrumentation only, so the null-read reason is not verified in CI until the flake recurs.

Because each workflow job has its own checkout, `electron-client/public`
generated by the Electron copy test cannot contaminate a root-suite job; the
`fast`, `server`, and `browser` jobs assert it is absent and untracked before
running root tests.

## AppImage build workflow (roadmap 14.3)

`.github/workflows/appimage.yml` is separate from the full-suite `CI` workflow
and is deliberately not a required check. It runs on pull requests to `main`,
pushes to `main`, and `workflow_dispatch`. The measured local root/client
`npm ci`, AppImage build with an isolated cold electron-builder cache, and
packaged smoke took about 80 seconds in total (16s + 3s + 56s + 5s; excluding
untimed public-asset generation and runner apt/setup overhead). The first
cloud run (`50724271516` on `b6f01f7`) took 68s for `build-and-smoke` and 6s
for `verify-uploaded-checksum`, 101s wall for the whole run: 19s apt-get, 3s
root `npm ci`, 2s Electron `npm ci`, 14s AppImage build, 9s packaged smoke and
5s artifact upload. The workflow therefore runs on every PR rather than using
a content-path filter. The full breakdown is in `docs/TEST_BASELINE_2026-12.md`.

The `build` job installs from both committed lockfiles, materializes
`electron-client/public`, then runs
`./node_modules/.bin/electron-builder --linux AppImage --publish never`. It does
not publish a release. The job extracts the generated file with
`--appimage-extract`, lists `resources/app.asar` with `npx --no-install asar
list`, and runs `scripts/check-appimage-content.mjs` against that real listing.
The `fast` job separately runs synthetic positive/negative policy fixtures.
The policy requires the Electron shell, connect-screen entries and bundled
website entries, and rejects environment/key material, TLS material, local
databases, Git metadata, tests/docs and server entry/source paths. Its sole
server.js exception is the exact bundled client module
`public/js/core/server.js`, which is browser-side API code rather than the Node
server entry point.

The packaged smoke runs the AppImage itself, not the source Electron tree. It
uses `APPIMAGE_EXTRACT_AND_RUN=1` (no FUSE mount), `xvfb-run -a`, a temporary
HOME/userData directory, a private D-Bus session and a throwaway unlocked
gnome-keyring. It waits for the connect screen's `data-connect-ready` marker.
The smoke also records the renderer's sandbox-related switches and `/proc`
Seccomp/user-namespace evidence against the actual Chromium browser process (not
the outer AppImage launcher). It does not add `--no-sandbox`; the generated
`AppRun` has a host-dependent `unshare -Ur true` probe and may add that switch
when the probe fails. The observed result is reported by the packaged smoke and
is not a pass/fail gate: on the local host `unshare -Ur true` succeeded and the
finding was sandbox enabled; on the GitHub-hosted runner the probe was
unavailable, `AppRun` added `--no-sandbox`, and the smoke reported
**DISABLED** while still passing. GitHub-hosted runner sandbox isolation is
therefore **NOT VERIFIED** by this workflow.

The `verify-artifact` job separately downloads the uploaded AppImage and runs
`sha256sum -c SHA256SUMS`; on run `50724271516` it printed
`Wire-1.0.0.AppImage: OK`. The artifact is retained for **7 days on PR runs**
and **30 days on main/manual runs** (run `50724271516` artifact created
`03:55:16Z`, expires `2026-12-28T03:55:12Z`). Upload uses `overwrite: true` so
an intentional rerun of a completed workflow can replace the same-named
artifact; the checksum job validates the bytes uploaded in each attempt.

**No provenance attestation is emitted** (the optional attestation step was
omitted). GitHub requires a `workflow_dispatch` workflow file to exist on the
default branch before it can be manually dispatched, so the manual-dispatch
path could not be exercised before merge without violating the no-merge gate;
the attestation path is therefore reported as **NOT RUN / OMITTED**, not
claimed. See the [GitHub event
documentation](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_dispatch).
The checksum verifies artifact integrity after download; it does not prove
publisher identity or provide an OS code signature. The local AppImage hash
(`fb0f01fe…`) differs from the uploaded artifact hash (`3e00bb29…`): builds are
not reproducible, and the checksum proves the uploaded bytes were not altered
between upload and download.

**The AppImage is unsigned, is not a release, is not deployed, and is not
auto-updated.** To retrieve it manually: GitHub → **Actions** → **AppImage** →
open the completed run → **Artifacts** → download `wire-appimage` and unzip it.
From the extracted artifact directory, run `sha256sum -c SHA256SUMS`. This
workflow has no provenance attestation or signature verification step.

The build is lockfile-based, but electron-builder downloads the Electron binary
and AppImage tooling at build time (the local cold build downloaded the Electron
zip, `appimage-12.0.1.7z`, and `7zip-linux-x64.tar.gz`). Those downloads are a
known supply-chain surface; the workflow deliberately does not cache them and
does not claim that they are separately pinned or signed by this project.

## Node, Chromium, and native dependencies

- Node is pinned by the checked-in `.node-version`; `setup-node` reads it with
  `node-version-file: .node-version`. No `.nvmrc` is added.
- Chromium is installed **outside the repo** at `/tmp/browser-check` and exported
  as `CHROMIUM_DIR`, the same way as `docs/ci/RUN_ON_LINUX.md` (a0): `npm init -y`
  plus `puppeteer-core` and `@sparticuz/chromium` pinned in the workflow. This
  step runs in both `server` (for blackout) and `browser`.
- Runtime libraries are installed with `apt-get` on the runner; the Electron job
  also installs `xvfb`, the GTK/Electron libraries, `gnome-keyring`, dbus and
  `libsecret` for the throwaway keyring, and `openssl`/`libnss3-tools` for the
  pinning suite's generated certificates.
- Every job that installs root dependencies checks the `better-sqlite3` native
  module is non-empty, rebuilds it once if it is 0 bytes, and loads it with
  `require('better-sqlite3')(':memory:')`. See `docs/ci/RUN_ON_LINUX.md` for the
  local diagnosis.

## Measured cloud runs (2026-12-20)

Earlier green runs on `a7ad606` (run `50552671557` attempts 1 and 2) and run
`50557939194` on `2308a13` (attempt 2 green after rerunning the failed browser
shard) measured, on `ubuntu-latest` = Ubuntu 26.04 image `20261214.36.1` with
Node `v22.23.2`, Chromium `158.0.8127.0` (`@sparticuz/chromium@158.0.1`,
`puppeteer-core@26.0.0`) and Electron `45.4.1`:

| job | checks/tests | wall time (including setup) |
|---|---|---|
| `fast` | docs 3/3, manifest current, guards 16/16, prod audit clean, dev audit 19 visible findings | 29–32 s |
| `server` | 1597 non-browser tests: 1584 pass, 0 fail, 13 todo; blackout 10/10 | 10m57s–12m46s |
| `browser (1/4)` | 76 tests | 6m16s–7m47s (one flaky reload failure; see below) |
| `browser (2/4)` | 33 tests (31 pass, 1 skip, 1 todo) | 3m32s–4m47s |
| `browser (3/4)` | 60 tests | 7m53s–10m32s |
| `browser (4/4)` | 31 tests | 5m12s–6m11s |
| `electron` | unit 191/191, e2e 112/114 (2 environment skips), pinning 94/94 | 4m14s–4m27s |
| `CI` gate | all four results | 2–5 s |

The full workflow wall time was about 11m35s–12m49s when no job was rerun;
browser shards dominate the critical path. Run `50557939194` attempt 1 failed
only `browser (1/4)` on the known `dm-unencrypted-browser.test.mjs` reload
flake (`l. sealed rows`, 81s); the failed-job rerun passed 76/76 in 6m16s.
That flake and its evidence are classified in `docs/TEST_BASELINE_2026-12.md`;
no automatic retry or allowlist is added here.

The roadmap 14.2 security-tooling PR #42 run (`50573937562` on
`cab15ccd72a50f5d8391e9631f6fa8c2440a8910`, head `cab15cc`) is measured in
`docs/TEST_BASELINE_2026-12.md`. Its `fast` job ran the new fifth guard
(18/18); the `electron` transient fail-closed pinning failure, failed-job
rerun, CodeQL result and Dependency Review setting blocker are recorded in
`docs/SECURITY_TOOLING.md` and `docs/CODEQL_TRIAGE_2026-12.md`.

## Caching and artifacts

Allowed cache: only `actions/setup-node`'s `cache: npm`, keyed on the two
lockfiles (`package-lock.json` and `electron-client/package-lock.json`). It
caches downloaded npm tarballs, not `node_modules`.

Never cached: `node_modules`, Chromium output, or `electron-client/public`.

On failure, each job writes failing TAP test names / error lines to the GitHub
job summary and uploads its TAP/log files as a job artifact with 14-day
retention (`ci-logs-fast`, `ci-logs-server`, `ci-logs-browser-<shard>`,
`ci-logs-electron`). There are no automatic retries and no flaky-test
allowlist. A flaky failure stays red and visible; a human reruns the job and
records whether it reproduces. See `docs/TEST_BASELINE_2026-12.md` for the
three-run measurement and failure classification.

The separate `appimage.yml` workflow uploads the unsigned AppImage plus
`SHA256SUMS` as `wire-appimage`; the retention period is shorter for PRs and
longer for main/manual runs as documented above. It is an Actions artifact only,
not a release asset or deployment.

## Local reproduction

Set up Chromium once outside the repo per `docs/ci/RUN_ON_LINUX.md` (a0), then:

```bash
export CHROMIUM_DIR=/tmp/browser-check
npm ci

# fast job checks
npm run test:docs
node scripts/build-sw-manifest.mjs --check
node --experimental-test-module-mocks --env-file=tests/test.env \
  --test-concurrency=1 --test \
  tests/xss-sink-guard.test.mjs \
  tests/secret-key-unused-guard.test.mjs \
  tests/secret-key-writer-guard.test.mjs \
  tests/database/scheme3-startup-guard.test.mjs \
  tests/ci-workflow-guard.test.mjs
node --test tests/appimage-content-policy.test.mjs
npm audit --omit=dev --audit-level=high

# server job
node scripts/run-tests.mjs --no-browser
npm run test:blackout

# one browser shard (same command CI runs for each shard)
node scripts/run-tests.mjs --browser --shard 2/4

# one browser file
node --experimental-test-module-mocks --env-file=tests/test.env \
  --test-concurrency=1 --test tests/dm-verify-ui-browser.test.mjs

# runner classification / sharding tests
node --test tests/run-tests-sharding.test.mjs

# Electron job (after root npm ci)
cd electron-client && npm ci
xvfb-run -a npm test
bash e2e/run-with-keyring.sh 1
env -u APPIMAGE npm run test:e2e:pinning
```

For a local AppImage build and smoke (after any root test run, because
`electron-client/public` is generated):

```bash
npm ci --prefix electron-client
npm run build:public --prefix electron-client
(cd electron-client && ./node_modules/.bin/electron-builder --linux AppImage --publish never)
APPIMAGE_FILES=(electron-client/dist/*.AppImage)
APPIMAGE="$(realpath "${APPIMAGE_FILES[0]}")"
EXTRACT_DIR="$(mktemp -d /tmp/wire-appimage-extract-XXXXXX)"
ASAR_LIST="$(mktemp /tmp/wire-appimage-list-XXXXXX.txt)"
(cd "$EXTRACT_DIR" && "$APPIMAGE" --appimage-extract)
(cd electron-client && npx --no-install asar list \
  "$EXTRACT_DIR/squashfs-root/resources/app.asar") > "$ASAR_LIST"
node scripts/check-appimage-content.mjs --listing "$ASAR_LIST"
bash electron-client/e2e/run-appimage-smoke.sh "$APPIMAGE" "$ASAR_LIST"
```

Do not create `electron-client/public` before running root tests; if it exists,
remove it (it is gitignored output) and rerun.

### Rerunning a failed browser shard

1. Read the failed job's summary or artifact to see the shard number
   (`browser (N/4)`) and the failing test/file.
2. Rerun that shard exactly: `node scripts/run-tests.mjs --browser --shard N/4`.
3. If only one file fails, rerun that file alone at least three times and record
   how often it reproduces before calling it a known local flake vs new cloud
   failure. Do not fix a flake by changing product code or by adding a retry.
4. Use GitHub's "Re-run failed jobs" for a full rerun; never force-push or
   amend history to trigger CI silently.

### Adding test files

- A new browser test should be named `*-browser.test.mjs` and the runner picks
  it up automatically.
- If a browser-launching test cannot use that suffix, add its path to
  `BROWSER_EXTRA_TESTS` in `scripts/run-tests.mjs` and keep it out of the
  non-browser job. `tests/run-tests-sharding.test.mjs` checks every extra exists,
  is not name-matched, and still looks like a browser test.
- A non-browser root test needs no runner change; add it under `tests/`.
- If a required root test belongs in `fast`, add it to the fast job's explicit
  file list; otherwise `server`/`browser` will run it.

## What 14.2 added and what 14.3 adds

Roadmap 14.2 is **implemented as separate security-tooling files**, not by
changing the CI job graph:

- `.github/workflows/codeql.yml` runs CodeQL advanced setup
  (`javascript-typescript`, `security-extended`) on pull requests to `main`,
  pushes to `main`, a weekly schedule and `workflow_dispatch`;
- `.github/workflows/dependency-review.yml` runs Dependency Review on pull
  requests to `main` with the license allow list and high-severity gate in
  `docs/DEPENDENCY_POLICY.md`;
- `.github/dependabot.yml` configures weekly version updates and grouped
  security updates for the two npm manifests and GitHub Actions;
- `tests/ci-workflow-guard.test.mjs` is added to the `fast` guards above and
  guards every file under `.github/workflows`.

Those workflows are independent checks, not `needs:` entries of the `CI`
aggregate gate, and no existing CI job name changed. Their current verification
state, the repository settings they need (some are still disabled and must be
enabled manually), exact UI steps, triage procedure and cloud evidence are in
`docs/SECURITY_TOOLING.md`; the license policy is in
`docs/DEPENDENCY_POLICY.md`; `docs/CODEQL_TRIAGE_2026-12.md` records every
CodeQL alert. Adding a new `uses:` anywhere still requires a full commit SHA;
the workflow guard enforces it for `.github/workflows` and `actionlint` checks
syntax.

Roadmap 14.3 (deployment and release/package builds) is **not** implemented by
this change. When it lands, keep the top-level read-only permissions, add
per-job permissions only when needed, pin new actions, add any new **required**
job to `CI`'s `needs` and to branch protection, keep artifacts for failure
evidence only, and never add secrets or automatic retries.

## Repository settings that are manual (not changed by this PR)

These are GitHub UI/API settings and deliberately are **not** modified by the
workflow or this commit:

1. **Branch protection for `main`** — Settings → Branches → Branch protection
   rules (or Rules) → require status check **`CI`**, require a pull request
   before merging, and allow merge commits (do not require linear history).
   Keep force pushes disabled. Only after the `CI` job has run once on a PR so
   GitHub knows the check name.
2. **Actions permissions** — Settings → Actions → General:
   - require approval for workflows from first-time/outside contributors;
   - keep the default `GITHUB_TOKEN` permissions read-only;
   - if offered, require actions to be pinned to full-length commit SHAs.
3. No repository/org secrets are required by this workflow; do not add any.

The workflow's own permissions and pinning are enforced in code; the three
settings above are the owner's manual clicks. The live behavior and timings are
recorded in `docs/TEST_BASELINE_2026-12.md`. The additional repository settings
needed by roadmap 14.2's separate workflows (Dependency graph, Dependabot
alerts/security updates, secret scanning and push protection, private
vulnerability reporting, CodeQL default setup) are **also manual**; their
observed state on 2026-12-20 is disabled/unconfigured and the exact runbook is
in `docs/SECURITY_TOOLING.md`.
