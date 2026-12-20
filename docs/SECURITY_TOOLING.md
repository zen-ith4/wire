# Security tooling (roadmap 14.2)

Status: **2026-12-20**. This document records what roadmap 14.2 adds for
repository security tooling, what each capability requires in repository
settings, and what is actually verified versus still awaiting a cloud run or a
manual setting. It is not a claim that a disabled setting is active.

Constraints kept in this change: no product code, crypto, protocol, AAD or
schema change; no edits to existing tests; no secrets; no `pull_request_target`;
no suppression/ignore/path filters; no auto-merge; no repository settings
changed through the API (read-only GETs only). Branch protection and settings
remain manual owner actions.

## Files added or changed

| Path | Change | Purpose |
|---|---|---|
| `.github/workflows/codeql.yml` | new | CodeQL advanced setup for `javascript-typescript` |
| `.github/workflows/dependency-review.yml` | new | Dependency Review on pull requests |
| `.github/dependabot.yml` | new | Weekly version and security update configuration |
| `tests/ci-workflow-guard.test.mjs` | new | Static Actions-hardening guard with positive controls |
| `.github/workflows/ci.yml` | modified | `fast` guard list now includes the workflow guard test; no job logic changed |
| `docs/DEPENDENCY_POLICY.md` | new | AGPL-3.0-only license policy, derivation and allow-list reasons |
| `docs/CODEQL_TRIAGE_2026-12.md` | new | Every CodeQL alert from the first run, classified |
| `docs/SECURITY_TOOLING.md` | new | This verification record and manual settings runbook |
| `SECURITY.md` | new | Private vulnerability reporting instructions and supported versions |
| `docs/CI.md` | modified | Points at 14.2 tooling and the updated `fast` guard list |
| `docs/facts.json` | modified | Locks pinned SHAs, CodeQL schedule and Dependency Review constants to code |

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
| CodeQL code scanning (advanced setup) | `.github/workflows/codeql.yml` | Actions enabled; CodeQL default setup must be off (`GET code-scanning/default-setup` = `not-configured`). No GitHub Advanced Security licence is needed for a public repository. | First PR run of `CodeQL (javascript-typescript)`; `gh pr checks`; `gh api repos/zen-ith4/wire/code-scanning/alerts?ref=refs/pull/<N>/merge&per_page=100`; every alert listed in `docs/CODEQL_TRIAGE_2026-12.md`. | **PENDING-FIRST-RUN** |
| Dependency Review | `.github/workflows/dependency-review.yml` | **Dependency graph must be enabled.** No direct setting field was exposed: `GET dependency-graph/sbom` = 404, `GET dependency-graph/compare/main...main` = 403, GraphQL `dependencyGraphManifests.totalCount` = 0 at `02:57Z`; this indicates it is disabled or unpopulated and needs manual confirmation. Also `pull_request` workflow access. | First PR run; `gh pr checks`; job summary; control PR `roadmap/14-2-control-2` adding a known high-severity vulnerable dependency. | **PENDING-FIRST-RUN / setting unverified** |
| Dependabot version updates | `.github/dependabot.yml` | Config is read from the **default branch** (`main`), so it cannot run from an unmerged PR branch. Actions enabled. No auto-merge. | Local YAML parse and semantic key review against the official options reference; after merge, first scheduled check at Monday 2026-12-21 03:30 UTC, or earlier via the Dependabot page; inspect PRs for labels, commit prefixes, groups and limits. | **CONFIG REVIEWED; NOT VERIFIED LIVE** |
| Dependabot security updates | `.github/dependabot.yml` (`applies-to: security-updates` groups) | Dependabot alerts + Dependabot security updates + Dependency graph must be enabled. Current: `GET vulnerability-alerts` = 404 "Vulnerability alerts are disabled"; `GET automated-security-fixes` = `{enabled:false}`; `GET -/wire` `security_and_analysis.dependabot_security_updates.status` = `disabled`. | Enable the settings below; after a vulnerability affects a default-branch dependency, verify the Dependabot alert and security-update PR. Not testable by a PR-only change. `package.json` `overrides.ws` blocks updates for `ws` until removed after 2026-12-23. | **NOT VERIFIED YET — setting disabled** |
| Actions hardening guard | `tests/ci-workflow-guard.test.mjs`, `.github/workflows/ci.yml` | None beyond the `fast` job running. | `node --test tests/ci-workflow-guard.test.mjs` → 2/2 pass; `actionlint` 1.7.12 on all three workflows → exit 0; cloud `fast` job evidence below. | **VERIFIED locally; cloud fast PENDING** |
| Secret scanning | no repository file (GitHub setting only); `ci-workflow-guard` forbids secrets in workflows | Current: `secret_scanning.status` = `disabled`; `GET secret-scanning/alerts` = 404 "Secret scanning is disabled on this repository." Enable under Settings → Security and quality → Advanced Security → Secret Protection. | After enabling: Settings state/API reports `enabled` and alerts endpoint returns HTTP 200 with no alerts; do not commit a test secret. | **NOT VERIFIED YET — setting disabled** |
| Push protection | no repository file (GitHub setting only) | Current: `secret_scanning_push_protection.status` = `disabled`. Requires Secret scanning/Secret Protection; then enable Push protection on the same settings page. | After enabling: `GET repos/zen-ith4/wire` reports `secret_scanning_push_protection.status = enabled`; do not push a test secret to verify (read-only state check). | **NOT VERIFIED YET — setting disabled** |
| Private vulnerability reporting | `SECURITY.md` | Current: `GET private-vulnerability-reporting` = `{enabled:false}`. Enable under Settings → Security and quality → Advanced Security → Private vulnerability reporting. | After enabling: GET reports `{enabled:true}`; the repository Security tab shows **Report a vulnerability**; no fake report is submitted. | **NOT VERIFIED YET — setting disabled** |
| Pinned action provenance | all three workflow files | None. | `git ls-remote` against every upstream tag; all six `uses:` match today's tag commit (details below; output saved at `/home/arman/kossher/ci-evidence/action-pins-2026-12-20.txt`). | **VERIFIED 2026-12-20T02:53:55Z** |
| License allow list and full-tree derivation | `.github/workflows/dependency-review.yml`, `docs/DEPENDENCY_POLICY.md` | Dependency graph for the live action. | Derivation from both lockfiles and installed metadata: union of allowed SPDX tokens is exactly the 13 allow-list entries; four missing metadata fields and two `SEE LICENSE` values recorded in the policy (`/home/arman/kossher/ci-evidence/license-derivation-2026-12-20.txt`). | **VERIFIED statically; live enforcement PENDING** |
| Existing workflow audit | `.github/workflows/*.yml`, `docs/ci/linux-tests.yml` (inactive) | None. | Guard + actionlint + manual review below. `zizmor` is not installed, so it was not run. | **VERIFIED with stated tool gap** |
| Auto-merge / token baseline | no change | Current: `allow_auto_merge=false`, `delete_branch_on_merge=false`, default workflow permissions `read`, `can_approve_pull_request_reviews=false`. | Read-only GET; manual owner checks below. No auto-merge workflow or action exists. | **VERIFIED current state; keep manually** |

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
| Dependency graph | not directly exposed; `dependency-graph/sbom` 404, `dependency-graph/compare/main...main` 403, GraphQL `dependencyGraphManifests.totalCount=0` at 02:57Z |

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
   Dependency Review.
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

