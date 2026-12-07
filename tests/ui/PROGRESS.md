# PROGRESS — Groups UI test suite (tests/ui/)

One entry per file, appended after each file is finished and run.

## tests/ui/nav.playwright.mjs

- **Covers:** Groups UI navigation.
  - Sidebar (desktop) order Files → Messages → Groups → Settings and bottom-bar (phone)
    order left-to-right, at 320 / 390 / 768 / 1280 px (nav swaps at the CSS `max-width:900px`
    breakpoint, so 768 px renders the phone bar).
  - Groups OFF (separate server, `GROUPS_ENABLED=false`): 3 items, no Groups link/tab,
    `POST /api/groups` returns 404.
  - Active state: clicking/tapping a tab moves the `.active` class, swaps the view, and
    sets the `#groups` hash.
  - Labels not truncated, every nav item inside the viewport, no horizontal scroll.
  - Keyboard focus order: bottom-bar buttons Tab in DOM order; sidebar link focusability.
  - Final step: zero CSP violations, no empty `style=""` attributes in the group UI.
- **Result:** 4 passed (order, off, active, csp), 1 failed (keyboard).
- **Known findings:**
  - `keyboard` — desktop sidebar `.nav-link` elements are not keyboard-focusable
    (plain `<div>`s, no `tabindex`). See `FINDINGS.md` → `[NAV]`.

## tests/ui/_helpers.mjs

- **Covers:** shared bootstrap (in-process app, browser launch, signIn, registerUser,
  shot, send, openGroupsTab, openGroupByName, noHScroll, step, CSP checks).
  Extracted from `tests/ui/groups-ui.playwright.mjs`; not a test itself.
- **Additions during group-list:** REST setup helpers (`tokenFromPage`,
  `createGroupViaApi`, `refreshGroupList`); `assertNoEmptyStyleAttrsInGroupUI`
  now reports the offending element; `shot()` uses `caret: 'initial'` because
  Playwright's default caret hiding left a bare `style=""` on the search input.

## tests/ui/group-list.playwright.mjs

- **Covers:** the Groups conversation list.
  - `loading` — "Loading…" + spinner while `/api/groups` is held open by a route gate.
  - `empty` — "No groups yet", subtitle, and a "New group" CTA that opens/closes the
    create dialog.
  - `error` — a failed `/api/groups` shows "Couldn’t load groups" + "Try again"; the
    retry recovers to the empty state once the request can succeed.
  - `filter` — case-insensitive search filters rows; no match shows "No matches" and
    quotes the query; clearing restores all rows.
  - `active` — opened row is `.active` / `aria-selected=true` (exactly one); click,
    Enter and Space all open the focused row.
  - `preview` — row shows "You: …" after sending, then updates live to "bob: …" and
    shows a time when a second real member sends (E2EE via the composer + KDM).
  - `scroll` — 35+ groups make `#group-list` scroll vertically; last row reachable;
    no sideways scroll.
  - `unicode` — 100-char name ellipsized (`text-overflow:ellipsis`, `nowrap`); RTL,
    CJK, emoji and accented names render intact; previews carry `dir=auto`.
  - `hostile` — `<img onerror>`, `"><script>` and quote/tag names render as escaped
    text; no img/script/b injected and no handler ran.
  - `csp` — zero CSP violations and no empty `style=""` in the group UI.
- **Result:** 10/10 passed.
- **Notes:** group creation for bulk/edge-case names uses REST; messages always go
  through the real composer. Steps are ordered — `active`/`preview` reuse groups from
  `filter`, so run them together when using `STEPS=`.

## tests/ui/create-dialog.playwright.mjs

- **Covers:** the **New group** dialog.
  - `validation` — empty and whitespace-only names rejected (error, `.has-error`,
    dialog stays open); 100-char `maxlength` holds while typing and the counter
    reaches `100/100`; a real name clears the error.
  - `picker` — rows for bob/carol/dave; search narrows and shows “No matches”;
    row click adds a chip, chip click removes it, count/`aria-selected` update;
    multi-select, and Space/Enter toggle a focused row.
  - `keyboard` — Tab order name → search → rows → Cancel → Create; Escape closes.
  - `close` — Cancel, Escape and a backdrop click each close the dialog.
  - `enter` — Enter in the name field creates exactly one group and opens it.
  - `zero` — creating with 0 selected members works (member bar shows 1 member).
  - `double` — two real clicks on Create create exactly one group.
  - `failure-create` — a 500 from `POST /api/groups` keeps the dialog and the
    typed name, shows an error toast and re-enables Create; retry succeeds.
  - `failure-members` — a member-add 500 must show the partial-failure toast.
  - `phone` — at 390x844 and 320x568 the dialog is a full-width bottom sheet
    (rounded top, docked bottom) with both action buttons inside the viewport and
    no page/panel horizontal overflow.
  - `csp` — zero CSP violations, no empty `style=""` in the group UI/dialog.
