# Test Triage Report — regressions vs baseline `3af02b7`

Date: 2026-12-21. Branch `feat/forward-attachments` (HEAD `4c592da`).
Verification only: no product code was modified, no test was edited,
skipped, or deleted, nothing was pushed. Baseline = `3af02b7`
(5 known failures per `docs/TEST_BASELINE_2026-12.md`: 2×
`csp-handlers-enforced-browser`, 2× `dm-audio-attachment-browser`
(codec gap), 1× `dm-key-trust-account-switch-browser` K4(ii)).

Method: every currently failing file was re-run on HEAD and in an
isolated worktree at `3af02b7` (`npm ci`, own `node_modules`, same
harness env: `CHROMIUM_DIR=/tmp/browser-check`, Node v22.23.2).
New-since-baseline clusters were bisected with `git bisect run`
(one file per predicate, background jobs). Where a file did not
exist at `3af02b7` the baseline status is **N/A (test added later)**;
first-bad was still bisected from the commit that added the test.

## Clusters

### 1. Stale module mocks (SyntaxError at import)

| File | First error | First bad commit |
|---|---|---|
| `tests/chat-expiry.test.mjs` | `../ui/emoji-picker.js does not provide export 'closeEmojiPicker'` | `047c91a` (R7.4) |
| `tests/chat-saved-messages.test.mjs` | same | `047c91a` (R7.4) |
| `tests/dm-blob-url-cleanup.test.mjs` | same | `047c91a` (R7.4) |
| `tests/chat-forward.test.mjs` | `./group-message-crypto.js does not provide export 'getGroupIdentity'` | `41cc133` (Task A, forward attachments) |
| `tests/chat-thread.test.mjs` | `./auth.js does not provide export 'getToken'` | `3cd94d4` (R6.6 step 2/3, link previews) |

Root cause: R7.4 added a `closeEmojiPicker` import to `shortcuts.js`;
Task A pulled `attachment-crypto.js` (which imports `getGroupIdentity`)
into `forward.js`; R6.6 made `link-preview.js` import `core/api.js`
(which imports `getToken`). The tests mock the dependency modules
with incomplete `namedExports`. Baseline: files did not exist / mocks
were complete when the tests were added (all pass at the adding
commit and at `first-bad^`).
Proposed fix (not applied): add the missing export to each test's
mock (one line per mock).

### 2. Guard tests flagging new product code

| File | First error | First bad commit |
|---|---|---|
| `tests/clock-guard.test.mjs` | `CURRENT_TIMESTAMP` in `database/tables/groupInvites.tabels.js`, `groupJoinRequests.tabels.js` | `8bec232` (R6.9 step 1/3) |
| `tests/css-logical-direction.test.mjs` | physical `left`/`right`/`margin-*` in `rtl.css` for `.swipe-reply-indicator--right` | `c99842b` (R5.2) |
| `tests/xss-sink-guard.test.mjs` | `NEW SINK electron-client/public/js/...` (stale mirror) | `c136dc4` (broken at introduction; 1/1 fail there) |

Baseline: `clock-guard` / `css-logical-direction` files did not
exist at `3af02b7`; `xss-sink-guard` was already failing at its own
introduction commit. Proposed fix (not applied): route the two
schema files through `utils/clock.js` (or allowlist with a reason);
convert the `rtl.css` rule to logical properties; regenerate the
XSS inventory and re-sync `electron-client/public` from `public/js`.

### 3. DM v2 removal fallout

| File | First error | First bad commit |
|---|---|---|
| `tests/blocks.test.mjs` | server answers `DM_V2_REJECTED` (400) instead of the block-refusal 404 | `b609a1c` (merge of DM-v3 branch; underlying change `8c05434`, "refuse v2 envelopes on the server") |
| `tests/dm-unencrypted-browser.test.mjs` | timeout waiting for bob to read alice (9 pass / 5 fail) | `3002d6e` (R7.7 socket origin gate) |
| `tests/dm-v2-wire-browser-paths.test.mjs` | timeout waiting for receiver to render v2 message (10/3 in full-file; e3/e4/k pass solo) | `3002d6e` (R7.7 socket origin gate) |
| `tests/groups/group-search.test.mjs` | `no highlight appeared for "needle"` | `b609a1c` (merge; individual merged commits pass — merge tree breaks it) |

Baseline: `dm-unencrypted` 14/0 and `dm-v2` 14/0 at `3af02b7`;
`blocks` and `group-search` did not exist there. The two browser
suites pass at `f676dec` (v2 deletion) and `f676dec^`; the breakage
is the R7.7 accept gate refusing the second origin's handshakes.
Proposed fix (not applied): allowlist the test harness's second
origin in the socket gate, or make the gate test-aware; for
`blocks`, update the test to send a v3 envelope.

### 4. Import-graph / static wiring

