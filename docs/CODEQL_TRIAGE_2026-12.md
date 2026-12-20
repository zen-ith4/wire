# CodeQL alert triage — December 2026 (roadmap 14.2)

Status: **PENDING-FIRST-RUN** (written 2026-12-20 before the first CodeQL
cloud run). This document is the review record for **every** CodeQL alert
attached to the 14.2 pull request. It is replaced with the actual alert list
before the PR is reported complete.

- Workflow: `.github/workflows/codeql.yml` (advanced setup, CodeQL
  `javascript-typescript`, `build-mode: none`, `queries: security-extended`).
- Scope: the pull request's merge commit, upload ref `refs/pull/<PR>/merge`.
- No finding is fixed or dismissed by this PR. No inline suppression, query
  filter, `paths-ignore` or config exclusion is used anywhere.
- Rules for records and dismissals are in `docs/SECURITY_TOOLING.md`; for
  medium-or-higher true positives, file/line/exploit details are withheld from
  this committed document and PR text and reported privately to the owner.

## Evidence query

```bash
gh api 'repos/zen-ith4/wire/code-scanning/alerts?ref=refs/pull/<PR>/merge&per_page=100'
gh pr checks <PR>
```

The exact PR number and alerts are filled in after the first run.

## Alerts

Alert count: **PENDING-FIRST-RUN**.

| Alert # | Rule ID | Severity | Area | Classification | Proposed action | Detail published here |
|---|---|---|---|---|---|---|
| — | PENDING-FIRST-RUN | — | — | — | — | — |

## Controls and follow-ups

- The throwaway control branch `roadmap/14-2-control-1` deliberately plants a
  tainted sink and confirms CodeQL produces an alert; that control alert is
  recorded in `docs/SECURITY_TOOLING.md`, not as a product finding here.
- No alert is dismissed in this PR. After review, any dismissal must be done
  by a repository administrator/maintainer with write access, using GitHub's
  dismiss action with a recorded reason; true-positive medium+ findings are
  fixed in a separate PR rather than dismissed.