- **Result:** 10 passed, 1 failed (`failure-members`).
- **Known findings:**
  - `failure-members` — the “Couldn't add 1 person” toast is inserted, then removed
    when the create dialog closes in the same handler, so the user never sees it.
    See `FINDINGS.md` → `[CREATE]`.
- **Notes:** `_helpers.mjs` gained `ensureGroupsList`, `openCreateGroupDialog`,
  `closeDialog`, `listGroupsViaApi` (reused by later dialog/layout/a11y files).

## tests/ui/members-dialog.playwright.mjs

- **Covers:** the group **settings / members** dialog.
  - `owner` — four rows with correct roles and the “you” tag; the owner has no
    Remove button; Remove → Cancel keeps the member; Remove → confirm removes him
    and the member bar drops to 3.
  - `add` — existing members are excluded from the picker (“No matches”); add one
    person, then three (“Add 3 people”, “3 selected”); the roster and member bar
    update to 7.
  - `admin` — a promoted admin sees the Add section and Remove buttons, but not
    on the owner; Add is disabled until someone is picked.
  - `member` — a plain member sees no Add section and no Remove buttons, but can
    leave.
  - `leave` — confirm Cancel keeps the settings dialog; confirming closes the
    dialog, returns to the list and removes the group from the member’s list and
    from the REST list, while other groups remain.
  - `failures` — remove and add API 500s each show their own error toast and change
    nothing in the roster.
  - `scroll` — a 54-member group at 320x568: all rows listed, only the owner has
    “you”, “Everyone is already here”, Add hidden, the list scrolls and the last
    member is reachable; the dialog fits with no horizontal overflow.
  - `csp` — zero CSP violations for alice/bob/carol, no empty `style=""` in the
    group UI/dialog.
- **Result:** 8/8 passed (twice); `STEPS=owner,add,failures,scroll` also passes.
- **Notes:** `_helpers.mjs` gained `resetRegisterRateLimit`, `listUsersViaApi`,
  `addGroupMembersViaApi`, `promoteGroupAdminViaApi`; `openGroupsTab` now uses the
  phone bottom bar when the desktop sidebar is hidden. 50 bulk users are seeded
  via REST (registration limiter cleared between sign-ups); all membership actions
  under test go through the real dialog. `admin` must precede `leave` when using
  `STEPS` (leave removes Carol from `Core group`).

## tests/ui/bubbles.playwright.mjs

- **Covers:** group message bubbles, with real E2EE messages from two browsers.
  - `empty` — a group with no messages shows “No messages yet” / “Say hello 👋”,
    no rows and no date divider.
  - `own` — own bubbles carry `.own`, lay out from the right, show avatar/sender/
    time, `dir=auto`; the time text/title match the browser locale; one date
    separator with `role=separator`, a locale date label, and it precedes the
    first message.
  - `other` — the peer’s message is incoming for Alice (left, `bob`, colour class)
    and own for Bob; Alice’s messages render as incoming with sender `alice` on
    Bob’s page.
  - `grouping` — consecutive own and incoming messages join (`joined-prev`/`next`,
    hidden avatar + meta on the successor); a message from the other member breaks
    both runs.
  - `links` — http(s) text becomes one `.chat-link` with the exact href,
    `target=_blank`, `noopener`; trailing punctuation stays outside the link.
  - `hostile` — `<img onerror>` / `javascript:` render as literal text, create no
    elements and execute nothing.
  - `unicode` — RTL + CJK + emoji + newline survive; `dir=auto`; `white-space`
    is `pre-wrap`.
  - `long` — a 300-char unbroken word wraps inside the bubble (no bubble or page
    horizontal scroll, fits the column); all bubbles stay in send order and the
    newest is scrolled into view.
  - `reload` — after a real reload + unlock, history decrypts and repaints in the
    same order with the same own/incoming split and grouping; one divider, no
    “Waiting for encryption key” placeholders.
  - `phone` — at 390x844 and 320x568 every bubble stays inside the message
    column, neither the list nor the page scrolls sideways, and both sides render.
  - `csp` — zero CSP violations for alice/bob, no empty `style=""` in group UI.
- **Result:** 11/11 passed (twice); `STEPS=empty,own,csp` also passes.
- **Notes:** `_helpers.mjs` gained `reloadAndUnlock` (a reload lands on the
  password unlock screen because the identity key is memory-only). Steps are
  ordered and share the `Bubbles` group; `grouping`/`long`/`reload`/`phone` need
  the earlier send steps when using `STEPS`.