| File | First error | First bad commit |
|---|---|---|
| `tests/import-graph-auth.test.mjs` | `auth.js must not load chat module public/js/chat/group-attachments-flag.js` | `0863f1e` (group-attachment UI flag) |
| `tests/peer-trust.test.mjs` | `dm.js must still wire: the thread renders the banner` (call is now `renderKeyTrustBanner(peerId, dmActivePeer.username)`) | `8066100` (R6.7 step 2/3) |
| `tests/groups/group-attachment-forget.test.mjs` | `the in-flight slot was released (1 !== 0)` | `70fc91a` (attachment device cache) |

Baseline: `import-graph-auth` 4/0, `peer-trust` 32/0 at `3af02b7`.
Proposed fix (not applied): move the flag read out of `core/auth.js`;
restore the `renderKeyTrustBanner(peerId, username)` call shape (or
update the test's regex); re-check the in-flight slot release in the
attachment-cache path.

### 5. Concurrency / two-origin browser tests

| File | First error | First bad commit |
|---|---|---|
| `tests/groups/group-hardening-f9-web-locks.test.mjs` | `tab1-5 unreadable` | `3b3a5ee` (client spam guard / pending rows) |
| `tests/remote-two-origin-groups-drive.test.mjs` | timeout waiting for group image to decrypt/decode | `66e7172` (merge into apple) |

Baseline: F9 3/0, remote-two-origin 5/0 at `3af02b7`. Proposed fix
(not applied): re-check nonce allocation under the spam guard's
pending-row dedup; investigate the merge's group-media change.

### 6. Pre-existing at baseline

| File | Status |
|---|---|
| `tests/csp-handlers-enforced-browser.test.mjs` | 0/2 at HEAD and at `3af02b7` — matches the 2 baseline failures in `docs/TEST_BASELINE_2026-12.md` |
| `tests/invites-ui-browser.test.mjs`, `tests/groups/group-attachment-browser.test.mjs` | pass on HEAD (5/5, 15/15) after `3c1bab1`; did not exist / passed at baseline |

### 7. UI suite (`tests/ui/*.playwright.mjs`, 20 failing files)

All 20 files fail identically on HEAD and on parent `d04daa0`
(previous verification, step-level diff). They did not exist at
`3af02b7` (the suite was added in `bb92b6b`). Representative
bisect: `settings-appearance` first bad = `82ef959` (R4.1 blocks):
`renderSecurity` signature change breaks the settings render, so
every subtest times out waiting for a settings selector. The
remaining 19 files share the timeout-waiting-for-selector failure
class; they were not individually bisected in this pass. A second
representative, `ui/dm-chat`, was bisected: first bad `3dbae3f`
(R6.5 hostname chips / suspicious-link confirmation).

## Commit `3c1bab1` review (harness isolation)

Confirmed safe. One file, `tests/_acceptance-harness.mjs`, 6
insertions only: `serverEnv` now forces
`GROUP_ATTACHMENTS_UI_ENABLED='false'` and
`WIRE_TLS_DIR=<throwaway temp dir>`. No assertions, no product code,
no test files changed. `extraEnv` still spreads last, so tests that
need the flag on or a real TLS dir can still set them explicitly.
This isolates the harness from the developer's local `.env` /
`tls/cert.pem` — it does not weaken any check.

## Summary table

| Cluster | Files affected | Baseline status | First bad commit |
|---|---|---|---|
| Stale mocks (emoji) | chat-expiry, chat-saved-messages, dm-blob-url-cleanup | N/A (added later) | `047c91a` |
| Stale mocks (forward) | chat-forward | N/A (added later) | `41cc133` |
| Stale mocks (link previews) | chat-thread | N/A (added later) | `3cd94d4` |
| Clock guard | clock-guard | N/A (added later) | `8bec232` |
| CSS logical direction | css-logical-direction | N/A (added later) | `c99842b` |
| XSS sink guard | xss-sink-guard | broken at introduction | `c136dc4` |
| DM v2 / blocks | blocks | N/A (added later) | `b609a1c` |
| Socket origin gate | dm-unencrypted-browser, dm-v2-wire-browser-paths | pass (14/0, 14/0) | `3002d6e` |
| Group search highlight | groups/group-search | N/A (added later) | `b609a1c` |
| Import graph | import-graph-auth | pass (4/0) | `0863f1e` |
| Peer trust wiring | peer-trust | pass (32/0) | `8066100` |
| Attachment forget | groups/group-attachment-forget | N/A (added later) | `70fc91a` |
| F9 web locks | groups/group-hardening-f9-web-locks | pass (3/0) | `3b3a5ee` |
| Two-origin drive | remote-two-origin-groups-drive | pass (5/0) | `66e7172` |
| CSP handlers | csp-handlers-enforced-browser | **pre-existing** (0/2 both) | — |
| UI settings | ui/settings-appearance | N/A (added later) | `82ef959` |
| UI dm-chat | ui/dm-chat | N/A (added later) | `3dbae3f` |
| UI suite (other 18) | 18 `tests/ui/*` files | N/A (added later) | not bisected (see §7) |
