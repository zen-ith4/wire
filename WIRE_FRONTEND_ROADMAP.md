# Wire Frontend Roadmap

Based on `WIRE_FRONTEND_AUDIT.md` (corrected edition), repo `zen-ith4/wire`, branch `apple`, commit `a0cc4ec`.
Finding IDs (F-xxx) refer to that file. Sizes are rough solo-developer estimates: **S** under a day, **M** 2-4 days, **L** 1-2 weeks, **XL** more than 2 weeks. There are deliberately no calendar dates.

## 1. Rules every item must follow (taken from this repo)

1. **No build step, no framework.** New code is ES modules under `public/js/`. Do not grow the six monoliths (`composer.js` 4617, `dm.js` 3560, `theme.js` 3477, `voice-message.js` 2903, `auth.js` 2902, `attachments.js` 2673) or `group.js` (1674): put new features in new modules and import them.
2. **CSP-safe events only.** No inline handlers. Markup carries `data-action="name"`, the owning module calls `registerActions({...})` (`ui/actions.js`).
3. **Every HTML sink is escaped** (`escapeHtml`, existing builders) and listed in `docs/XSS_SINK_INVENTORY.md`. Add a hostile-input test for each new renderer (pattern: `tests/csp-xss-render.test.mjs`).
4. **E2EE shapes the design.** The server holds ciphertext only. Search, forwarding, drafts, formatting, mentions and previews are therefore client-side. Anything stored in plaintext at rest (IndexedDB, localStorage) must be an explicit, documented decision and must be purged on logout (see `tests/c4-logout-purge.test.mjs`).
5. **Docs rule from `CLAUDE.md`:** touching `public/js/crypto/`, `controllers/groups*`, `services/group*` or `middleware/` means `npm run test:docs` plus updating `docs/SECURITY_CLAIMS.md`; every guarantee needs a named test.
6. **Envelope changes need a compatibility plan.** Any new field inside an encrypted message (forward label, mentions, timers, polls) must be safe for older clients, which are stale (README says APK and Electron are not updated).
7. **Definition of done per item:** works on desktop and on a real phone viewport; keyboard reachable; screen-reader label; respects `prefers-reduced-motion`; no horizontal overflow; after M5 also checked in RTL; at least one automated test (browser test in the style of `tests/dm-double-send-browser.test.mjs`, or a unit test); entry added to `docs/MANUAL_TEST_CHECKLIST.md`; `npm test` green (`npm run test:groups` for group work).

## 2. Priority overview

Priority: **P0** do first (it unblocks or de-risks everything), **P1** essential, **P2** valuable, **P3** nice to have, **NP** not planned. "Where": FE frontend only, BE needs backend work.

