# Security tooling and build artifacts (roadmap 14.2 / 14.3)

Status: **2026-12-21 (14.2 first cloud run complete; 14.3 AppImage CI first cloud run green)**.
This document records what roadmaps 14.2 and 14.3 add for repository security
tooling and build artifacts, what each capability requires in repository
settings, and what is actually verified versus still blocked by a disabled
setting. The first PR #42 cloud run is recorded below:
CodeQL passed with 0 alerts, the CI workflow finished green after rerunning one
transient Electron failure, and Dependency Review is red because the
repository's dependency graph is disabled. It is not a claim that a disabled
setting is active.

Roadmap 14.2 changed no product code, crypto, protocol, AAD, schema or existing
tests. Roadmap 14.3 likewise changes no product code or crypto/protocol behavior;
it extends only the Actions workflow guard and adds new AppImage content-policy
tests. No existing product tests are edited. Neither change adds secrets,
`pull_request_target`, suppression/ignore/path filters or auto-merge. Repository
settings were not changed through the API; branch protection and settings
remain manual owner actions.

## Files added or changed

| Path | Change | Purpose |
|---|---|---|
| `.github/workflows/codeql.yml` | new | CodeQL advanced setup for `javascript-typescript` |
| `.github/workflows/dependency-review.yml` | new | Dependency Review on pull requests |
| `.github/workflows/appimage.yml` | new | Separate AppImage build, packaged smoke and artifact/checksum verification |
| `.github/dependabot.yml` | new | Weekly version and security update configuration |
| `tests/ci-workflow-guard.test.mjs` | new | Static Actions-hardening guard with positive controls |
| `tests/appimage-content-policy.test.mjs` and `scripts/check-appimage-content.mjs` | new | Synthetic and real AppImage package-content policy checks |
| `electron-client/e2e/run-appimage-smoke.sh` and `electron-client/e2e/smoke-packaged-appimage.mjs` | new | Packaged AppImage smoke with connect-ready and sandbox evidence |
| `.github/workflows/ci.yml` | modified | `fast` job runs AppImage content-policy unit tests; the required `CI` aggregate job is unchanged |
| `docs/DEPENDENCY_POLICY.md` | new | AGPL-3.0-only license policy, derivation and allow-list reasons |
| `docs/CODEQL_TRIAGE_2026-12.md` | new | Every CodeQL alert from the first run, classified |
| `docs/SECURITY_TOOLING.md` | new | This verification record and manual settings runbook |
| `SECURITY.md` | new | Private vulnerability reporting instructions and supported versions |
| `docs/CI.md` | modified | Documents 14.2 tooling, the AppImage artifact workflow, checksum verification and owner download steps |
| `docs/TEST_BASELINE_2026-12.md` | modified | Keeps earlier 14.1/14.2 evidence and appends AppImage local/cloud timing and smoke evidence |
| `docs/facts.json` | modified | Locks pinned SHAs, CodeQL schedule, Dependency Review constants and AppImage retention days to code |

`docs/SECURITY_CLAIMS.md`, `docs/DEPENDENCY_AUDIT_2026-12.md`,
`THIRD_PARTY_NOTICES.md`, `public/js/vendor/` and `package-lock.json` are not
changed by 14.2.

## Verification matrix

Read-only repository evidence is from
`/home/arman/kossher/ci-evidence/security-settings-2026-12-20.txt`
(timestamp `2026-12-20T02:48:20Z`) plus follow-up GETs at about `02:57Z`.
Status terms:

- **VERIFIED** — the named command/run produced the evidence recorded here.
- **NOT VERIFIED YET** — the file exists and was checked statically, but the
  live capability cannot be proven until the stated cloud run or manual setting.
- **BLOCKED** — a red check or missing repository setting prevents verification.