## tests/ui/message-actions.playwright.mjs

- **Covers:** the per-message action bar — desktop right-click opens it, a touch
  tap reveals it, and both close on Escape / an outside click; focusing a button
  reveals it for keyboard users.
  - `reveal` — right-click opens exactly one bar (Reply/React/Copy/Delete, all
    visible and clickable); Escape and an outside click close it; focusing a
    (normally hidden) button shows it for keyboard users.
  - `reply` — Reply fills the composer preview with the sender + text; Cancel
    clears it; sending renders a verified quote (name, text, `data-msg-id` link)
    that clears the preview; clicking the quote pulses the original.
  - `react` — React opens the emoji picker; 👍 adds a pill (own, count 1, title
    alice), reaches Bob live as not-own, and toggling it removes the row on both
    sides.
  - `copy` — Copy writes only the plain message text to the clipboard and shows
    the success toast (intercepts both the Clipboard-API and `execCommand` paths).
  - `delete-member` — a plain member sees no Delete on the owner's message but can
    delete their own; confirm Cancel keeps it, confirm removes it live on the
    owner's page.
  - `delete-owner` — the owner can delete another member's message; it disappears
    on both pages.
  - `phone` — at 390x844 and 320x568 touch: tap reveals the bar beside the bubble,
    a second tap hides it, and the bar stays inside the viewport/list with no
    horizontal overflow.
  - `csp` — zero CSP violations for alice/bob, no empty `style=""` in the group UI.
- **Result:** 8/8 passed (three full runs); `STEPS=react,phone,csp` also passes.
- **Notes:** Alice is desktop (right-click), Bob is a real touch context (390x844,
  `hasTouch`) so the tap path is exercised; steps share the `Actions` group.
  Two test-side fixes made during development: the reply preview text must be
  trimmed (it carries surrounding whitespace), and the emoji picker is never
  removed from the DOM — only its `.active` class is dropped, so the close
  assertion checks for the lost class rather than element removal.

## tests/ui/composer-and-realtime.playwright.mjs

- **Covers:** group composer input paths plus live socket behaviour, with real E2EE
  messages sent from one browser and observed in a second one.
  - `send-button` — Send posts the text, clears the textarea, collapses its height
    and removes the empty state.
  - `enter` — a plain physical Enter sends (no newline left behind, field cleared).
  - `shift-enter` — Shift+Enter inserts a newline and never sends; a two-line
    message sends intact and renders with `white-space:pre-wrap`.
  - `trim-empty` — surrounding whitespace is trimmed in the bubble; Enter on an
    empty field and Send on whitespace-only text add no row, keep the text and make
    zero `POST …/messages` requests.
  - `autogrow` — a 14-line draft grows to the 140px clamp and scrolls internally
    (`overflow-y:auto`); sending collapses it back below 80px with hidden overflow.
  - `typing` — typing announces live (`alice is typing…`), auto-hides after the
    sender's silence, and the sender never sees their own indicator; both
    directions covered.
  - `live-message` — a peer message arrives on the open thread without a reload.
  - `live-reaction` — Bob's 👍 arrives live on Alice's open thread (count 1, title
    names bob).
  - `live-delete` — a message deleted by its author disappears from both open
    threads live.
  - `reconnect` — the socket is disconnected client-side, a peer message is sent
    while it is down (asserted absent), then reconnect resync pulls it in exactly
    once on both pages.
  - `phone` — at 390x844 and 320x568 the composer area, textarea, Send and Emoji
    buttons all stay inside the viewport, there is no horizontal overflow, and
    Send works from the phone layout.
  - `csp` — zero CSP violations for alice/bob, no empty `style=""` in group UI.
- **Result:** 12/12 passed (two full runs); `STEPS=typing,reconnect,phone,csp`
  also passes.
- **Notes:** no app changes and no new findings. The planned “100-char message
  cap” does not exist (no `maxlength` client-side, and the server rejects only
  envelopes over 90,000 chars), so the suite exercises the real trim/empty and
  auto-grow behaviour instead. The reconnect step imports `/js/core/socket.js`
  and calls `getSocket().disconnect()` / `.connect()`; `socket.disconnect()`
  disables Socket.IO's automatic reconnection, so the manual `connect()` exercises
  the app's real `connect` handler and `syncSince()` resync. Run note: this
  environment's `/tmp/opencode/browser-check` was empty, so the run used
  `CHROMIUM_DIR=/usr/lib/node_modules/playwright PW_USE_BUNDLED=1`.