| ID | Item | Findings | Prio | Size | Where | Depends on |
|---|---|---|---|---|---|---|
| R0.1 | Real-device verification pass (mobile, landscape, RTL text, a11y, contrast, voice) | all "unverified" | P0 | M | QA | none |
| R0.2 | Explain "recipient has no key" instead of generic Send failed | F-001 | P0 | S | FE | none |
| R0.3 | Avatar 404 negative cache | F-005 | P0 | S | FE | none |
| R0.4 | Micro-UX: hide own name above own group bubbles, no Jump-to-latest on empty DM | F-032 | P0 | S | FE | none |
| R0.5 | Retest group send with a real keypress | T-GR-2 | P0 | S | QA | none |
| R0.6 | Remember-me disclosure copy | F-003 | P0 | S | FE | none |
| R1.0 | Extract group settings dialog into its own module | F-013 | P1 | S | FE | none |
| R1.1 | Group rename + avatar | F-013 | P1 | M | FE | R1.0 |
| R1.2 | Promote/demote admin, transfer ownership | F-013 | P1 | M | FE | R1.0 |
| R1.3 | Delete group (owner) | F-013 | P1 | M | FE | R1.0 |
| R2.1 | Group notifications (web/Electron/sound) | F-010 | P1 | M | FE | none |
| R2.2 | Per-conversation mute (local) | F-010 | P1 | M | FE | R2.1 |
| R2.3 | Native push for groups + server-side mute | F-010 | P2 | M | BE+FE | R2.2 |
| R3.1 | Drafts (session memory) | F-015 | P1 | S | FE | none |
| R3.2 | Group thread parity: auto-load-older, Jump to latest | F-031 | P1 | M | FE | none |
| R3.3 | Message forwarding (text) | F-016 | P1 | M | FE | decision D2 |
| R3.4 | In-conversation search over loaded messages | F-014 | P1 | M | FE | R3.2 |
| R4.1 | Block user | F-012 | P1 | L | BE+FE | none |
| R4.2 | Report user (to admin) | F-012 | P2 | L | BE+FE | R4.1, decision D4 |
| R5.1 | CSS to logical properties (151 declarations) | F-017 | P2 | L | FE | none |
| R5.2 | Language switch + `dir`/`lang` handling | F-017, F-027 | P2 | M | FE | R5.1 |
| R5.3 | i18n catalog + string extraction (en, fa) | F-027 | P2 | XL | FE | R5.2 |
| R5.4 | RTL QA + bidi isolation | F-017 | P2 | M | FE | R5.1, R5.2 |
| R6.1 | Message formatting (receive-side, markdown subset) | F-018 | P2 | M | FE | none |
| R6.2 | @mentions (groups) | F-019 | P2 | L | FE (+BE for push) | R2.2, D2 |
| R6.3 | Disappearing messages | F-021 | P2 | XL | BE+FE | design doc |
| R6.4 | Persistent drafts / global search index | F-014, F-015 | P3 | XL | FE | decision D1 |
| R6.5 | Link handling (domain chip + safe-open) | F-020 | P3 | S | FE | none |
| R6.6 | Link previews (opt-in) | F-020 | P3 | L | BE+FE | decision D3 |
| R6.7 | Saved messages / bookmarks | F-022 | P3 | M | BE+FE | decision D5 |
| R6.8 | Polls | F-023 | P3 | L | FE | envelope versioning |
| R6.9 | Group description + invite/join-request links | F-013 | P3 | L | BE+FE | R1.1, decision D6 |
| R7.1 | Sessions: "Sign out of all devices" (then device list) | F-026 | P2 | M | BE+FE | none |
| R7.2 | Long-thread performance (measure, then CSS, then windowing) | F-028 | P3 | M | FE | R3.2 |
| R7.3 | Accessibility pass | section 10 of audit | P2 | M | FE | R0.1 |
| R7.4 | In-chat keyboard shortcuts | F-024 | P3 | S | FE | R3.4 |
| R7.5 | Sidebar refresh after `is_admin` change | F-030 | P3 | S | FE | none |
| R7.6 | Rebuild Electron + APK and smoke-test | README | P2 | M | FE/QA | after M1-M3 |
| R7.7 | WebSocket origin check | F-007 | P3 | S | BE | none |
| NP | Stickers / GIF / custom emoji, scheduled messages, chat folders | - | NP | - | - | conflict with CSP/privacy and not worth the surface |

## 3. Recommended order

1. **M0** (all P0): cheap, and R0.1 tells you what is really broken on phones before you build more.
2. **M1** group management UI: the backend already exists, so this is the best value per hour.
3. **M2** notifications and mute: groups are currently silent.
4. **M3** chat baseline: drafts, group parity, forwarding, in-chat search.
5. **M4** block/report: needs backend, can start in parallel with M3 if two people work.
6. **M5** RTL and i18n: R5.1 is a pure refactor and can be done in small slices at any time; the string extraction (R5.3) is the long pole.
7. **M6** rich messaging and differentiators.
8. **M7** platform quality runs continuously; R7.6 (wrappers) after M1-M3.

---

## 4. M0: ground truth and quick wins

### R0.1 Real-device verification pass (P0, M)
**Why first:** the README says the UI is rough and E2EE has never run on a real server; the audit could not test mobile, landscape, RTL, keyboard-only use, contrast, touch targets or voice. Planning blind on those is waste.
**Do:**
- Test matrix: Android Chrome (360x640 and 412x915), Capacitor APK, iPhone Safari, a 768px tablet, desktop 1265px, in both landscape and portrait.
- Check: mobile shell activates below 900px; composer stays visible with the on-screen keyboard (`composer.js` mobile keyboard block, `core/viewport-fix.js`); landscape rules in `responsive.css`; voice record-to-send; Persian text mixed with English in bubbles, composer and previews; Tab order, Escape on every dialog/menu, focus returns to the trigger; contrast per theme (4 backgrounds x accents) with axe or Lighthouse; touch targets at least 44px for primary controls.
- Run the existing browser tests too (`npm test`) and record failures.
**Output:** results in `docs/MANUAL_TEST_CHECKLIST.md`; each defect becomes a new F-id in the audit.
**Acceptance:** every row of the matrix has pass/fail with screenshot or note.