| Capability | Repository files | Required repository setting (state on 2026-12-20) | Verification method and evidence | Status |
|---|---|---|---|---|
| CodeQL code scanning (advanced setup) | `.github/workflows/codeql.yml` | Actions enabled; CodeQL default setup must be off (`GET code-scanning/default-setup` = `not-configured`). No GitHub Advanced Security licence is needed for a public repository. | PR #42 run `50573937614` (`CodeQL`, `pull_request`); `CodeQL (javascript-typescript)` job `156051937627` passed in 1m26s; analysis `2445344376`, `results_count: 0`, `rules_count: 103`, ref `refs/pull/42/merge`; alert API returned `[]`; `gh pr checks` showed `CodeQL` pass. Every alert is listed in `docs/CODEQL_TRIAGE_2026-12.md`. | **VERIFIED 2026-12-20** |
| Dependency Review | `.github/workflows/dependency-review.yml` | **Dependency graph must be enabled.** No direct setting field was exposed: `GET dependency-graph/sbom` = 404, `GET dependency-graph/compare/main...main` = 403, GraphQL `dependencyGraphManifests.totalCount` = 0 at `02:57Z` and `03:08:36Z`; a public control repo returns 9 manifests for the same query. This confirms the graph is disabled/unpopulated and needs manual enablement. Also `pull_request` workflow access. | PR #42 run `50573937639` failed in 7s with `Forbidden` on the dependency-review API; control PR #44 run `50574254789` failed the same way. The action never reached the dependency diff, so neither license nor vulnerability detection was exercised. Manual step 1 below is required, then rerun. Evidence: `dependency-graph-probe-2026-12-20.txt`, `dep-review-run-50573937639.log`, `control-2-dep-review.log`. | **BLOCKED 2026-12-20 — dependency graph disabled; not verified** |
| Dependabot version updates | `.github/dependabot.yml` | Config is read from the **default branch** (`main`), so it cannot run from an unmerged PR branch. Actions enabled. No auto-merge. | Local YAML parse and semantic key review against the official options reference (`dependabot-validation-2026-12-20.txt`); after merge, first scheduled check at Monday 2026-12-21 03:30 UTC, or earlier via the Dependabot page; inspect PRs for labels, commit prefixes, groups and limits. | **CONFIG REVIEWED; NOT VERIFIED LIVE** |
| Dependabot security updates | `.github/dependabot.yml` (`applies-to: security-updates` groups) | Dependabot alerts + Dependabot security updates + Dependency graph must be enabled. Current: `GET vulnerability-alerts` = 404 "Vulnerability alerts are disabled"; `GET automated-security-fixes` = `{enabled:false}`; `GET -/wire` `security_and_analysis.dependabot_security_updates.status` = `disabled`. | Enable the settings below; after a vulnerability affects a default-branch dependency, verify the Dependabot alert and security-update PR. Not testable by a PR-only change. `package.json` `overrides.ws` blocks updates for `ws` until removed after 2026-12-23. | **NOT VERIFIED YET — setting disabled** |
| Actions hardening guard | `tests/ci-workflow-guard.test.mjs`, `.github/workflows/ci.yml` | None beyond the `fast` job running. | Local `node --test tests/ci-workflow-guard.test.mjs` → 2/2 pass; `actionlint` 1.7.12 on all three workflows → exit 0; cloud `fast` job `156051937770` (run `50573937562`) passed in 34s with the five guard files 18/18; positive-control PR #45 fast job `156053096378` failed as expected with four findings on `control-unpinned.yml`. Evidence below. | **VERIFIED locally and cloud 2026-12-20** |
| Secret scanning | no repository file (GitHub setting only); `ci-workflow-guard` forbids secrets in workflows | Current: `secret_scanning.status` = `disabled`; `GET secret-scanning/alerts` = 404 "Secret scanning is disabled on this repository." Enable under Settings → Security and quality → Advanced Security → Secret Protection. | After enabling: Settings state/API reports `enabled` and alerts endpoint returns HTTP 200 with no alerts; do not commit a test secret. | **NOT VERIFIED YET — setting disabled** |
| Push protection | no repository file (GitHub setting only) | Current: `secret_scanning_push_protection.status` = `disabled`. Requires Secret scanning/Secret Protection; then enable Push protection on the same settings page. | After enabling: `GET repos/zen-ith4/wire` reports `secret_scanning_push_protection.status = enabled`; do not push a test secret to verify (read-only state check). | **NOT VERIFIED YET — setting disabled** |
| Private vulnerability reporting | `SECURITY.md` | Current: `GET private-vulnerability-reporting` = `{enabled:false}`. Enable under Settings → Security and quality → Advanced Security → Private vulnerability reporting. | After enabling: GET reports `{enabled:true}`; the repository Security tab shows **Report a vulnerability**; no fake report is submitted. | **NOT VERIFIED YET — setting disabled** |
| Pinned action provenance | all four workflow files | None. | 14.2: `git ls-remote` against every upstream tag; six `uses:` matched the tag commits (details below; output saved at `/home/arman/kossher/ci-evidence/action-pins-2026-12-20.txt`). 14.3: `gh api repos/actions/<repo>/git/ref/tags/<tag>` for the four action pins in `appimage.yml` (checkout v7.0.1, setup-node v7.2.0, upload-artifact v7.0.2, download-artifact v8.0.2) returned the pinned commits; output saved at `/home/arman/kossher/ci-evidence/action-pins-2026-12-21.txt`. All four workflows' checkout/setup steps passed in their 2026-12-20/21 cloud runs using these pins. | **VERIFIED 2026-12-21T04:08:14Z** |
| License allow list and full-tree derivation | `.github/workflows/dependency-review.yml`, `docs/DEPENDENCY_POLICY.md` | Dependency graph for the live action. | Derivation from both lockfiles and installed metadata: union of allowed SPDX tokens is exactly the 13 allow-list entries; four missing metadata fields and two `SEE LICENSE` values recorded in the policy (`/home/arman/kossher/ci-evidence/license-derivation-2026-12-20.txt`). Static derivation verified; the live Dependency Review action is blocked by the disabled graph (row above), so enforcement did not run. | **VERIFIED statically; live enforcement BLOCKED** |
| Existing workflow audit | `.github/workflows/*.yml`, `docs/ci/linux-tests.yml` (inactive) | None. | Guard + actionlint + manual review below. `zizmor` is not installed, so it was not run. | **VERIFIED with stated tool gap** |
| Auto-merge / token baseline | no change | Current: `allow_auto_merge=false`, `delete_branch_on_merge=false`, default workflow permissions `read`, `can_approve_pull_request_reviews=false`. | Read-only GET; manual owner checks below. No auto-merge workflow or action exists. | **VERIFIED current state; keep manually** |

## Roadmap 14.3 AppImage verification matrix

Each row names one verification method. Local evidence is recorded below; the
first cloud AppImage run (`50724271516` on `b6f01f7`, 2026-12-21) is recorded in
`docs/TEST_BASELINE_2026-12.md` and summarized here.

