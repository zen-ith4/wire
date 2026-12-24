# FINDINGS — Groups UI test suite (tests/ui/)

Real bugs / a11y gaps / spec deviations discovered while writing the Groups UI tests.
The failing test that reproduces each finding is kept (not weakened); see the test file
named in each entry.

## Summary

| ID | Area | File / step | Severity | Status |
|----|------|-------------|----------|--------|
| `[NAV]` | Desktop sidebar keyboard access | `nav.playwright.mjs` / `keyboard` | medium | **fixed 2026-12-07** |
| `[CREATE]` | Partial member-add toast is invisible | `create-dialog.playwright.mjs` / `failure-members` | medium | **fixed 2026-12-07** |
| `[A11Y]` | Group rows are `option`s without a listbox | `a11y-and-security.playwright.mjs` / `roles` | low–medium | **fixed 2026-12-07** |
| `[DM-A11Y]` | DM conversation list has no listbox/option semantics or keyboard access | `dm-list.playwright.mjs` / `list-aria`, `list-keyboard` | low–medium | **fixed 2026-12-07** |
| `[AUTH-1]` | 2FA login inside the resend cooldown returns 500 instead of 429 | `settings-security.playwright.mjs` / `login-cooldown-500` | low | **needs decision** |
| `[APPEARANCE-1]` | Fresh profile defaults ambient glow to level 0 instead of `DEFAULT_AMBIENT_LEVEL` (3) | `settings-appearance.playwright.mjs` / `ambient-default` | low | **fixed 2026-12-07** |

The other six groups files (`group-list`, `members-dialog`, `bubbles`,
`message-actions`, `composer-and-realtime`, `layout-matrix`) had no findings.
All three groups findings are fixed; `run-all.mjs` treats any failing step as
an unexpected failure except for the ones listed in `KNOWN_FINDINGS`.
The rest-of-the-UI suite (files 8–12 of `tests/ui/run-all.mjs` above, i.e.
files 1–12 of the whole-app suite) produced three findings: `[DM-A11Y]` and
`[APPEARANCE-1]` (both now fixed), `[AUTH-1]` (needs decision — server auth
logic, failing test kept as a known finding). Every other failure encountered
while writing the suite was a test-side bug, fixed in the test files.

## [NAV] Desktop sidebar nav links are not keyboard-focusable

- **File:** `tests/ui/nav.playwright.mjs` (step `keyboard`)
- **Severity:** medium (accessibility)
- **Steps to reproduce:**
  1. Sign in as any user with `groups_enabled` true.
  2. At a desktop viewport (≥900px), the left sidebar renders `.nav-link` items
     (Files / Messages / Groups / Settings).
  3. In the page, run:
     `document.querySelector('#nav-links .nav-link[data-view="groups"]').focus()`
     and check `document.activeElement`.
- **Expected:** the Groups nav link receives focus (`document.activeElement` is the link),
  so keyboard users can move through the sidebar with Tab.
- **Actual:** the link does **not** receive focus. The sidebar items are plain
  `<div class="nav-link">` elements with no `tabindex`, so they are not focusable.
  By contrast the phone bottom bar uses `<button class="bottom-nav-item">` and **is**
  focusable and Tabs in the correct order (Files → Messages → Groups → Settings).
- **Impact:** keyboard-only / screen-reader users cannot navigate the desktop sidebar
  (including the Groups tab) with the Tab key. The phone bottom bar is unaffected.
- **Note:** pre-existing and not specific to Groups — all four sidebar links are
  affected, not just Groups. The phone bottom bar (the Groups tab there) is fine.
- **Fixed 2026-12-07:** sidebar items in `public/js/core/app.js` now get
  `role="link"` and `tabindex="0"`, and a keydown handler runs the same
  `navigate(item.view)` for Enter and Space as the existing click handler.
  `public/css/layout/sidebar.css` adds a visible `.nav-link:focus-visible`
  outline. Only the desktop sidebar changed; the phone bottom bar markup and
  behaviour are untouched. `nav.playwright.mjs` is 5/5 green (the `keyboard`
  step now also checks link semantics, tab order, Enter/Space activation, the
  single active link and the focus-visible rule) and
  `mobile-groups-tab-browser.test.mjs` is 4/4 green.

## [CREATE] Partial member-add failure toast disappears with the create dialog