Limits of the guard: it is an indentation-aware plain-text scanner, not a
general YAML/AST validator; it does not inspect `.github/dependabot.yml` or
`docs/ci/linux-tests.yml`; it intentionally does not forbid harmless contexts
(`matrix.*`). `actionlint` 1.7.12 was run separately on all three active
workflows and exited 0. `zizmor` is not installed in this environment, so no
`zizmor` run or claim is made; adding it is a follow-up. `shellcheck` and
`yamllint` are not installed either; actionlint still parses all workflows and
checks workflow syntax/expressions.

| Workflow file | Triggers | Permissions | Pinned `uses:` | Secrets | Untrusted `run:` input | Timeout / checkout | Guard + actionlint |
|---|---|---|---|---|---|---|---|
| `ci.yml` (existing) | `pull_request`, `push`, `workflow_dispatch` | top-level `contents: read`; no job grants | checkout v7.0.1, setup-node v7.2.0, upload-artifact v7.0.2 | none | none; values reach scripts via env/shell | every job timeout; checkout `persist-credentials: false` | pass / pass |
| `codeql.yml` (new) | `pull_request`, `push`, schedule, `workflow_dispatch` | top-level `contents: read`; job adds `security-events: write` only | checkout v7.0.1; CodeQL init/analyze v4.39.7 | none | no `run:` steps | job 45 min; checkout `persist-credentials: false` | pass / pass |
| `dependency-review.yml` (new) | `pull_request` only | top-level `contents: read`; no job grants | checkout v7.0.1; dependency-review v5.0.1 | none | no `run:` steps | job 15 min; checkout `persist-credentials: false` | pass / pass |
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
the three workflows is listed; each SHA matches the resolved tag (`^{}`
dereferences annotated tags):

