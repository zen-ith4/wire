# Forward Attachments — Final Report

Branch: `feat/forward-attachments` (from `apple` at `d04daa0`). All commits
local only; nothing pushed. R7 work on `apple` (`8558f30` R7.1, `77758d8`
R7.2, `e0960f3` R7.3, `047c91a` R7.4, `d04daa0` R7.5) was completed first;
R7.6 (wrappers) is environment-blocked (no Electron scaffold, no real
phone) and R7.7 was already done (`3002d6e`).

## Task A — Forward attachments (commit `41cc133`)

Status: **done**.

- `public/js/chat/forward-attachment.js` (new): `describeForwardableAttachment`
  gates what may forward (DM `attachment_e2ee` rows and staged group
  attachments only; unreadable/undecryptable refused); `downloadSourceAttachment`
  decrypts the source once; `forwardAttachmentToTarget` re-uploads per
  target through `prepareDmAttachmentUpload` / `prepareGroupAttachmentUpload`
  (fresh key per recipient, caption carries the `FORWARD_MARKER` prefix;
  an empty caption forwards as the marker alone). Per-target failures skip
  only that target; `AbortSignal` cancels in-flight uploads.
- `public/js/chat/forward.js`: attachment path in the picker; self-thread
  stays excluded (picker already filters self). Forward button now appears
  for attachments and is hidden for polls.
- `public/js/chat/group-attachments.js`: `getStagedGroupAttachment` getter.
- Tests: `tests/forward-attachment.test.mjs` (4/4) and
  `tests/ui/forward-attachments.playwright.mjs` (image-dm, file-group,
  text-group, over-limit, poll-hidden — 5/5 in the Task C UI run).
- Docs: `docs/SECURITY_CLAIMS.md`, `docs/XSS_SINK_INVENTORY.md`,
  `docs/MANUAL_TEST_CHECKLIST.md` updated; `npm run test:docs` 3/3.

## Task B — Mirrored forward icon (commit `d0c1be7`)

Status: **done**.

- `public/js/icons.js`: `ICONS.forward` = reply SVG flipped horizontally
  (polyline `15 17 20 12 15 7`, path `M4 18v-2a4 4 0 0 1 4-4h12`), same
  size/stroke, class `wire-icon-mirror`.
- Used for the forward buttons in `thread.js` and `dm.js` and the picker
  header in `forward.js`; toolbar order already matched
  Reply/Forward/React/Copy/Delete in both renderers.
- `tests/icons-forward.test.mjs` (3/3); sw-manifest regenerated.

## Task C — Final full test run

Environment: `CHROMIUM_DIR=/tmp/browser-check` (freshly installed
`playwright-core` + `@sparticuz/chromium` + `puppeteer-core`) for
`npm test`; `PW_USE_BUNDLED=1` with Playwright's bundled Chromium
**153.0.8010.12** for the UI suite — no system-browser fallback was used
(`chromium.launch()` with no `executablePath`; `~/.cache/ms-playwright`).
A first run was interrupted by a system restart; everything was re-run
from scratch after the restart and produced identical results.

### Totals

| Suite | Tests | Pass | Fail | Skipped | Todo |
|---|---:|---:|---:|---:|---:|
| `npm test` | 2354 | 2305 | 34 | 1 | 14 |
| `npm run test:docs` | 3 | 3 | 0 | 0 | 0 |
| UI Playwright (35 files) | — | 15 files pass | 20 files fail | — | — |

UI files passing (15): a11y-and-security, composer-send-flow,
composer-spam, create-dialog, disappearing-messages, forward-attachments,
group-invites, group-list, group-mentions, groups-ui, link-previews, nav,
polls, rtl-direction, files-viewer.

Nothing is called green: both `npm test` and the UI suite fail, and the
failures below are classified individually. The 42-failure first run and the
34-failure second run differ only in browser-heavy files (acceptance-xss-sweep,
dm-csp-handlers) that flipped between runs; every failure in the second
run was re-run alone and reproduced identically, except
`tests/dm-v2-wire-browser-paths.test.mjs` whose re-run was still in
progress when the system shut down (it failed identically in the
pre-restart re-run: 11 pass / 2 fail).

### Failure classification

Baseline reference: `docs/TEST_BASELINE_2026-12.md` (Dec 8, older tree):
5 known failures — 2× `csp-handlers-enforced-browser`, 2×
`dm-audio-attachment-browser`, 1× `dm-key-trust-account-switch-browser`.
Of these, only the two CSP ones reproduce; the audio and K4(ii) failures
do **not** reproduce in either run.

| Failure | Classification | Evidence |
|---|---|---|
| CSP_ENFORCE=true/false (csp-handlers-enforced-browser) | known baseline | same 2 failures as baseline; 0 pass / 2 fail alone |
| blocks, chat-expiry, chat-forward, chat-saved-messages, chat-thread, clock-guard, invites, css-logical-direction, dm-blob-url-cleanup | NEW (pre-existing at HEAD, deterministic) | each fails identically alone; chat-* are stale `mock.module` mocks (missing `closeEmojiPicker` / `getGroupIdentity` exports); clock-guard flags new raw-clock reads in groupInvites/groupJoinRequests tables; not caused by Task A/B |
| dm-unencrypted-browser (g–k), dm-v2-wire-browser-paths (e3/e4/k), group-attachment-browser, group-attachment-forget, group-hardening-f9, group-search, import-graph-auth, invites-ui-browser, peer-trust, remote-two-origin-groups-drive, xss-sink-guard | NEW (pre-existing at HEAD, deterministic) | identical alone; xss-sink-guard is `electron-client/` tree drift; group-search F9-a/flag-OFF are pre-existing feature-state failures |
| acceptance-xss-sweep-browser (9) | flaky | failed in first `npm test` run, passed in second; "Node is detached from document" |
| dm-csp-handlers-enforced-browser (2) | flaky | failed in first run, passed in second and alone (2/2) |
| UI files (20) | deterministic in this environment, cause unverified | identical pass/fail counts across two independent full runs and alone re-runs (e.g. dm-chat 4/14 both times, settings-appearance 1/11 both times); timeouts on waitForSelector/locator.click, most consistent with the bundled Chromium 153 harness rather than product regressions; no parent-commit baseline was run to attribute them |