- **File:** `tests/ui/create-dialog.playwright.mjs` (step `failure-members`)
- **Severity:** medium (error feedback is effectively invisible)
- **Steps to reproduce:**
  1. Sign in as Alice; have Bob registered and signed in once (keys exist).
  2. Make `POST /api/groups/:id/members` fail (e.g. Playwright route → 500
     `{ "error": "Could not add this member" }`).
  3. Open **New group**, name it, select Bob, click **Create**.
  4. The group is created and opens; the member add fails.
- **Expected:** the partial-failure toast (“Couldn't add 1 person”) remains on
  screen for its normal ~3 s so the user notices that the member was not added.
- **Actual:** `showToast()` parents the toast inside the topmost open `<dialog>`
  (`public/js/core/utils.js`, host selection), then the create handler calls
  `close()` immediately after showing it (`public/js/chat/group.js`, around the
  create flow). Closing/removing the dialog removes the toast with it. A
  MutationObserver shows the toast is inserted, but it is gone ~200 ms later; by
  the time the new group is visible there is no toast.
- **Impact:** users never see that adding the selected people failed and may
  believe they are in a group with members who were never added.
- **Note:** the same parenting pattern exists for other dialogs that show a toast
  and then close in the same handler; the create dialog is the reproduced case.
- **Verdict (2026-12-07):** app bug, not a wrong test expectation. The test asserts
  only that the toast outlives the dialog; it does not expect the dialog to stay
  open or the group to be rolled back, which matches the design (the group is
  created and opened even when some member adds fail).
- **Fixed 2026-12-07:** in the create handler in `public/js/chat/group.js`,
  `close()` now runs before `showToast(...)`. `showToast()` parents the toast into
  the topmost `dialog[open]`, so closing first makes the toast attach to
  `document.body` and survive the dialog removal. `create-dialog.playwright.mjs`
  is 11/11 green, including `failure-members`.

## [A11Y] Group conversation rows use `role="option"` without an owning listbox

- **File:** `tests/ui/a11y-and-security.playwright.mjs` (step `roles`)
- **Severity:** low–medium (accessibility; selection state is not announced as a list)
- **Steps to reproduce:**
  1. Sign in and open **Groups** so the conversation list is populated.
  2. Inspect `#group-list` and its rows:
     `document.getElementById('group-list').getAttribute('role')` → `null`;
     each `.group-row` has `role="option"`, `tabindex="0"` and `aria-selected`.
- **Expected:** the element that owns the rows exposes `role="listbox"` (with an
  accessible name), so `role="option"` + `aria-selected` are valid and assistive
  tech announces the list and the current group as a selection. A listbox pattern
  would also provide arrow-key option navigation.
- **Actual:** the rows declare option semantics but `#group-list` is a plain
  `<div class="dm-conv-list">` with no role, name or selection keyboard handling.
  Per ARIA, `option` must be owned by a `listbox` (or `group` inside one), so the
  role is invalid in context and the active-group state may be ignored/misreported.
- **Impact:** screen-reader and keyboard users lose the grouping and selected-state
  semantics the markup is trying to express. Mouse and Enter/Space activation still
  work (covered by the `keyboard` step).
- **Note:** the DM conversation list has the worse variant (no option semantics at
  all), but this finding is scoped to the Groups UI. No arrow-key navigation is
  implemented for the option rows either.
- **Fixed 2026-12-07:** `public/js/chat/group.js` now sets `role="listbox"` and
  `aria-label="Groups"` on `#group-list` only while option rows are rendered;
  `paintGroupList()` removes both in the empty, no-match and load-error states
  (which contain text/buttons, not options). The shell markup carries no role.
  The picker lists already had `role="listbox"`; no other group list uses option
  semantics. `a11y-and-security.playwright.mjs` is 9/9 green, including the new
  `list-semantics` step (rows → listbox; zero groups → none; forced load failure
  → none; rows restored → listbox again).

## [DM-A11Y] DM conversation list has no listbox/option semantics or keyboard access

- **File:** `tests/ui/dm-list.playwright.mjs` (steps `list-aria`, `list-keyboard`)
- **Severity:** low–medium (accessibility; the list is unreachable by keyboard and
  unlabelled to assistive tech)
- **Steps to reproduce:**
  1. Sign in, have one peer send you a DM, open **Messages**.
  2. Inspect the conversation list container and a row:
     `document.getElementById('dm-conv-list').getAttribute('role')` → `null`;
     `document.querySelector('#dm-conv-list .dm-conv').getAttribute('role')` → `null`,
     `.tabIndex` → `-1`, `.getAttribute('aria-selected')` → `null`.
  3. Tab through the Messages view: no conversation row ever receives focus, and
     ArrowDown/Enter do nothing.
- **Expected:** the conversation list follows the same ARIA pattern the Groups
  list uses (`public/js/chat/group.js` `paintGroupList()`): `#group-list` gets
  `role="listbox"` + `aria-label` while option rows exist (and the role is
  removed for the empty / no-match / error states, which hold text rather than
  options), and each row is `role="option" tabindex="0" aria-selected="…"` with
  Enter/Space keydown handlers and arrow-key navigation.
- **Actual:** `#dm-conv-list` (`public/js/chat/dm.js` `paintConvRows()`, ~line
  1091) is a plain `<div>` with no `role` and no `aria-label`, and its
  `.dm-conv` rows are plain `<div>`s with no `role`, no `tabindex`, no
  `aria-selected`. `#dm-conv-list` has a click handler only — no keydown
  handler — so the rows are not reachable by Tab and cannot be opened with
  Enter/Space. The empty ("No conversations yet…"), no-match ("No conversations
  found") and error ("Failed to load") states are correctly *not* a listbox, so
  only the populated state is affected.
- **Impact:** keyboard-only users cannot navigate or open DM conversations from
  the list at all; screen readers announce a plain `<div>` of `<div>`s with no
  list semantics and no selected/active state. Mouse/touch users are unaffected.
- **Scope note:** the DM *picker* list (`#dm-picker-list`, opened via the
  new-chat button) already implements the pattern correctly (`role="listbox"` +
  `aria-label="People"`, rows `role="option" tabindex="0" aria-selected`, and
  `handleDmPickerListKeydown` for arrows/Enter/Escape). So the fix is local to
  `paintConvRows()` / the conversation-list click handler in `dm.js`, mirroring
  `paintGroupList()` in `group.js`.
- **Kept failing:** `list-aria` asserts the container is `role="listbox"` with an
  `aria-label` and rows are `role="option" tabindex="0" aria-selected`;
  `list-keyboard` asserts a row receives keyboard focus. Both fail until the
  list is upgraded to the group-list pattern.
- **Verdict: (A) real app bug — FIXED 2026-12-07.** The group list already
  implemented the pattern; the DM conversation list never did.
- **Fix:** `public/js/chat/dm.js` — `paintConvRows()` now sets
  `role="listbox"` + `aria-label="Conversations"` on `#dm-conv-list` only
  while option rows are rendered (empty / no-match states hold text, not
  options, and drop both attributes; the `loadDmConversations()` catch does the
  same for the "Failed to load" state). Rows get `role="option" tabindex="0"
  aria-selected`, and a delegated `keydown` on the list opens a row on
  Enter/Space (mirrors the group-list row handler and the DM picker, which
  already had the pattern). The DM view has no other role-less lists: the
  picker (`#dm-picker-list`) was already correct, and the message list is not
  listbox semantics in any view.
- **Verified:** `dm-list` 11/11 (including `list-aria`, `list-keyboard`);
  `dm-chat`, `a11y-and-security` and `group-list` re-run clean (no selector or
  behaviour regressions from the new attributes).

## [AUTH-1] 2FA login inside the resend cooldown returns 500 instead of 429

- **File:** `tests/ui/settings-security.playwright.mjs` (step
  `login-cooldown-500`)
- **Severity:** low (user-facing 500 on an expected rate-limit; no data impact)
- **Where:** `controllers/auth.controller.js` `login()` (≈ line 93) calls
  `authenticateUser()` **without a try/catch**. For 2FA-enabled accounts it
  calls `createAndSendTwoFactorCode()` (`services/email2fa.service.js`),
  which throws `Error('Please wait before requesting another code')` with
  `error.code = 'RESEND_COOLDOWN'` when a code row younger than 60s exists.
  The thrown error has no `statusCode`/`status`, so the global
  `middleware/errorHandler.js` maps it to **500 "Internal server error"**.
  The resend endpoint (`POST /api/settings/2fa/email/enable`, and the
  resend routes at auth.controller.js:265/470) maps the same error code to a
  friendly **429** — the login handler simply lacks the mapping.
- **Steps to reproduce:**
  1. Sign in with email 2FA enabled; log in once (a challenge email is sent,
     challenge row created).
  2. Log in again with valid credentials within 60 seconds (e.g. double-click
     the sign-in button, or close and reopen the login screen).
  3. Observe the API response: `POST /api/auth/login` →
     `500 { "error": "Internal server error" }`.
- **Expected:** `429` with the friendly rate-limit message the resend routes
  already return ("Please wait before requesting another code"), or at least a
  mapped 4xx — not a 500 server error.
- **Impact:** a user who double-clicks sign-in (or retries right after the 2FA
  screen appeared) sees a generic server error instead of "please wait".
- **Kept failing:** `login-cooldown-500` reproduces it via the API (third
  login within the cooldown, after the Back-button context left one
  unconsumed challenge) and asserts 429 + the friendly message. It fails
  with `got 500 {"error":"Internal server error"}` until `login()` maps
  `RESEND_COOLDOWN` like the resend routes do.
- **Verdict: (A) real bug — NEEDS DECISION, not fixed.** The fix touches
  `controllers/auth.controller.js` `login()` (server auth/rate-limit logic,
  security-sensitive), so per the fix policy it was left untouched; the
  failing test stays in place and stays listed in `run-all.mjs`
  `KNOWN_FINDINGS`.
- **Proposed fix (~6 lines in `login()`):** wrap the `authenticateUser()`
  call in `try/catch`; on `err.code === 'RESEND_COOLDOWN'` respond
  `res.status(429).json({ error: 'Please wait before requesting another
  code' })` (the exact message + status the resend routes already use at
  auth.controller.js:265); re-throw every other error. Alternatively map the
  code centrally in `middleware/errorHandler.js` if other thrown errors want
  the same treatment.

## [APPEARANCE-1] Fresh profile defaults the ambient glow to level 0, not 3

- **File:** `tests/ui/settings-appearance.playwright.mjs` (step
  `ambient-default`)
- **Severity:** low (cosmetic default; all controls still work)
- **Where:** `public/js/settings/theme.js` `getCurrentAmbientLevel()`
  (≈ line 199):

  ```js
  const raw = Number(safeGetStorage(AMBIENT_STORAGE_KEY)); // null → 0
  return Number.isInteger(raw) && raw >= 0 && raw < AMBIENT_LEVELS.length
      ? raw
      : DEFAULT_AMBIENT_LEVEL;   // ← unreachable for a fresh profile
  ```

  `safeGetStorage` returns `null` when `wire-ambient-level` is unset, and
  `Number(null) === 0` passes the `isInteger && 0 <= n < length` check, so
  the `DEFAULT_AMBIENT_LEVEL` (= 3) fallback is dead code for a first run.
- **Reproduce:** fresh account (no stored `wire-ambient-level`), open
  Settings → Appearance. The "Background intensity" row shows **level 1
  (index 0)** selected — the faintest glow — instead of the intended default
  level 4 (index 3, `DEFAULT_AMBIENT_LEVEL`). `localStorage` stays `null`
  until the user clicks any level.
- **Inconsistency:** Settings → Appearance → "Reset all appearance settings"
  calls `applyAmbientLevel(DEFAULT_AMBIENT_LEVEL)` (3), so reset-all and a
  fresh profile disagree; the constant's own name says the default is 3.
- **Kept failing:** `ambient-default` asserts a fresh profile renders level 3
  as selected; it fails with "got level 0" until `getCurrentAmbientLevel()`
  handles `null`/`NaN` (e.g. `Number.isNaN(raw) || raw < 0 || raw >=
  AMBIENT_LEVELS.length → DEFAULT_AMBIENT_LEVEL`). The sibling `ambient` step
  (clicking persists + selects) passes, isolating the defect to the default.
- **Verdict: (A) real bug — FIXED 2026-12-07.** Small client-side fix, no
  server/auth surface touched.
- **Fix:** `public/js/settings/theme.js` `getCurrentAmbientLevel()` — the
  stored value is now read as a string first: `null`/`''` (unset) return
  `DEFAULT_AMBIENT_LEVEL` before the numeric range check, so `Number(null)
  === 0` can no longer slip through as level 0. A stored but unparsable or
  out-of-range value still falls back to the default. `applyAmbientLevel()`
  (validates + persists) and every call site are unchanged; only a fresh
  profile's default moved 0 → 3, which is what `DEFAULT_AMBIENT_LEVEL` and
  reset-all already assumed.
- **Verified:** `ambient-default` now passes; full `settings-appearance`
  12/12.