| Capability | Files | Verification method and evidence | Status |
|---|---|---|---|
| Synthetic AppImage content policy | `scripts/check-appimage-content.mjs`, `tests/appimage-content-policy.test.mjs` | `node --test tests/appimage-content-policy.test.mjs` → 12/12 passed, including synthetic forbidden `.env`, TLS, key, database, `.git*`, tests, docs and server-code cases. Cloud `fast` job ran the same test file in run `50724271238` and passed. | **VERIFIED LOCALLY AND CLOUD** |
| Real AppImage package content | `.github/workflows/appimage.yml`, `scripts/check-appimage-content.mjs` | Locally: `npx --no-install asar list` on the built AppImage → 259 entries; policy `PASS`, 9/9 required client entries, no forbidden entries. Cloud run `50724271516`: `asar entries: 259`, `AppImage content policy: PASS`, required 9/9. | **VERIFIED LOCALLY AND CLOUD** |
| Packaged AppImage smoke and sandbox | `electron-client/e2e/run-appimage-smoke.sh`, `electron-client/e2e/smoke-packaged-appimage.mjs` | Local: connect screen ready, `--enable-sandbox` on the renderer, `Seccomp=2`, renderer user namespace distinct from the actual Chromium browser process, no `--no-sandbox` → finding **enabled** (5s). Cloud run `50724271516`: connect marker observed and `AppImage smoke: PASS` (9s), but `unshare -Ur true` was unavailable, `AppRun` added `--no-sandbox`, renderer `Seccomp=0` and same user namespace → finding **DISABLED**. The smoke reports this and does not gate on it. | **SMOKE VERIFIED LOCALLY AND CLOUD; runner sandbox isolation NOT VERIFIED** |
| Missing-public negative control | same smoke files and content-policy files | Throwaway AppImage built without generated `electron-client/public`; smoke exited 1 before launch and reported missing `/public/index.html`, `/public/js/core/app.js`, and `/public/css/main.css` (6/9 required entries present). | **VERIFIED LOCALLY** |
| Downloaded artifact checksum | `.github/workflows/appimage.yml` | Cloud run `50724271516`: `verify-uploaded-checksum` downloaded `wire-appimage` and `sha256sum -c SHA256SUMS` printed `Wire-1.0.0.AppImage: OK` (6s job). Local `gh run download 50724271516 -n wire-appimage` + `sha256sum -c` also printed `OK`; artifact created `03:55:16Z`, expires `2026-12-28T03:55:12Z` (7 days). | **VERIFIED LOCALLY AND CLOUD** |
| Optional provenance attestation | `.github/workflows/appimage.yml` | No verification method is available pre-merge: GitHub requires a manually dispatched workflow to exist on the default branch. The no-merge gate remains active, so provenance was intentionally omitted rather than claimed. | **NOT RUN / OMITTED** |
| Workflow hardening guard | `tests/ci-workflow-guard.test.mjs`, `.github/workflows/appimage.yml` | `node --test tests/ci-workflow-guard.test.mjs` → 2/2 passed locally (guard + positive controls); the whole workflow directory, including `appimage.yml`, is scanned for unpinned actions, broad permissions and missing timeouts. Cloud `fast` job ran the guard in run `50724271238` and passed. `actionlint`/`yamllint`/`shellcheck` are not installed in this environment, so they were **NOT RUN** on `appimage.yml`. | **VERIFIED LOCALLY AND CLOUD; linters NOT RUN** |

### Dependency graph blocker (observed 2026-12-20)

The `Dependency Review` check is red on PR #42 and on control PR #44 for an
infrastructure reason, not because a dependency was approved or rejected:

- At `2026-12-20T03:08:36Z`, `GET repos/zen-ith4/wire/dependency-graph/sbom`
  returned HTTP 404, `GET repos/zen-ith4/wire/dependency-graph/compare/main...main`
  returned HTTP 403 `Forbidden`, and GraphQL
  `repository.dependencyGraphManifests.totalCount` returned `0` (same query on
  `actions/checkout` returned `9`). The `02:57Z` probe had the same result.
  Evidence: `/home/arman/kossher/ci-evidence/dependency-graph-probe-2026-12-20.txt`.
- PR #42's `Dependency Review` workflow run `50573937639` (job `156051937861`)
  failed after 7s at `2026-12-20T03:08:14Z` with
  `##[error]Forbidden - https://docs.github.com/rest/dependency-graph/dependency-review#get-a-diff-of-the-dependencies-between-commits`.
  Evidence: `/home/arman/kossher/ci-evidence/dep-review-run-50573937639.log`.
- Control PR #44's run `50574254789` failed identically; log at
  `/home/arman/kossher/ci-evidence/control-2-dep-review.log`.

Do not bypass, ignore, or fake this check. The owner must enable **Dependency
graph** (manual step 1 below), then rerun the workflows so the action can
actually evaluate the diff and license set. Until then the status remains
**BLOCKED — not verified**.

## Read-only repository state (2026-12-20T02:48:20Z)

Evidence file: `/home/arman/kossher/ci-evidence/security-settings-2026-12-20.txt`.

| Setting | Observed value |
|---|---|
| visibility / default branch | `public` / `main` |
| admin permission for the checking token | true (used only for GETs) |
| `allow_auto_merge` | `false` |
| `delete_branch_on_merge` | `false` |
| default `GITHUB_TOKEN` workflow permissions | `read`; `can_approve_pull_request_reviews: false` |
| Dependabot alerts | disabled: `GET vulnerability-alerts` → 404 "Vulnerability alerts are disabled." |
| Dependabot security updates | `automated-security-fixes` → `{enabled:false, paused:false}`; `security_and_analysis.dependabot_security_updates.status` → `disabled` |
| Secret scanning | `disabled`; alerts endpoint 404 "Secret scanning is disabled on this repository." |
| Secret scanning push protection | `disabled` |
| Secret scanning non-provider patterns / validity checks | `disabled` (not part of this task; note for later) |
| Code scanning default setup | `{"state":"not-configured", ...}` — no conflict with the advanced-setup workflow |
| Private vulnerability reporting | `{enabled:false}` |
| Dependency graph | not directly exposed; `dependency-graph/sbom` 404, `dependency-graph/compare/main...main` 403, GraphQL `dependencyGraphManifests.totalCount=0` at 02:57Z and 03:08:36Z |

No setting was changed. The disabled Dependabot, secret-scanning,
private-reporting and dependency-graph states are real blockers, not something
a workflow can turn on from a pull request.

## Manual settings runbook (owner)