## tests/ui/layout-matrix.playwright.mjs

- **Covers:** the Groups UI across viewports and both layout breakpoints.
  - `breakpoints` — 1280/1101/1100/901/900/768/761/760/390/320: nav owner
    (sidebar ↔ bottom bar at 900), pane mode (two-pane ↔ single-pane overlay at
    760), group-list width (348 above 1100, 280 from 761–1100, full below), the
    FAB's 18px inset and clearances, content ending exactly at the bottom bar,
    and no page/content horizontal overflow.
  - `panes-desktop` — 1280/900/761 list + thread side by side, Back hidden, the
    thread taking the remaining width and full content height; at 760 the same
    open thread becomes a full-content absolute overlay with Back visible and
    painted above the list.
  - `panes-phone` — 390 and 320: the list is the full-width landing layer,
    opening a row covers it with a full-content thread, the composer fits, and
    Back restores the full-width list.
  - `dialogs` — the create dialog is a centred card at 761 (narrower than the
    viewport, all corners rounded, no handle) and a full-width bottom sheet at
    760/320 (18px top corners, square bottom corners, 38x4 grab handle, docked
    bottom, ≤92% height, both actions inside, no horizontal overflow).
  - `long-name` — a 100-char group name stays in the DOM, renders with
    `text-overflow:ellipsis`/`nowrap`/`hidden`, needs ellipsis at ≤900, and never
    pushes the Back/Settings controls outside the header at 320/390/900/1280.
  - `landscape` — 1000x481 keeps the desktop sidebar (wider than 900 and taller
    than 480); 1000x480 gets the phone bottom bar via the short-landscape height
    rule even though it is wider than 900, still lays out two panes, and keeps a
    usable scrolling message list plus an in-content composer.
  - `csp` — zero CSP violations and no empty `style=""` in the group UI.
- **Result:** 7/7 passed (two full runs); `STEPS=panes-phone,dialogs,long-name,landscape,csp`
  also passes.
- **Notes:** no app changes and no new findings. Bob signs in once before being
  added to the `Matrix` group: adding a registered-but-never-signed-in user
  (no identity keys) makes the owner's first send hang/fail, which is why every
  suite signs members in before adding them. The matrix blurs text-entry focus
  before measuring because `html.kb-open` (set while the composer/name input is
  focused) intentionally hides the bottom bar, and `waitMode` waits for
  `viewport-fix.js` to refresh `--vh` after a resize so app-height measurements
  are not taken against the previous viewport. Back's computed display at ≤760
  is `flex` (an equal-specificity button rule wins over the responsive
  `inline-flex`), so the tests assert visible (`!== none`) rather than the exact
  keyword.

## tests/ui/a11y-and-security.playwright.mjs

- **Covers:** accessibility and security of the Groups UI.
  - `roles` — every list row is `role="option"`, `tabindex="0"`, with a boolean
    `aria-selected`, a non-empty accessible name, and exactly one selected row
    matching the open group; asserts the owning `#group-list` exposes
    `role="listbox"` (**fails — see FINDINGS [A11Y]**).
  - `keyboard` — focusing a row and pressing Enter opens it and moves
    `aria-selected`; Space does the same on another row and deselects the
    previous one.
  - `dialog-focus` — the create dialog is labelled, starts focused in
    `#new-group-name`, re-focuses/marks the field and shows a `role="alert"`
    message on an empty submit; the settings dialog is labelled, starts inside,
    keeps background controls inert (a background FAB cannot take focus), survives
    real Tab presses, closes on Escape and restores focus to the opener button.
  - `names` — every visible button/input/textarea in the thread has an accessible
    name (aria-label/title/placeholder/text); the FAB keeps label/title and toggles
    `aria-haspopup`/`aria-expanded` when its menu opens and Escape-closes.
  - `xss` — a group named `<img src=x onerror=…>` renders as literal text in the
    list and header with no element/handler; a message containing img/script
    markup renders literally in the bubble, the list preview, and runs no globals.
  - `authz` — unauthenticated listing/roster are 401; a non-member cannot list,
    read the roster, read ciphertext, or post (403); a group the user is not in
    does not appear in their list; `/messages/recent` is 426 with a missing or
    stale `X-Wire-Group-Proto` and 200 for a member with v2.
  - `e2ee` — captures the real compose POST: the body contains no plaintext and
    `content` parses to a `v:2` `AES-GCM` envelope with `senderKeyId`, `counter`,
    `iv`, `ciphertext`, `sig`; the server relay returns the same ciphertext and
    never the plaintext.
  - `csp` — fetches `/` and asserts the **enforced** `Content-Security-Policy`
    header (not report-only) keeps `default-src 'self'`, `script-src 'self'`,
    `object-src 'none'`, `base-uri 'self'`, `frame-ancestors 'none'`, and has no
    `unsafe-inline`/`unsafe-eval`; then zero violation events/console problems, no
    empty `style=""`, no inline handlers and no script elements in the group UI.