### R0.2 Recipient has no identity key (P0, S, F-001)
**Do:** when opening a DM, the client already needs the peer key (`crypto/keys/peer-key-gate.js`). If the lookup returns 404, show an inline banner: "<name> hasn't signed in on any device yet, so you can't message them until they do." Keep typing allowed (drafts) but make Send explain instead of failing. In `pending-send.js` give `setPendingSendState` a reason (`peer-no-key`, `network`, `unknown`) and render a specific label.
**Not in scope:** queueing messages for later delivery (needs BE and crypto design).
**Acceptance:** with a never-logged-in recipient no "Send failed" bubble appears; test next to `tests/dm-key-gate.test.mjs`.

### R0.3 Avatar 404 negative cache (P0, S, F-005)
**Do:** in `ui/avatar.js` remember 404s per user id for the session (Map) and skip the request; invalidate when that user's avatar changes (own upload, socket profile update). Avatar URL is `/api/me/avatar/:userId`.
**Acceptance:** opening the picker with N avatar-less users produces at most one 404 per user per session.

### R0.4 Micro-UX (P0, S, F-032)
**Do:** do not render the sender name above your own bubbles in groups (`thread.js`, keep the time); render "Jump to latest" (`dm.js:1934`) only when the thread is scrolled away from the bottom.

### R0.5 Group send retest (P0, S, T-GR-2)
Retest group message send with a real keyboard event (Playwright `keyboard.press`) instead of a synthetic Enter, and add it as a browser test if none exists.

### R0.6 Remember-me copy (P0, S, F-003)
One sentence under the checkbox and in the unlock screen: "Keeps your decryption key on this device so you don't have to unlock again. Don't use on shared computers."

---

## 5. M1: group management UI (the backend already exists)

Existing backend (do not rebuild): `PATCH /api/groups/:id`, `POST /api/groups/:id/avatar`, `POST|DELETE /api/groups/:id/admins/:userId`, `POST /api/groups/:id/transfer-ownership`, `DELETE /api/groups/:id` (`routes/groups.routes.js`). Server emits `group:updated` and `group:membership-changed` (types such as `admin_promoted`, `ownership_transferred`); the client already has `handleGroupUpdated` and `handleGroupMembershipChanged` in `group.js`. Role changes do not rotate the sender-key epoch.

### R1.0 Extract the dialog (P1, S)
Move `openGroupSettings` (group.js ~1395-1529) and its helpers to `chat/group-settings.js` with no behavior change. Existing group tests must stay green. This keeps `group.js` from growing and makes R1.1-R1.3 reviewable.

### R1.1 Rename and avatar (P1, M)
- Header block in the dialog: avatar, name, edit controls for roles that the server allows (read `renameGroupHandler` and `setAvatarHandler` in `controllers/groups.controller.js` and mirror its permission check in the UI; do not guess).
- Name: 1-100 chars (DB CHECK), reuse the live char counter and `role="alert"` error pattern from the create-group dialog.
- Avatar: pick, preview, upload with the same limits the server enforces (`groupAvatarUpload`); add a remove option only if the server supports it (verify).
- After success the server event repaints via `handleGroupUpdated`; make sure `avatar_path` changes bust the image cache.
**Acceptance:** rename and avatar change show on a second client without reload; an unauthorized member sees no edit controls and a forced call shows the server error.