GitHub UI wording is from the docs fetched 2026-12-20: Settings sidebar
**Security and quality** (some builds say **Security**) → **Advanced Security**
(the page docs and screenshots also call "Code security and analysis"). Links:
[Dependabot alerts](https://docs.github.com/en/code-security/how-tos/secure-your-supply-chain/secure-your-dependencies/configure-dependabot-alerts),
[Dependabot security updates](https://docs.github.com/en/code-security/how-tos/secure-your-supply-chain/secure-your-dependencies/configure-security-updates),
[Dependency graph](https://docs.github.com/en/code-security/how-tos/secure-your-supply-chain/secure-your-dependencies/enable-dependency-graph),
[Secret scanning](https://docs.github.com/en/code-security/how-tos/secure-your-secrets/detect-secret-leaks/enable-secret-scanning),
[Push protection](https://docs.github.com/en/code-security/how-tos/secure-your-secrets/prevent-future-leaks/enable-push-protection),
[Private vulnerability reporting](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/configure-vulnerability-reporting/configure-for-a-repository).

1. **Dependency graph** — Repository → **Settings** → **Security and quality**
   (or Security) → **Advanced Security** → **Dependency Graph** → **Enable**
   if not already enabled. This is a prerequisite for Dependabot and
   Dependency Review; it is disabled today and is the sole reason PR #42's
   Dependency Review check is red with a 403.
2. **Dependabot alerts** — same page, under **Dependabot** → **Dependabot
   alerts** → **Enable**.
3. **Dependabot security updates** — same page → **Dependabot security
   updates** → **Enable** (requires alerts and the dependency graph; grouped
   security updates are configured by `.github/dependabot.yml`, not by a UI
   toggle).
4. **Secret scanning / Secret Protection** — same page → **Secret Protection**
   → **Enable** → review impact → **Enable Secret Protection**.
5. **Push protection** — in the Secret Protection section → **Push
   protection** → **Enable**.
6. **Private vulnerability reporting** — same page → **Private vulnerability
   reporting** → **Enable**. `SECURITY.md` already points reporters at the
   resulting **Report a vulnerability** button.
7. **Code scanning default setup** — confirm it stays **not configured**
   (observed `not-configured`). Do not enable default setup while
   `.github/workflows/codeql.yml` is the chosen advanced setup; running both
   would be a configuration conflict.
8. **Actions / auto-merge** — Repository → **Settings** → **Actions** →
   **General**: keep the default `GITHUB_TOKEN` read-only and keep
   first-time/outside contributor approval on. Repository → **Settings** →
   **General** → **Pull requests**: keep **Allow auto-merge** off (currently
   `allow_auto_merge=false`) and do not delete branches on merge.
9. **Branch protection** — Repository → **Settings** → **Branches** (or
   **Rules**): keep `CI` required. After the CodeQL/Dependency Review results
   are triaged, decide whether to require the `CodeQL` and `Dependency Review`
   checks too. No branch-protection change was made by 14.2.

## Workflows

### CodeQL (`codeql.yml`)

- Triggers: `pull_request` to `main`, `push` to `main`, weekly schedule
  `cron: '23 3 * * 1'` (Monday 03:23 UTC), `workflow_dispatch`.
- Concurrency: PR runs grouped by PR number with `cancel-in-progress`; `main`
  runs grouped by ref and not cancelled.
- Permissions: top-level `contents: read`; the `analyze` job adds
  `security-events: write` (required by the CodeQL Action README for every
  advanced-setup workflow; the README additionally says private repositories
  need `contents: read`, which public checkout needs anyway). No `actions:
  read` is needed for this public repository; no other repository permission is
  granted.
- Job: `CodeQL (javascript-typescript)`, `ubuntu-latest`,
  `timeout-minutes: 45`; no dependency install, no secrets, no `run:` steps;
  `actions/checkout` uses `persist-credentials: false`.
- Analysis: `github/codeql-action/init` and `.../analyze` at the same pinned
  SHA; `languages: javascript-typescript`, `build-mode: none`,
  `queries: security-extended`, `category: "/language:javascript-typescript"`.
- Scan scope: the whole checked-out repository (root server, tests, public
  assets and `electron-client`); CodeQL excludes `node_modules` and other
  default exclusions. There are no `paths-ignore`/`paths` filters, no custom
  query exclusions, no inline suppression comments and no config file. Any
  alert found must be listed in `docs/CODEQL_TRIAGE_2026-12.md`; nothing is
  pre-dismissed.
- This workflow is separate from `ci.yml` and is not in the aggregate `CI`
  gate. Its check name is `CodeQL (javascript-typescript)`. Branch protection
  is an owner decision after triage.
- **Observed cloud run (PR #42, 2026-12-20):** run `50573937614` (`pull_request`
  on `cab15ccd72a50f5d8391e9631f6fa8c2440a8910`, merge commit
  `aec9859be6943644d26afee438596321b7decd6e`) completed success at
  `2026-12-20T03:09:33Z`. Job `156051937627` (`CodeQL (javascript-typescript)`)
  passed in 1m26s with CodeQL CLI 2.27.7. Analysis `2445344376` reports
  `results_count: 0`, `rules_count: 103`, `ref: refs/pull/42/merge`, commit
  `aec9859be6943644d26afee438596321b7decd6e`, workflow
  `.github/workflows/codeql.yml:analyze`. The alert API returned `[]` and the
  `CodeQL` check passed. Evidence:
  `/home/arman/kossher/ci-evidence/codeql-pr42-2026-12-20.txt`,
  `codeql-pr42-job.log`, `pr42-cloud-evidence-2026-12-20.txt`. Positive
  control PR #43 produced 5 alerts (see table below).

### Dependency Review (`dependency-review.yml`)

- Trigger: `pull_request` to `main` only; top-level `contents: read`; job
  `Dependency Review`, `timeout-minutes: 15`; checkout pinned with
  `persist-credentials: false`; no secrets; no dependency install.
- Action: `actions/dependency-review-action@v5.0.1` with
  `fail-on-severity: high`, `fail-on-scopes: runtime, development`,
  `allow-licenses` (13 IDs in `docs/DEPENDENCY_POLICY.md`), and
  `comment-summary-in-pr: never`. Results are in the job summary, so the
  workflow needs no `pull-requests: write`.
- Scope limits are explicit in `docs/DEPENDENCY_POLICY.md`: `unknown` scope
  vulnerabilities and missing-license (`unlicensed`) packages are not failed by
  the action; reviewers must read the summary. Only dependencies changed by the
  PR are reviewed, not the existing full lockfile.
- Fails closed on unresolved/invalid license strings and on forbidden licenses.
  No `allow-ghsas`, `allow-dependencies-licenses`, ignore or exception entries
  exist or should be added to get green.
- **Observed cloud run (PR #42, 2026-12-20): BLOCKED.** Run `50573937639`
  (`pull_request` on `cab15ccd...`) failed in 7s at `03:08:14Z`; job
  `156051937861` logged
  `##[error]Forbidden - https://docs.github.com/rest/dependency-graph/dependency-review#get-a-diff-of-the-dependencies-between-commits`.
  Read-only probes at `03:08:36Z` confirmed the dependency graph is disabled:
  `dependency-graph/sbom` 404, `dependency-graph/compare/main...main` 403
  `Forbidden`, GraphQL `dependencyGraphManifests.totalCount: 0` (a public
  control repo returned 9 for the same query). The action never reached the
  dependency diff, so this red does **not** verify or refute the license list
  or high-severity policy. Control PR #44 failed with the same 403. Enable the
  dependency graph manually (runbook step 1), then rerun; do not fake green.
  Evidence: `dep-review-run-50573937639.log`,
  `dependency-graph-probe-2026-12-20.txt`, `control-2-dep-review.log`,
  `control-prs-evidence-2026-12-20.txt`.

### Dependabot (`.github/dependabot.yml`)

- `version: 2`; for all three update entries the schedule is
  `interval: "weekly"`, `day: "monday"`, `time: "03:30"`,
  `timezone: "Etc/UTC"` (Monday 03:30 UTC). Labels are `dependencies`;
  commit-message prefixes and `include: scope` per ecosystem: root npm
  `deps`/`deps-dev`, Electron npm `deps-electron`/`deps-electron-dev`, GitHub
  Actions `ci`.
- Entries and limits: npm at `/` has `open-pull-requests-limit: 10`; npm at
  `/electron-client` has `open-pull-requests-limit: 5`; `github-actions` at
  `/` has `open-pull-requests-limit: 5`.
- Cooldown: the npm entries use `default-days: 7`, `semver-major-days: 14`,
  `semver-minor-days: 7`, `semver-patch-days: 3`; GitHub Actions uses only
  `default-days: 7`. Version updates wait out the cooldown; **security updates
  are not subject to cooldown** (per the options reference).
- Groups (all per ecosystem):
  - root npm: production minor/patch, development minor/patch, production
    security, development security;
  - Electron npm: production minor/patch, development minor/patch, production
    security, development security;
  - GitHub Actions: minor/patch, security.
  Root group IDs are `npm-production-minor-patch`,
  `npm-development-minor-patch`, `npm-production-security` and
  `npm-development-security`; Electron uses `electron-production-minor-patch`,
  `electron-development-minor-patch`, `electron-production-security` and
  `electron-development-security`; Actions uses `actions-minor-patch` and
  `actions-security`. Security groups use `applies-to: security-updates`. Major
  version updates are not grouped, so each major bump gets its own PR.
- No `ignore` rules, no `allow` filters, no auto-merge configuration. No
  workflow auto-merges Dependabot PRs.
- Keys were checked against the official
  [Dependabot options reference](https://docs.github.com/en/code-security/reference/supply-chain-security/dependabot-options-reference)
  and YAML-parsed locally (`version: 2`, 3 update entries: `npm:/`,
  `npm:/electron-client`, `github-actions:/`). Live behavior can only start
  after this config is merged to the default branch. Earliest scheduled check:
  Monday 2026-12-21 03:30 UTC. After merging, open **Insights → Dependency
  graph → Dependabot** to confirm the configured update jobs and their last
  check; use the page's update trigger if offered, otherwise wait for the
  schedule. Do not change the schedule to test it.
- Dependabot PR handling: every Dependabot PR is a normal PR. It needs `CI`
  green (all jobs), CodeQL/Dependency Review results where applicable, a
  reviewed lockfile diff, and a human merge commit. Major PRs are reviewed one
  at a time. No auto-merge, no bypass. If CI is red, fix/close the PR; do not
  ignore the dependency, add a suppression or merge red.
- `ws` override blocker: `package.json` `"overrides": {"ws": "8.23.1"}` pins
  `ws`; Dependabot cannot move `ws` past that pin while the override remains.
  `docs/DEPENDENCY_AUDIT_2026-12.md` records the removal reminder: remove the
  override in a separate PR after **2026-12-23** and re-run `npm audit fix`.
  14.2 does not touch the override.

## Actions hardening guard and workflow audit

`tests/ci-workflow-guard.test.mjs` is a dependency-free static scanner for
**every file under `.github/workflows` recursively** (no YAML package is
added). It fails on:

1. non-local `uses:` not pinned to a full 40-hex SHA with a trailing
   `# vX.Y.Z` comment (`uses-unpinned`, `uses-version-comment`);
2. `pull_request_target` anywhere (`pull-request-target`);
3. missing top-level `permissions:` (`permissions-missing`), broad permission
   values (`permissions-broad`), or grants beyond `contents: read` everywhere
   and `security-events: write` only in `codeql.yml`;
4. any `secrets.` reference (`secrets-reference`; allow-list empty today);
5. an attacker-controlled expression inside any `run:` scalar or block:
   `github.event`, `head_ref`, `base_ref`, `ref`, `ref_name`, `ref_type`,
   `actor`, `triggering_actor`, or `inputs` (`run-untrusted-expression`);
6. `actions/checkout` without `persist-credentials: false`
   (`checkout-persist-credentials`);
7. a job without a positive literal `timeout-minutes`
   (`job-timeout-missing`).

Named tests:

- `tests/ci-workflow-guard.test.mjs` — test `Actions hardening guard: every workflow under .github/workflows passes`
- `tests/ci-workflow-guard.test.mjs` — test `Actions hardening guard: positive controls detect each violation in a temp copy`

The second test copies the real workflow directory into a temporary directory
and plants each of 13 violations (in fixture or real `ci.yml` copies), asserting
the specific rule fires; it also proves a valid fixture and a safe
`matrix.shard` expression pass. No existing test was edited. Local result:

```text
$ node --test tests/ci-workflow-guard.test.mjs
TAP version 13
# Subtest: Actions hardening guard: every workflow under .github/workflows passes
ok 1 - Actions hardening guard: every workflow under .github/workflows passes
# Subtest: Actions hardening guard: positive controls detect each violation in a temp copy
ok 2 - Actions hardening guard: positive controls detect each violation in a temp copy
1..2
# tests 2
# pass 2
# fail 0
```

Saved output: `/home/arman/kossher/ci-evidence/local-guard-2026-12-20.txt`.
`npm run test:docs` → 3/3 pass (claims, facts; facts now include the 14.2
entries) on 2026-12-20. `node scripts/build-sw-manifest.mjs --check` → `sw-manifest.js is
current (version 7108da58b563, 191 files)`. `git diff --check` exit 0.
`Dependabot` YAML parsed with PyYAML 6.0.4 (version: 2, 3 update entries) and
every key checked against the documented option set; output saved at
`/home/arman/kossher/ci-evidence/dependabot-validation-2026-12-20.txt`
(timestamp `2026-12-20T03:07:07Z`). GitHub's own config parser is the only
authority for live Dependabot validation; there is no local test for it.

Cloud verification (2026-12-20): in PR #42's CI run `50573937562`, the `fast`
job `156051937770` passed in 34s with docs tests 3/3, the service-worker
manifest current, and all five guard files 18/18 (`ci-workflow-guard.test.mjs`
2/2). Its blocking `npm audit --omit=dev --audit-level=high` step exited 0;
the log shows 1 moderate `semver` advisory below that high threshold, and the
non-blocking dev audit shows 19 visible findings (11 moderate, 6 high, 2
critical), unchanged accepted debt. Evidence: `pr42-fast-job.log`. In positive
control PR #45's CI run `50574303734`, `fast` job `156053096378` failed at
`2026-12-20T03:12:46Z` with `not ok 1` and the four expected findings; the
positive-control test `ok 2` and the other guard files passed (17/18), and CI
was cancelled after. Evidence: `control-3-fast-job.log`.

Limits of the guard: it is an indentation-aware plain-text scanner, not a
general YAML/AST validator; it does not inspect `.github/dependabot.yml` or
`docs/ci/linux-tests.yml`; it intentionally does not forbid harmless contexts
(`matrix.*`). `actionlint` 1.7.12 was run separately on the three active
workflows that existed for roadmap 14.2 and exited 0. `zizmor` is not installed
in this environment, so no `zizmor` run or claim is made; adding it is a
follow-up. `shellcheck` and `yamllint` are not installed either. For roadmap
14.3, `actionlint`, `shellcheck` and `yamllint` were still not installed, so
`appimage.yml` was **NOT RUN** through those linters; the repo's Actions
hardening guard and the cloud run are its syntax/execution evidence.

| Workflow file | Triggers | Permissions | Pinned `uses:` | Secrets | Untrusted `run:` input | Timeout / checkout | Guard + actionlint |
|---|---|---|---|---|---|---|---|
| `ci.yml` (existing) | `pull_request`, `push`, `workflow_dispatch` | top-level `contents: read`; no job grants | checkout v7.0.1, setup-node v7.2.0, upload-artifact v7.0.2 | none | none; values reach scripts via env/shell | every job timeout; checkout `persist-credentials: false` | pass / pass |
| `codeql.yml` (new) | `pull_request`, `push`, schedule, `workflow_dispatch` | top-level `contents: read`; job adds `security-events: write` only | checkout v7.0.1; CodeQL init/analyze v4.39.7 | none | no `run:` steps | job 45 min; checkout `persist-credentials: false` | pass / pass |
| `dependency-review.yml` (new) | `pull_request` only | top-level `contents: read`; no job grants | checkout v7.0.1; dependency-review v5.0.1 | none | no `run:` steps | job 15 min; checkout `persist-credentials: false` | pass / pass |
| `appimage.yml` (new, 14.3) | `pull_request`, `push`, `workflow_dispatch` | top-level `contents: read`; no job grants | checkout v7.0.1, setup-node v7.2.0, upload-artifact v7.0.2, download-artifact v8.0.2 | none | none; `github.event_name` is only compared inside `retention-days`, never interpolated into a `run:` script | jobs 30 min / 10 min; checkout `persist-credentials: false` | pass / **NOT RUN** (not installed) |
| `docs/ci/linux-tests.yml` (existing, **inactive**) | `push`, `pull_request` if copied | none declared | **unpinned** `actions/checkout@v4`, `actions/setup-node@v4` | none | historical recipe; not reviewed as live | 60 min job; no persist setting | not in `.github/workflows`; docs/CI.md documents it as superseded/never executed. Do not reactivate without pinning and guard review. |

Manual audit notes on existing `ci.yml`: it already uses full-SHA pins,
top-level read-only permissions, no secrets, `persist-credentials: false`, job
timeouts, and no untrusted `run:` expressions. Its non-blocking full `npm
audit` step (`|| true`) is existing documented dev-debt visibility, not a new
suppression; the blocking production audit is `npm audit --omit=dev
--audit-level=high`. No workflow or product change was made to hide a finding.

## Pinned actions verified (2026-12-20T02:53:55Z)

Command shape, run for each upstream tag:

```text
git ls-remote https://github.com/<owner>/<repo>.git 'refs/tags/<tag>' 'refs/tags/<tag>^{}'
```

Full output is saved at
`/home/arman/kossher/ci-evidence/action-pins-2026-12-20.txt`. Every `uses:` in
the three 14.2 workflows is listed; each SHA matches the resolved tag (`^{}`
dereferences annotated tags). The 14.3 `appimage.yml` pins were re-verified on
2026-12-21 with `gh api repos/actions/<repo>/git/ref/tags/<tag> --jq
.object.sha`; all four matched (`/home/arman/kossher/ci-evidence/action-pins-2026-12-21.txt`):

| Action | Version | Pinned SHA | `ls-remote` result |
|---|---|---|---|
| `actions/checkout` (ci, codeql, dependency-review, appimage) | v7.0.1 | `3d3c42e5aac5ba805825da76410c181273ba90b1` | lightweight `refs/tags/v7.0.1` = `3d3c42e5aac5ba805825da76410c181273ba90b1`; 2026-12-21 `gh api` matched |
| `actions/setup-node` (ci, appimage) | v7.2.0 | `8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce` | `refs/tags/v7.2.0` = `8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce`; 2026-12-21 `gh api` matched |
| `actions/upload-artifact` (ci, appimage) | v7.0.2 | `cf430e030ddbb5b0abf93d22962f4752f3646cd9` | `refs/tags/v7.0.2` = `cf430e030ddbb5b0abf93d22962f4752f3646cd9`; 2026-12-21 `gh api` matched |
| `actions/download-artifact` (appimage) | v8.0.2 | `9000827ccba6bdab643e8b6fd33ac0654aef8333` | 2026-12-21 `gh api` `refs/tags/v8.0.2` = `9000827ccba6bdab643e8b6fd33ac0654aef8333` |
| `github/codeql-action/init` (codeql) | v4.39.7 | `536ab0cf61cdc964bbc218ac93b5274e7c297b2c` | annotated tag: `refs/tags/v4.39.7` = `faf3e3d1797bc5b1e86869552ce4a683cbc8d678`; dereferenced `refs/tags/v4.39.7^{}` = `536ab0cf61cdc964bbc218ac93b5274e7c297b2c` |
| `github/codeql-action/analyze` (codeql) | v4.39.7 | `536ab0cf61cdc964bbc218ac93b5274e7c297b2c` | same annotated tag dereference |
| `actions/dependency-review-action` (dependency-review) | v5.0.1 | `bbc44d14a204704ccc493733616cd1e93a0321ec` | `refs/tags/v5.0.1` = `bbc44d14a204704ccc493733616cd1e93a0321ec` |

Update procedure: resolve the upstream tag with the command above (dereference
annotated tags), replace the SHA and trailing version comment together, then
run the guard, actionlint and `npm run test:docs`. `docs/facts.json` locks all
seven pinned SHAs to the workflow files so stale documentation fails the docs
tests. The three pre-existing pins were re-verified here too.

## CodeQL triage procedure

1. Every alert from the PR analysis is fetched and recorded in
   `docs/CODEQL_TRIAGE_2026-12.md` (alert number, rule ID, severity, area,
   classification, proposed action). The triage doc is table-only: 14.2 fixes
   no finding and dismisses none.
2. Results live in GitHub **Security → Code scanning alerts** and PR check
   annotations; the API query is
   `gh api 'repos/zen-ith4/wire/code-scanning/alerts?ref=refs/pull/<N>/merge&per_page=100'`.
3. Classification options for the maintainer: true positive (fix in a separate
   PR; if severity is medium or higher, do not publish file/line, exploit steps
   or reproduction details in the triage doc or PR text before a fix — those
   go only in the private report to the owner), false positive, test-only, or
   accepted risk. `accepted risk` is not a dismissal by a contributor.
4. **Who may dismiss:** only a repository administrator/maintainer with write
   access to code scanning alerts, after triage. PR authors and contributors
   cannot dismiss, and this PR performs no dismissal. A dismissal must use
   GitHub's dismiss action with a reason and comment that records the
   justification; never hide an alert with a comment suppression, query filter,
   `paths-ignore`, or config exclusion. Dismissals are reviewed later and
   recorded in the triage follow-up.
5. Valid dismissal reasons are false positive (no data flow/reachability),
   test-only (test code that is not shipped), or won't fix (documented accepted
   risk with compensating control/owner). If an alert is a true positive at
   medium+ severity, fix it or keep it open; do not dismiss to get a green run.
6. After a fix, re-run CodeQL on the PR; the alert must close. Branch-protection
   requirement for `CodeQL` is decided only after triage.

## Dependency Review and Dependabot triage

- Dependency Review red: read the job summary; remove/replace the dependency,
  or update it to a fixed version. Do not add `allow-ghsas`,
  `allow-dependencies-licenses`, ignore rules or bypass approvals. For a red
  caused solely by a missing GitHub setting (Dependency graph disabled), record
  the classified infrastructure failure and enable the setting manually; do
  not fake a pass.
- Dependabot alerts/security updates: triage against reachability like
  `docs/DEPENDENCY_AUDIT_2026-12.md`; approve the security PR only after CI is
  green and the lockfile diff is reviewed; security updates are grouped by
  dependency type and ecosystem, majors are separate PRs, and there is no
  auto-merge.
- Dependabot version updates: review changelogs and lockfile diff; majors
  individually; no auto-merge; merge only after CI green. Weekly cadence and
  cooldown apply as configured above.

## Control PR evidence

Control branches are `roadmap/14-2-control-1` (CodeQL sink),
`roadmap/14-2-control-2` (known vulnerable dependency) and
`roadmap/14-2-control-3` (unpinned action + `pull_request_target`). Each is
opened against `main` from this roadmap branch, observed, closed unmerged with
a comment, and its branch is left in place. None is merged.

| Control | Change | Expected detection | Observed result |
|---|---|---|---|
| `roadmap/14-2-control-1` (PR #43, head `4afe8fc`, opened `03:10:27Z`) | throwaway `roadmap-14-2-control-sink.js` with reflected/command sink | CodeQL alerts appear; alert API captures them; `CodeQL` check fails | Run `50574160456` completed success at `03:12:29Z` (CodeQL job `156052642323`, 1m51s); `CodeQL` check failed. Five alerts on `roadmap-14-2-control-sink.js`: #1 `js/code-injection` error (security severity critical), #2 `js/path-injection` error (high), #3/#4 `js/missing-rate-limiting` warning (high), #5 `js/command-line-injection` error (critical). PR closed unmerged at `03:13:40Z`; alerts left open on the throwaway file, not dismissed. Evidence: `control-1-pr43-alerts.json`. |
| `roadmap/14-2-control-2` (PR #44, head `ecac1c6`, opened `03:11:30Z`) | runtime `lodash@4.17.20` (GHSA-35jh-r3h4-6jhm, high, CVE-2021-23337, affected `<4.17.21`) | Dependency Review fails on the high advisory; job summary captured | Run `50574254789` failed in 7s at `03:11:45Z` with `##[error]Forbidden - ...dependency-review#get-a-diff...`; **the action never reached the dependency diff**, so advisory detection was not exercised (same dependency-graph blocker as PR #42). CI cancelled. PR closed unmerged at `03:13:43Z`. Evidence: `control-2-dep-review.log`. |
| `roadmap/14-2-control-3` (PR #45, head `8ed3040`, opened `03:12:02Z`) | new `.github/workflows/control-unpinned.yml` with `pull_request_target`, unpinned `actions/checkout@v7`, no version comment, no `persist-credentials: false` | `fast` guard fails on the workflow test | CI run `50574303734` cancelled after `fast` job `156053096378` failed at `03:12:46Z`. `not ok 1 - Actions hardening guard: every workflow under .github/workflows passes` reported `[pull-request-target]`, `[uses-unpinned]` (`actions/checkout@v7`), `[uses-version-comment]` and `[checkout-persist-credentials]` on `control-unpinned.yml`. The positive-control test passed (`ok 2`); guards 17/18, docs 3/3. PR closed unmerged at `03:13:45Z`. Evidence: `control-3-fast-job.log`. |

All three control PRs were closed with comments recording the observed result;
branches `roadmap/14-2-control-1/2/3` were left in place, and none was merged.
Control-1's alerts are intentionally on throwaway control code, not product
findings, and are not dismissed.

## Cloud run evidence

Main PR #42: branch `roadmap/14-2-security-tooling`, head
`cab15ccd72a50f5d8391e9631f6fa8c2440a8910`, base `main`
`292cafea6cf1f14f4b0596e91f44879fa07b47fa`, merge commit
`aec9859be6943644d26afee438596321b7decd6e`, created `03:07:56Z`.
Saved raw evidence: `/home/arman/kossher/ci-evidence/pr42-cloud-evidence-2026-12-20.txt`,
job logs `pr42-*-job.log`, `pr42-electron-rerun-job.log`, and CodeQL evidence
above.

**CI run `50573937562`** (`github-workflow` `CI` attempt 1; `pull_request`):

| job | attempt 1 | attempt 2 after rerun |
|---|---|---|
| `fast` | pass, 34s (job `156051937770`) | unchanged pass |
| `server` | pass, 10m56s (job `156051937623`): 1599 tests, 1586 pass, 0 fail, 13 todo; blackout 10/10 | unchanged pass |
| `browser (1/4)` | pass, 8m0s (job `156051938766`): 76/76 | unchanged pass |
| `browser (2/4)` | pass, 3m47s (job `156051937814`): 31 pass, 1 skip, 1 todo of 33 | unchanged pass |
| `browser (3/4)` | pass, 8m3s (job `156051937771`): 60/60 | unchanged pass |
| `browser (4/4)` | pass, 6m28s (job `156051937777`): 31/31 | unchanged pass |
| `electron` | **fail**, 4m27s (job `156051937822`) | **pass**, 4m34s (job `156055261661`) |
| `CI` aggregate | fail, 3s (job `156055105357`) because `electron` failed | **pass**, 5s (job `156056632105`) |

Run attempt 2 concluded **success** at `2026-12-20T03:24:58Z`;
`gh pr checks 42` reports `CI` pass, `electron` pass, `fast`/`server`/all four
`browser` jobs pass, plus `CodeQL` pass and `CodeQL (javascript-typescript)`
pass. `Dependency Review` remains red with the classified 403 blocker above
(outside the `CI` aggregate gate).

**CodeQL run `50573937614`** passed (1m26s); 0 alerts, 103 rules, analysis
`2445344376`; see `docs/CODEQL_TRIAGE_2026-12.md`.
**Dependency Review run `50573937639`** failed in 7s with the 403 dependency
graph blocker; classified **BLOCKED / not verified** above.

**Classification of the attempt-1 `electron` failure (2026-12-20):**
attempt 1's unit tests passed 191/191 and e2e passed 112/114 with 2 skipped and
0 failed. The SPKI-pinning step failed one check of 92:
`bundled valid cert: pinned key accepted` — the app refused the supplied
correct pin with the CA-trusted refusal (`This server’s certificate is already
trusted by a public CA, so a fingerprint is not needed...`), reporting
`PIN_NOT_NEEDED`; all later pinning cases (expired/not-yet-valid/wrong
address, wrong key, self-signed refusal, CA-trusted controls) passed. Raw
evidence: `/home/arman/kossher/ci-evidence/pr42-electron-job.log`,
`/home/arman/kossher/ci-evidence/pr42-electron-job-summary.json` and the
`ci-logs-electron` artifact (copied to `/tmp/wire14b-electron-artifact/`).
PR #42 changes only security-tooling workflows, docs and
`tests/ci-workflow-guard.test.mjs`; it touches no Electron product code,
pinning harness or existing test. The security-relevant assertion failed on
a refusal of the supplied pin, not on a pin being accepted; the later
CA-trusted `pin not needed` cases (including `pin not needed: no pin stored`)
passed in the same run, though the failed case's post-refusal assertions were
not reached. The failure did not reproduce: the human rerun
(`gh run rerun 50573937562 --failed`, started `03:19:46Z`) passed job
`156055261661` in 4m34s with unit 191/191, e2e 112/114 (2 skipped), pinning
94/94, and 0 leftover Electron processes by both process checks. No test was
edited, skipped or retried automatically; this transient red stays in the run
history and is recorded here as an unexplained fail-closed Electron
verification/timing flake, not a security finding. Evidence:
`pr42-electron-rerun-job.log`.

## Follow-ups (not done in 14.2)

- Enable the manual settings above; they are disabled today.
- `zizmor` and `shellcheck` are not installed; no claim is made that they ran.
  Add them later without making them silent bypasses.
- Remove the `overrides.ws` pin in a separate PR after 2026-12-23.
- Re-vendoring `public/js/vendor/socket.io-client.js` should also update the
  stale `engine.io-client` version statement in `THIRD_PARTY_NOTICES.md`; see
  the reconciliation in `docs/DEPENDENCY_POLICY.md`.
- Root packages with missing license metadata and two dev-only `SEE LICENSE`
  packages are recorded in `docs/DEPENDENCY_POLICY.md`; the action does not fail
  on missing metadata, so review those updates manually.
- Decide whether to require `CodeQL` / `Dependency Review` in branch protection
  after triage; keep `CI` required.
