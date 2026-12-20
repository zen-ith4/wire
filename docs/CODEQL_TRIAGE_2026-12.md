# CodeQL alert triage — December 2026 (roadmap 14.2)

Status: **TRIAGED — 0 ALERTS** (2026-12-20; first cloud run completed
`2026-12-20T03:09:33Z`). This document is the review record for **every**
CodeQL alert attached to PR #42's merge commit. The alert list below is the
actual list returned by the GitHub API; there were no alerts to classify.

- Workflow: `.github/workflows/codeql.yml` (advanced setup, CodeQL
  `javascript-typescript`, `build-mode: none`, `queries: security-extended`).
- Scope: the pull request's merge commit `aec9859be6943644d26afee438596321b7decd6e`,
  upload ref `refs/pull/42/merge`.
- No finding is fixed or dismissed by this PR. No inline suppression, query
  filter, `paths-ignore` or config exclusion is used anywhere.
- Rules for records and dismissals are in `docs/SECURITY_TOOLING.md`; for
  medium-or-higher true positives, file/line/exploit details are withheld from
  this committed document and PR text and reported privately to the owner.

## Evidence query

```bash
gh api 'repos/zen-ith4/wire/code-scanning/alerts?ref=refs/pull/42/merge&per_page=100'
gh pr checks 42 --repo zen-ith4/wire
```

Run `50573937614` (`CodeQL`, `pull_request` on head `cab15ccd72a50f5d8391e9631f6fa8c2440a8910`)
completed **success** at `2026-12-20T03:09:33Z`; the
`CodeQL (javascript-typescript)` job `156051937627` took **1m26s** with CodeQL
CLI 2.27.7. The analysis record (`GET /repos/zen-ith4/wire/code-scanning/analyses/2445344376`)
reports analysis ID **2445344376**, `results_count: 0`, `rules_count: 103`,
tool `CodeQL 2.27.7`, commit `aec9859be6943644d26afee438596321b7decd6e`,
ref `refs/pull/42/merge`, workflow `.github/workflows/codeql.yml:analyze`.
The alerts API returned `[]`; the PR check `CodeQL` passed. Full evidence:
`/home/arman/kossher/ci-evidence/codeql-pr42-2026-12-20.txt` and
`codeql-pr42-job.log`.

## Alerts

Alert count: **0** (zero alerts returned by the API; analysis
`results_count: 0`, 103 rules evaluated).

| Alert # | Rule ID | Severity | Area | Classification | Proposed action | Detail published here |
|---|---|---|---|---|---|---|
| — none | — | — | — | — | — | No alert was returned for the PR. |

## Controls and follow-ups

- The throwaway control PR #43 (`roadmap/14-2-control-1`) deliberately planted
  a tainted sink and confirmed CodeQL produces alerts: run `50574160456`
  succeeded (CodeQL job `156052642323`, 1m51s) and produced **5 alerts** on
  `roadmap-14-2-control-sink.js` (three `error` rules and two
  `js/missing-rate-limiting` warnings). The `CodeQL` check failed as expected.
  That control PR was closed unmerged; those control alerts are recorded in
  `docs/SECURITY_TOOLING.md`, not as product findings here. No alert exists on
  PR #42 or on `main` from this roadmap change.
- No alert is dismissed in this PR. After review, any dismissal must be done
  by a repository administrator/maintainer with write access, using GitHub's
  dismiss action with a recorded reason; true-positive medium+ findings are
  fixed in a separate PR rather than dismissed.