### R1.2 Roles and ownership (P1, M)
- Per-member overflow menu: "Make admin" / "Remove admin" (owner only), "Transfer ownership" (owner only; confirm by typing the group name), "Remove from group" (existing; keep the server's `canRemove` rule: owner removes anyone, admin removes members only).
- Handle role events live: badges, own-role-dependent controls (add people, remove) must update on all open clients.
**Acceptance:** two-client browser test covering promote, demote, transfer, and the permission refusals.

### R1.3 Delete group (P1, M)
Owner-only "Delete group" in a danger zone with a typed-name confirm. Verify what the server broadcasts on delete (`deleteGroupHandler`), then make every member's client drop the thread, forget sender keys (as leave does) and return to the list. Add a test with a member who has the group open.

---

## 6. M2: notifications and mute

Finding (corrected): notifications exist for DMs only (`notification-manager.js`, called only from `dm.js:3079`; `push.service.js` has no group code).

### R2.1 Group notifications (P1, M)
- Add `maybeNotifyGroup(decrypted, groupId, isActive)` mirroring `maybeNotifyDM`; call it from the group receive path in `group.js` (after decrypt, skip own messages, skip when the group is open and the tab focused).
- Settings: add a "Group notifications" switch in `settings-notifications.js` (currently 109 lines, DM only) and change the category sublabel ("Direct message notifications") accordingly. Respect the existing message-sounds toggle.
- Open question to verify first: how group unread counts/badges are computed today (`groups.routes.js` has no unread endpoint, DMs have `/unread-count`).
**Acceptance:** a message in a non-open group produces a notification/sound according to settings; none for own messages.

### R2.2 Per-conversation mute (P1, M)
- Local store, keyed per server origin + user: `{ conversationKey: untilTimestamp | "forever" }` in localStorage (this is not message content, so no plaintext-at-rest concern).
- UI: bell/menu in the DM header and group header: Mute for 1 hour / 8 hours / 1 week / forever; muted icon in the conversation list; unread count still shown but visually dimmed.
- Effects: no toast, no sound, no web/Electron notification while muted; expiry handled on read (no timers needed).
- Limits to state in the UI: does not stop native push yet (R2.3).
- Verification (2026-12-17): menu behavior verified in Chromium at desktop
  and phone viewports (simulated mobile — no device/emulator in this
  environment); physical-device and APK install verification outstanding.
  Details and the rebuilt-APK identity in `docs/MANUAL_TEST_CHECKLIST.md` §15.

### R2.3 Native push for groups and server-side mute (P2, M, BE+FE)
Backend sends a generic push for group messages (no plaintext; the server cannot read it) and honors a per-conversation mute preference (new small prefs table + endpoint). FE syncs R2.2 mute state to it. Do after R2.2.

---

## 7. M3: chat baseline

### R3.1 Drafts, session memory first (P1, S, F-015)
Keep a `Map` of conversation key to unsent text (and reply target) in a new `chat/drafts.js`; save on input (debounced) and on conversation switch, restore when reopened, clear on send and on logout. Do not persist across reloads yet (see R6.4): drafts are plaintext message content.
**Acceptance:** typing in A, switching to B and back restores the text; a reload loses it by design (documented).

### R3.2 Group thread parity (P1, M, F-031)
Move the IntersectionObserver auto-load from `dm.js` (around lines 149, 363, 370) into `thread.js` so DMs and groups share it; add the "Jump to latest" button to groups using the same visibility rule as R0.4. Keep the manual "Load more" as a fallback when IntersectionObserver is unavailable.
**Acceptance:** scrolling to the top of a group loads older pages with scroll position preserved; behavior in DMs unchanged.

### R3.3 Forwarding, text only first (P1, M, F-016)
- Toolbar action "Forward" on text messages (not on undecryptable or placeholder rows) -> picker (reuse the new-chat/people picker plus group list, multi-select) -> client decrypts the original text, then sends a normal new message to each target through the existing DM/group send paths (re-encrypted for each recipient). No backend change.
- Decision D2 (forward label): without a label the forwarded message is just a copy (zero protocol change). A "Forwarded" label requires a new field inside the encrypted envelope; check `crypto/messages` and `docs/CRYPTO_CONSTANTS.md`, and test that older clients ignore the unknown field.
- Attachments: out of scope for v1. Forwarding an encrypted attachment needs either re-encrypt and re-upload or re-wrapping the file key (read `media/attachment-e2ee.js` first); decide in a follow-up.
**Acceptance:** forwarded text decrypts for the new recipient; sending to a recipient without a key shows the R0.2 explanation; test with two clients.

### R3.4 In-conversation search (P1, M, F-014)
- v1 scope: a search bar in the DM/group header (shortcut Ctrl/Cmd+K is proposed in R7.4 for the conversation list; use a separate one here, e.g. a header button and Ctrl/Cmd+F while the thread has focus). It searches the thread's in-memory decrypted cache (`thread.js` cache), highlights matches (escape first, wrap matches with fixed tags), next/previous navigation, and a "Search older messages" action that pages with `loadOlder` up to a cap (e.g. 500 messages) because the backend has `before`/`since` but no "around message id".
- Nothing new is written to disk, so no new security claim is needed.
- Global search across conversations and a persistent index are deferred to R6.4 pending decision D1.
**Acceptance:** finds text in loaded messages case-insensitively and diacritic-insensitively (important for Persian: normalize Arabic Yeh/Kaf variants and ZWNJ); hostile message text cannot inject markup.

---

## 8. M4: safety

### R4.1 Block user (P1, L, BE+FE, F-012)
**Backend (M):** table of (blocker_id, blocked_id); enforce on `POST /api/dm/messages` (reject with a generic error that does not reveal the block), on socket delivery, and in the user directory/picker; endpoints to block, unblock, list. Group chats cannot be filtered per recipient without breaking the shared-key model, so v1 blocks DMs server-side and hides the blocked user's group messages client-side only (say so in the UI).
**Frontend (M):** "Block" in the profile card (`ui/profile-card.js`) and the DM header menu with a confirm; "Blocked users" list with Unblock in Settings > Security & Privacy; blocked users hidden from the new-chat picker; incoming events from blocked users dropped in the client as defense in depth.
**Acceptance:** A blocks B: B's sends are rejected, A's picker hides B, A can unblock and conversation resumes; tests on both sides.

### R4.2 Report user (P2, L, BE+FE, F-012)
Realistic scope for a small self-hosted server: report to the server admin. FE dialog (reason list, free text, optional "attach the last N messages" where the reporter's client decrypts and submits them). BE `reports` table and a new "Reports" view in `settings/admin.js` (+ `ADMIN_NAV_ITEMS` in `core/app.js`).
**Decision D4:** the admin audit log promises "Message content is never logged". Report evidence must live outside that log, shown only to admins, with explicit reporter consent and a retention limit; document it in `docs/SECURITY_CLAIMS.md` with a named test.

---

## 9. M5: RTL and i18n (Persian users already get Vazirmatn but an LTR layout)

### R5.1 CSS to logical properties (P2, L, F-017)
Convert the 151 physical-direction declarations (`margin/padding-left|right`, `left:`/`right:`, `text-align:left|right`, `border-left|right`) to logical equivalents (`margin-inline-start`, `inset-inline-end`, `text-align:start`, ...). Order by weight: `messages.css` (40), `settings.css` (17), `responsive.css` (15), `sidebar.css` (11), `files.css` (11), then the rest.
This is a pure refactor: LTR must look pixel-identical (take before/after screenshots per file). Direction-implying icons (chevrons, back arrows, reply, send) get a mirror rule for RTL.
**Acceptance:** zero visual diff in LTR; after R5.2 the same screens look correct in RTL.

### R5.2 Language switch and direction (P2, M)
Settings > Language (English, Persian). Set `documentElement.lang` and `dir` from the choice, before first paint (no inline scripts because of CSP: do it in an early-loaded module). Persist per device. Dates and numbers via `Intl` with the chosen locale (optional Persian calendar and digits as separate toggles).

### R5.3 String catalog (P2, XL, F-027)
Add `core/i18n.js` (`t(key, params)`, `Intl.PluralRules` for plurals) and lazy-loaded catalogs `public/js/i18n/en.json`, `fa.json`. Strings are hardcoded in template literals across about 135 files, so extract by surface in waves: auth and unlock, navigation, settings, chat chrome and toasts, files, admin last. Keep English as the fallback key language; add a small script that lists remaining hardcoded user-facing strings per file so progress is measurable. Needs a Persian translator/reviewer (you).

### R5.4 RTL QA and bidi (P2, M)
Use `<bdi>` or `dir=auto` for usernames, file names, group names and previews wherever they sit next to other text; check the existing `vendor/bidi-js.js` usage; test mixed Persian/English/numbers in bubbles, composer, conversation list, toasts, dialogs and settings.

---

## 10. M6: rich messaging and differentiators

### R6.1 Message formatting (P2, M, F-018)
Receive-side first, so it works without any composer change: a tiny parser for `**bold**`, `_italic_`, `` `code` `` and fenced code blocks (reuse `media/syntax-highlight.js`). Pipeline: escape the whole text first, then emit only fixed tags from a builder; never pass user markup through. Keep `dir="auto"`. Older clients just show the raw asterisks, which is acceptable. A composer toolbar can come later.
**Acceptance:** tests with hostile inputs (`<img onerror>`, nested markers, huge inputs) added to the XSS render suite; `docs/XSS_SINK_INVENTORY.md` updated.

### R6.2 @mentions in groups (P2, L, F-019)
Composer autocomplete from the active group's member list; a `mentions` field of user ids inside the encrypted envelope (compat plan as in rule 6); rendered as a chip; a mention bypasses the mute from R2.2 on web/Electron. Native push for mentions would need sender-set metadata visible to the server, which is a privacy tradeoff: decide separately.

### R6.3 Disappearing messages (P2, XL, F-021)
Write a design doc first (`DISAPPEARING_MESSAGES_DESIGN.md` under `docs/`): per-conversation timer setting visible to both sides, per-message expiry inside the envelope plus a server `expires_at` so a sweeper deletes ciphertext rows and attachments, clients hide at expiry and purge their caches (attachment cache IDB, drafts, in-memory thread cache). State the honest limits (recipients can copy, a modified server may keep data). BE: column, sweeper job, tests. FE: timer UI in the conversation header, countdown on messages, system notice when the timer changes.

### R6.4 Persistent drafts and global search index (P3, XL)
Only after decision D1. If accepted: an IndexedDB store encrypted with a key derived from the unlock key, purged on logout and on key rotation, documented in `docs/SECURITY_CLAIMS.md` with named tests. Otherwise stay with the session-only versions (R3.1, R3.4).

### R6.5 Link handling (P3, S) and R6.6 previews (P3, L)
R6.5: show the hostname as a chip next to linkified URLs and add an "open external link" confirmation for suspicious cases (lookalike or punycode hosts). R6.6 previews: off by default; the sender's client builds the preview through a server fetch proxy with SSRF protection and embeds it in the envelope (the recipient never contacts the site). Decision D3.

### R6.7 Saved messages (P3, M)
The backend rejects messaging yourself (`dm.controller.js:468`). Options: a client-side bookmark list storing only references (conversation + message id) and fetching on open (no plaintext at rest), or a backend change to allow a self-conversation. Decision D5.

### R6.8 Polls (P3, L)
Poll as a special message type, votes as small encrypted messages, aggregation in the client. Depends on a generalized envelope versioning scheme; do not start before R3.3 and R6.2 settle the envelope compatibility approach.

### R6.9 Group description and invite links (P3, L)
Needs backend: a `description` column (the `groups` table only has `name` and `avatar_path`), invite tokens and a join flow. Important constraint: groups use sender keys distributed by existing members (the KDM tables and routes), so a link can only create a **join request** that an online member/admin approves and then distributes keys for. Decision D6.

---

## 11. M7: platform quality

### R7.1 Sessions (P2, M, F-026)
v1: "Sign out of all devices" button in Security. BE: a logout-all endpoint that bumps `token_version` (the mechanism already revokes tokens on password change). FE: button + confirm + the same "this device stays signed in or not" behavior copy. v2 (device list) needs a real session table; `push_tokens` only knows devices that registered for push.

### R7.2 Long-thread performance (P3, M, F-028)
Measure first with `core/perf.js` (`localStorage.setItem('wire_perf','1')`) on a thread with 2000+ messages on a low-end Android device. Then in this order, stopping when it is good enough: (1) `content-visibility:auto` with `contain-intrinsic-size` on message rows (CSS only); (2) pruning DOM nodes far from the viewport above a cap (e.g. 500) with scroll anchoring; (3) real virtualization (not recommended: large complexity). Also avoid full `innerHTML` rebuilds of big dialogs (group settings `renderPanel`).

### R7.3 Accessibility pass (P2, M)
Focus trap and focus restore on every dialog; a polite `aria-live` region for new incoming messages (debounced, not read for own messages); contrast fixes per theme preset found in R0.1; arrow-key navigation in listboxes and menus; target sizes; verify the reduced-motion setting still wins over the app setting.

### R7.4 In-chat shortcuts (P3, S, F-024)
Add to `DEFAULT_SHORTCUTS` in `core/shortcuts.js` (the system is customizable and has reserved-combo protection): focus conversation search, previous/next conversation, close reply/emoji, open shortcut help. The settings UI picks them up automatically.

### R7.5 Sidebar after admin change (P3, S, F-030)
Re-fetch `/api/me` on tab focus and after admin actions; rebuild the nav if `is_admin` changed.

### R7.6 Wrappers (P2, M)
After M1-M3: rebuild the Electron bundled client and the Capacitor APK, then verify `wire-bundled://app` origin behavior, CSP in bundled mode, push registration, the server-address screen and mobile shell on a real phone.

### R7.7 WebSocket origin check (P3, S, BE, F-007)
In `allowRequest` also reject WebSocket upgrades whose `Origin` is present and not allow-listed (keep the bundled origin and `CLIENT_URL`; decide how to treat a missing Origin for non-browser clients). Add a named test beside `tests/socket-cors-bundled.test.mjs` and a line in `docs/SECURITY_CLAIMS.md`.

---

## 12. Backend work tracker (everything the frontend cannot do alone)

| Need | Used by | Size |
|---|---|---|
| Block table + endpoints + send/socket enforcement | R4.1 | M |
| Reports table + admin view | R4.2 | M |
| Group push notifications + conversation mute prefs | R2.3 | M |
| `expires_at` + sweeper + conversation timer setting | R6.3 | L |
| Logout-all endpoint | R7.1 | S |
| Group description column + endpoints; invite/join-request flow | R6.9 | L |
| Link-preview fetch proxy with SSRF guard | R6.6 | L |
| WebSocket origin check | R7.7 | S |
| Self-conversation or saved-items store (only if D5 chooses it) | R6.7 | M |

## 13. Decisions (all made 2026-12-18)

- **D1 Search/drafts persistence — decided: session-only.** No new plaintext at rest; drafts/search indexes stay in memory (matches R3.1/R3.4). R6.4's persistent index is not built unless this is reopened.
- **D2 Envelope fields — decided: one versioning scheme for all.** Forward label, mentions, timers, polls and any future envelope extension ship together under a single versioning scheme (compat plan as in rule 6), never ad hoc.
- **D3 Link previews — decided: trusted-domain allowlist.** Previews only for an explicit, strict allowlist of reputable domains; generated server-side through a hardened fetch proxy with SSRF protection; never arbitrary URL fetching and never recipient-side requests; opt-in per user; must not compromise E2EE or expose private data. R6.6 builds against this.
- **D4 Report evidence — decided: metadata only (already implemented).** Reports carry no message content — fixed reason list plus the reporter's own optional text; documented in database/tables/reports.tabels.js and SECURITY_CLAIMS.md.
- **D5 Saved messages — decided: backend self-conversation.** A dedicated self-conversation per user; messages encrypted client-side with the user's E2EE keys before upload; the server stores and syncs only encrypted payloads and metadata, never plaintext or keys; supports cross-device sync, deletion and key rotation; no server-side decryption. Requires lifting the self-message rejection in dm.controller.js for that conversation. R6.7 builds against this.
- **D6 Invite links — decided: per-link policy, both modes.** The creator chooses per invite link: (1) approval required — join request the admins approve, or (2) direct join — immediate membership. The policy is stored and enforced server-side per link. Direct joins must receive the current sender keys before accessing group messages; key rotation and membership-change handling apply to both modes. Creators/authorized admins can revoke links and change policies. R6.9 builds against this.

## 14. Risks

- Building features on top of an un-verified mobile baseline: mitigated by R0.1.
- Envelope changes breaking stale clients (APK/Electron): mitigated by D2 and R7.6.
- New plaintext at rest weakening the E2EE story: mitigated by D1 and rule 4.
- Monolith growth slowing every change: mitigated by rule 1 and the extraction steps (R1.0, new modules per feature).