| Action | Version | Pinned SHA | `ls-remote` result |
|---|---|---|---|
| `actions/checkout` (ci, codeql, dependency-review) | v7.0.1 | `3d3c42e5aac5ba805825da76410c181273ba90b1` | en-dash lightweight `refs/tags/v7.0.1` = `3d3c42e5aac5ba805825da76410c181273ba90b1` |
| `actions/setup-node` (ci) | v7.2.0 | `8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce` | `refs/tags/v7.2.0` = `8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce` |
| `actions/upload-artifact` (ci) | v7.0.2 | `cf430e030ddbb5b0abf93d22962f4752f3646cd9` | `refs/tags/v7.0.2` = `cf430e030ddbb5b0abf93d22962f4752f3646cd9` |
| `github/codeql-action/init` (codeql) | v4.39.7 | `536ab0cf61cdc964bbc218ac93b5274e7c297b2c` | annotated tag: `refs/tags/v4.39.7` = `faf3e3d1797bc5b1e86869552ce4a683cbc8d678`; dereferenced `refs/tags/v4.39.7^{}` = `536ab0cf61cdc964bbc218ac93b5274e7c297b2c` |
| `github/codeql-action/analyze` (codeql) | v4.39.7 | `536ab0cf61cdc964bbc218ac93b5274e7c297b2c` | same annotated tag dereference |
| `actions/dependency-review-action` (dependency-review) | v5.0.1 | `bbc44d14a204704ccc493733616cd1e93a0321ec` | `refs/tags/v5.0.1` = `bbc44d14a204704ccc493733616cd1e93a0321ec` |

Update procedure: resolve the upstream tag with the command above (dereference
annotated tags), replace the SHA and trailing version comment together, then
run the guard, actionlint and `npm run test:docs`. `docs/facts.json` locks all
six pinned SHAs to the workflow files so stale documentation fails the docs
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
| `roadmap/14-2-control-1` | throwaway reflected/command sink | CodeQL alert appears; alert API/annotations captured | PENDING-CONTROL-1 |
| `roadmap/14-2-control-2` | add dependency with known high-severity advisory | Dependency Review fails; job summary captured | PENDING-CONTROL-2 |
| `roadmap/14-2-control-3` | workflow with unpinned `uses:` and `pull_request_target` | `fast` guard fails on the workflow test | PENDING-CONTROL-3 |

## Cloud run evidence

Main PR: **PENDING-FIRST-RUN**. Cloud checks on this PR (CI jobs, CodeQL,
Dependency Review) and the classification of any red result are recorded in
this section after the first run.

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
