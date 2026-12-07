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

The other six files (`group-list`, `members-dialog`, `bubbles`,
`message-actions`, `composer-and-realtime`, `layout-matrix`) had no findings.
All three findings are fixed; `run-all.mjs` now treats any failing step as an
unexpected failure.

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