### What could not be verified

- R7.6 wrapper behaviour (no Electron scaffold, no real phone).
- Whether the 20 UI file failures are regressions from R7.1–R7.5 or
  Task A/B: no parent-commit baseline was run for the UI suite (the
  `npm test` failures were attributed — see below).

### Addendum (after restart): parent-commit attribution

The deterministic `npm test` failures were re-run on the parent commit
`d04daa0` in a worktree. Every one reproduces there identically
(blocks 7/1, chat-* 0/1, clock-guard 0/1, css-logical-direction 0/1,
credentials/invites 18/1, csp-handlers 0/2, dm-unencrypted 9/5,
group-search 1/2, F9 2/1, import-graph-auth 3/1, peer-trust 34/1,
remote-two-origin-groups-drive 4/1, xss-sink-guard 2/2), so none of
them is a Task A/B regression. Two apparent differences were
environment artifacts, not code:

- `tests/groups/group-attachment-browser.test.mjs` test 5 failed on
  HEAD only because the repo's local `.env` sets
  `GROUP_ATTACHMENTS_UI_ENABLED=true`; the server reported the flag on.
- `tests/invites-ui-browser.test.mjs` Connect card failed on HEAD only
  because a leftover `tls/cert.pem` in the checkout made
  `detectTlsMode()` report self-signed mode, and
  `/api/admin/connect` then 400s on http origins.

Both are fixed by harness isolation in commit `3c1bab1` (`serverEnv`
forces `GROUP_ATTACHMENTS_UI_ENABLED=false` and a throwaway
`WIRE_TLS_DIR`; `extraEnv` still overrides). With the fix, both files
pass on HEAD (5/5 and 15/15) with the local `.env`/`tls/` in place.
`tests/dm-v2-wire-browser-paths.test.mjs` solo re-run on HEAD: 11/2
(e4, k deterministic; a third failure in one run did not reproduce).

### Verification addendum: UI suite parent-commit attribution

All 20 failing UI files were re-run on HEAD and on parent commit
`d04daa0` (isolated worktree, `node_modules` symlinked, same
`CHROMIUM_DIR=/usr/lib/node_modules/playwright PW_USE_BUNDLED=1`
environment; HEAD runs included the `3c1bab1` harness fix). Step-level
results are identical between the two checkouts for every file (the
only textual difference is an embedded JWT timestamp in one
settings-security failure message). All 20 are therefore
**pre-existing**, not regressions from R7.1–R7.5 or Tasks A/B:

| File | HEAD | Parent (d04daa0) |
|---|---:|---:|
| admin | 3 pass / 8 fail | 3 pass / 8 fail |
| attachment-cache | 1 / 2 | 1 / 2 |
| auth | 10 / 1 | 10 / 1 |
| bubbles | 7 / 4 | 7 / 4 |
| composer-and-realtime | 10 / 2 | 10 / 2 |
| dm-chat | 4 / 14 | 4 / 14 |
| dm-list | 5 / 6 | 5 / 6 |
| files-browse | 9 / 2 | 9 / 2 |
| files-sharing | 4 / 6 | 4 / 6 |
| files-upload-download | 10 / 1 | 10 / 1 |
| image-viewer | fatal (line 178) | fatal (line 178) |
| layout-matrix | 4 / 4 | 4 / 4 |
| members-dialog | 6 / 2 | 6 / 2 |
| message-actions | 4 / 4 | 4 / 4 |
| saved-messages | 1 / 3 | 1 / 3 |
| settings-appearance | 1 / 11 | 1 / 11 |
| settings-notifications-sounds | 1 / 4 | 1 / 4 |
| settings-profile-account | 1 / 8 | 1 / 8 |
| settings-security | 2 / 4 | 2 / 4 |
| text-card-expand | 3 / 1 | 3 / 1 |

### Verification addendum: dm-v2-wire-browser-paths e4 and k

- Full-file run on HEAD: 10 pass / 3 fail (e3, e4, k). Full-file run on
  parent `d04daa0`: 10 pass / 3 fail (e3, e4, k) — identical.
- Solo run (`--test-name-pattern="e4\.|k\. a held"`) on HEAD: 2/2 pass.
  Solo run on parent: 2/2 pass.
- Conclusion: e4 and k (and e3) are **pre-existing, order-dependent
  test-harness interference** — they pass in isolation and fail only
  within the full-file sequence on both checkouts. Not regressions.

## Default decisions taken

1. Polls are not forwardable; the Forward button is hidden on poll rows.
2. Forward text only for text forwards; the preview marker is stripped.
3. Forwarded copies never inherit the source timer.
4. Saved-messages self-thread can be forwarded out but is not a forward
   target.
5. Unreadable/undecryptable attachments and placeholder rows get no
   Forward button.
6. Per-target failures skip that target with a per-target error and
   continue with the others.
7. If the caption cannot carry the marker, fall back to an empty caption
   plus the marker prefix handled by `forward-marker.js`.