- **Result:** 7/8 passed (two full runs); `roles` fails by design and is the
  documented **[A11Y]** finding. `STEPS=keyboard,names,xss,csp` also passes.
- **Notes:** `_helpers.startRealApp()` now mounts the app's real `middleware/csp.js`
  **by default** (pass `{ csp: false }` to opt out), so every file in the suite
  runs the browser under the shipped enforced policy. Before this, no file mounted
  it and the "zero CSP violations" steps could not actually be violated. The full
  run after flipping the default stayed at 77 pass / 3 documented findings / 0
  regressions, so the group flows are CSP-clean. `shots/a11y-thread.png` is the
  reference shot.

## tests/ui/run-all.mjs

- **What it is:** the suite runner. It spawns each of the nine files in plan order
  as its own process (fresh browser, in-process server and temp DB each), streams
  the child's `[pw]` output, enforces a per-file timeout, and prints a summary.
- **Usage:** `CHROMIUM_DIR=... PW_USE_BUNDLED=1 node --env-file=tests/test.env tests/ui/run-all.mjs`
- **Options:** `ONLY=nav,bubbles` filters by filename; `STEPS=a,b` is forwarded to
  every file; `TIMEOUT_MS` (default 240000); `STRICT=1` makes the documented
  findings count as failures too.
- **Classification:** a file that exits non-zero is only accepted when its failed
  step names are a subset of the recorded finding for that file
  (`nav` → `keyboard`, `create-dialog` → `failure-members`,
  `a11y-and-security` → `roles`). Any other failed step, crash, timeout or fatal
  error is a regression and exits 1. If a documented step starts passing, the
  summary reports the file as `pass-fixed` so FINDINGS can be updated.
- **Full run (enforced CSP):** 9/9 files completed, **77 steps passed, 3 failed
  (all documented), 0 regressions**, in ~2.5 minutes total.
  `ONLY=nav`, `ONLY=nav STEPS=csp`, and `ONLY=nav STRICT=1` (exit 1) were also
  checked.

## Final summary — Groups UI suite

| # | File | Steps | Result |
|---|------|-------|--------|
| 1 | `nav.playwright.mjs` | order, off, active, keyboard, csp | 4 pass + **[NAV]** |
| 2 | `group-list.playwright.mjs` | loading, empty, error, filter, active, preview, scroll, unicode, hostile, csp | 10 pass |
| 3 | `create-dialog.playwright.mjs` | validation, picker, keyboard, close, enter, zero, double, failure-create, failure-members, phone, csp | 10 pass + **[CREATE]** |
| 4 | `members-dialog.playwright.mjs` | owner, add, admin, member, leave, failures, scroll, csp | 8 pass |
| 5 | `bubbles.playwright.mjs` | empty, own, other, grouping, links, hostile, unicode, long, reload, phone, csp | 11 pass |
| 6 | `message-actions.playwright.mjs` | reveal, reply, react, copy, delete-member, delete-owner, phone, csp | 8 pass |
| 7 | `composer-and-realtime.playwright.mjs` | send-button, enter, shift-enter, trim-empty, autogrow, typing, live-message, live-reaction, live-delete, reconnect, phone, csp | 12 pass |
| 8 | `layout-matrix.playwright.mjs` | breakpoints, panes-desktop, panes-phone, dialogs, long-name, landscape, csp | 7 pass |
| 9 | `a11y-and-security.playwright.mjs` | roles, keyboard, dialog-focus, names, xss, authz, e2ee, csp | 7 pass + **[A11Y]** |

- **Totals:** 77 passing steps, 3 intentionally failing steps, each
  corresponding to a documented finding in `FINDINGS.md`; no app code was
  changed.
- **Known findings:** `[NAV]` desktop sidebar is not keyboard-focusable
  (`nav`/`keyboard`); `[CREATE]` partial member-add toast is removed with the
  create dialog (`create-dialog`/`failure-members`); `[A11Y]` group rows use
  `role="option"` without an owning listbox (`a11y-and-security`/`roles`).
- **CSP:** every file now uses `startRealApp()`'s enforced-CSP default and ends
  with zero violations and no empty `style=""` in the group UI.
- **Not included:** `tests/ui/groups-ui.playwright.mjs` predates this suite and
  has its own harness; `run-all.mjs` runs only the nine files above.
