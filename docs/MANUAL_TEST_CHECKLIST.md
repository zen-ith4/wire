# Manual Test Checklist (Human Only)

> **HUMAN TODO**: Every item below must be verified by a person on real devices.
> The agent cannot run browser/device tests, so nothing here is claimed done.

Print this list and check off each step on each target platform.

---

## Platforms to test

- [ ] Chrome (desktop, latest stable)
- [ ] Firefox (desktop, latest stable)
- [ ] Safari (macOS/iOS, latest)
- [ ] Android APK (built from this branch, `app-debug.apk`)
- [ ] Electron (built from this branch)

---

## Common setup for all platforms

1. Deploy the server (see RELEASE_RUNBOOK.md steps 1–7).
2. Have two test accounts: `alice` and `bob` (different devices/browsers).
3. Create a test group owned by `alice` with `bob` as member.
4. Have a **deactivated** account `dead` (set `is_active = 0` in DB, keep its token).

---

## 1. Login

| Step | Expected |
|------|----------|
| Open the app, enter username/password | Login succeeds, lands on conversations list |
| Register a new account | Registration succeeds, forced password change if admin-created |
| Wrong password | Shows "Invalid credentials", no lockout UI regression |
| Login with deactivated account (`dead`) | Fails with 401 / "Account deactivated" |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

---

## 2. DM text + attachment

| Step | Expected |
|------|----------|
| `alice` → `bob`: send text message | Appears instantly on both sides, decrypts |
| `alice` → `bob`: attach image (≤ cap) | Uploads, thumbnail shows, download works |
| `alice` → `bob`: attach file exactly at cap (1 MiB test) | Accepted (200), file downloadable |
| `alice` → `bob`: attach file cap+1 | Refused (400 "Upload failed"), no orphan file on server |
| `bob` downloads attachment | File saves, content byte-identical to original |
| Reload both browsers, re-open DM | History intact, attachments still download |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

---

## 3. Group message (attachments UI OFF)

> `GROUP_ATTACHMENTS_UI_ENABLED` unset or `false` in `.env` (the default; the
> client reads `GET /api/me`'s `group_attachments_enabled`)

| Step | Expected |
|------|----------|
| Open group chat | No attachment button / paperclip in composer |
| Send text message in group | Delivers to all members, decrypts |
| Try to send attachment via any hidden path | Not possible through UI (flag off) |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

---

## 4. APK update flow

### 4a. Matching hash (update allowed)

1. Build APK from this branch (`app-debug.apk`).
2. Deploy server **with that exact APK** at `APK_PATH`.
3. Install OLD APK on device (from previous release).
4. Open app → Settings → Check for updates.
5. **Expected:** Update prompt appears, download starts, install succeeds, new version runs.

### 4b. Mismatched hash (update refused)

1. Build APK from this branch.
2. Deploy server with a DIFFERENT APK (or no APK) — e.g., rename the file so hash differs.
3. Install THIS branch's APK on device.
4. Open app → Settings → Check for updates.
5. **Expected:** Update check fails / shows "Update unavailable: server hash mismatch" — **no install attempt**.

☐ APK only

---

## 5. CORS from Capacitor / Electron origins

| Step | Expected |
|------|----------|
| Open Electron build, login | `Origin: capacitor://localhost` or `file://` accepted, no CORS error |
| Open APK (WebView), login | `Origin: capacitor://localhost` accepted |
| Make API calls (DM send, group list) | All succeed, no "CORS missing allow origin" |
| `credentials: false` enforced | Cookies not sent cross-origin; auth only via `Authorization` header |

☐ Electron ☐ APK

---

## 6. Deactivated user → media = 401

1. Use `dead`'s token (from setup).
2. Hit a DM attachment URL: `GET /api/dm/attachments/<msgId>`.
3. **Expected:** `401 Unauthorized` (was 200 before this merge).
4. Hit a group attachment URL (if any): `GET /api/groups/<gid>/attachments/<msgId>`.
5. **Expected:** `401 Unauthorized`.

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

---

## 7. Group voice recording/playback (flag-on dev copy)

> The repo flag `MEDIA_STREAM_ENABLED=false` in `public/sw.js`. To test voice:
> 1. Copy the repo to a temp dir: `cp -r /path/to/repo /tmp/wire-voice-test`
> 2. Edit `public/sw.js`: change `const MEDIA_STREAM_ENABLED = false` → `true`
> 3. In that copy's `.env`, set `GROUP_ATTACHMENTS_UI_ENABLED=true` (the
>    operator switch for the attach/voice controls; it reaches the client
>    through `GET /api/me` — no source edit needed)
> 4. Build & run server from that copy (different port).
> 5. Test on Chrome + Firefox (desktop) — mobile WebRTC support varies.

| Step | Expected |
|------|----------|
| Open group chat, hold voice button | Records audio, shows waveform |
| Release → sends voice message | Appears in thread, play button works |
| Play voice message | Audio plays, seeks, downloads |
| Other group member receives | Plays on their device |
| Reload, play again | Still works |

☐ Chrome ☐ Firefox

---

## 8. My Files (Drive) upload

| Step | Expected |
|------|----------|
| Open Files / Drive tab | Shows default folder |
| Upload file ≤ cap | Accepted, appears in list |
| Upload file cap+1 | Refused (400), no orphan |
| Download uploaded file | Byte-identical |

☐ Chrome ☐ Firefox ☐ Safari ☐ Electron

---

## 9. Avatar / Banner upload

| Step | Expected |
|------|----------|
| Settings → change avatar (image ≤ cap) | Accepted, shows in header |
| Settings → change banner (image ≤ cap) | Accepted, shows in header |
| Try cap+1 image | Refused (400) |

☐ Chrome ☐ Firefox ☐ Safari ☐ Electron

---

## 10. Admin UI: Add user (browser)

| Step | Expected |
|------|----------|
| Login as admin, open Admin → Users → Add user | Form renders |
| Enter username, email, temp password ≥ 12 chars | User created, temp password shown |
| Temp password < 12 chars | Refused with message |
| New user logs in with temp password | Forced password change, then normal session |

☐ Chrome ☐ Firefox

---

## 11. Group management: rename (R1.1)

| Step | Expected |
|------|----------|
| Owner or admin opens a group → settings dialog | Header shows avatar, group name and a Rename button |
| Click Rename, edit the name | Live `x/100` counter; Save calls `PATCH /api/groups/:id` |
| Save a new name | Dialog header updates; other members' chat header and group list update without reload |
| Submit a blank name | `role="alert"` error "Give your group a name."; no request sent |
| Member (not owner/admin) opens group settings | No Rename control; a forced `PATCH` returns 403 "Only the owner or an admin can rename the group" |
| Owner or admin clicks Change photo and picks a JPG/PNG/WEBP/GIF under 5 MB | Local preview shows immediately, uploads via `POST /api/groups/:id/avatar`, dialog header shows the avatar and a success toast |
| Another member has the group open | Their chat header and group list avatar update without a reload; a second upload with a new `avatar_path` shows the new image too |
| Pick a wrong type/size in the dialog | Error toast, no preview, no request sent |
| Member (not owner/admin) opens group settings | No Change photo control; a forced `POST /api/groups/:id/avatar` returns 403 "Only the owner or an admin can change the group avatar" |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

---

## 12. Group management: roles and ownership (R1.2)

| Step | Expected |
|------|----------|
| Owner opens group settings and clicks the per-member menu on a plain member | Menu offers Make admin and Transfer ownership; the existing Remove button is still visible in the row |
| Owner clicks Make admin | That member becomes admin in the dialog; the second client with the same group open shows the admin badge and admin controls (Add people, Rename, Change photo) without a reload |
| Owner clicks Remove admin on an admin | That member becomes a plain member in both clients; the second client's open dialog loses admin controls and sees no role menu |
| Owner clicks Transfer ownership on a member | Typed-name confirmation appears in the dialog with the escaped group name; no request is sent until the name matches exactly |
| Type a wrong name and confirm | Inline `role="alert"` error, input marked invalid, no request sent, roles unchanged |
| Type the exact group name and confirm (or press Enter) | Success toast "Ownership transferred"; old owner becomes admin and target becomes owner in both open dialogs without a reload; the new owner sees the role menu on other members |
| Admin opens a member's row | No Make admin / Remove admin / Transfer ownership menu; Remove is offered on plain members only, never on the owner or another admin |
| Plain member opens group settings | No Add people, Rename, Change photo, role menu, or Remove controls; Leave group remains available |
| Force role/ownership endpoints from a non-owner account | 403 "Only the group owner can do this" (`POST/DELETE /api/groups/:id/admins/:userId`, `POST /api/groups/:id/transfer-ownership`) |
| Start renaming in the settings dialog, then an unrelated member joins | The live refresh keeps the unsaved rename text (and its `x/100` counter) intact |
| A member is removed, or the group is deleted, while their settings dialog is open | The dialog closes on that client; no stale controls remain; a pending Remove/Leave confirmation is cancelled (no request sent) |
| Remote rename while the typed transfer confirmation is open | The confirmation prompts the new group name; typing the old name is refused, the new name transfers exactly once |
| Unrelated membership change while a role/transfer/remove/leave/avatar/add action is in flight | The pending control stays disabled ("Transferring…", "Uploading…", "Adding…", "Leaving…") through the refresh; re-clicking sends no duplicate request |
| A role/transfer/remove/leave/avatar/add request fails | Error toast; the control is usable again afterwards and a retry works |

## 13. Group management: delete group (R1.3)

| Step | Expected |
|------|----------|
| Owner opens group settings | A "Danger zone" section with a "Delete group" button appears above the footer |
| Admin or plain member opens group settings | No danger zone and no delete control at all |
| Force `DELETE /api/groups/:id` from a non-owner account | 403 "Only the group owner can delete the group"; the group survives |
| Owner clicks Delete group | Typed-name confirmation appears in the dialog prompting for the exact group name; no request is sent until it matches |
| Type a wrong name and confirm (or press Escape) | Inline `role="alert"` error for a wrong name; Escape closes the prompt; neither sends a request |
| Type the exact name and confirm (or press Enter) | Exactly one DELETE; the owner's dialog closes; every member's client closes any open settings dialog for the group, drops the open thread, forgets the group's sender keys, shows the "Group deleted" toast and returns to the group list without a reload |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

---

## 14. Group notifications (R2.1)

| Step | Expected |
|------|----------|
| Settings → Notifications | Two switches: "DM Notifications" and "Group Notifications", both on by default; the category sublabel reads "Direct messages and group messages" |
| Toggle Group Notifications off and reload | The group switch is off and stays off; the DM switch is unaffected |
| Bob does NOT open a group; alice sends a message to it | Bob gets a notification showing alice's name and the decrypted message text; tapping it opens that group |
| Bob opens the group (thread open), tab in background/unfocused | New messages still notify (the group being open only silences notifications while the tab is focused) |
| Bob opens the group AND the tab is focused | No notification for messages arriving in that group |
| Alice sends a message to a group she is in | Alice never gets a notification for her own message (composer echo) |
| Alice sends while the group is open on her screen | No notification, but the message still renders and the received sound plays per the Message sounds setting |
| Turn group notifications off, alice sends | No notification and no sound for Bob; DMs still notify if their toggle is on |
| Turn group notifications on after a fresh install | Browser asks for notification permission (web) / system prompt (Android); denying it leaves the toggle on but notifications blocked, with a toast |
| Tampered or missing-key envelope delivered to a member who never opened the group | No notification, no sound (the client only announces decrypt-verified messages) |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

---

## 15. Per-conversation mute (R2.2)

| Step | Expected |
|------|----------|
| Open a DM or group thread | A bell button sits in the thread header (next to Verify for DMs, Manage group for groups) |
| Click the bell | A menu opens with "Mute for 1 hour", "Mute for 8 hours", "Mute for 1 week", "Mute forever", plus a note that mutes apply to in-app notifications and server push; Escape and outside-click close it |
| Choose a mute duration, then receive a message in that conversation | No system notification and no received sound; the conversation-list row shows a muted bell next to the timestamp |
| While muted, look at the conversation list | The DM row's unread badge is still visible but dimmed; the row itself is fully functional |
| Open the mute menu again on a muted conversation | The bell is muted-colored and the menu additionally offers "Unmute" |
| Unmute, then receive a message | Notification and sound return |
| Mute for 1 hour, wait an hour, receive a message | Notifications resume with no timer having been involved (expiry is checked on read) |
| Mute a group on one tab, look at another tab of the same profile | Both tabs' conversation lists show the muted row |
| Log out and back in as the same user on the same server | The mute survives (keyed per server origin + user) |
| Mute conversation A, open conversation B | B is unaffected; only A is marked |

### Verification status (2026-12-17)

- **Simulated mobile (Chromium, no device):** a throwaway browser harness
  (15 checks, all pass) drove the real in-process app (same startup as
  `tests/ui/_helpers.mjs`) in Chromium at desktop 1280×900 and phone
  390×844 (`isMobile`, touch): the bell renders in the thread header; the
  unmuted menu shows exactly the four durations plus the note, every item
  visible and inside the viewport; picking a duration writes the localStorage
  mirror and flips the bell to muted; the muted menu additionally shows
  "Unmute"; unmute clears it; no page errors or CSP violations in either
  viewport. Permanent regression net: `tests/chat-mute.test.mjs` (16/16),
  plus `conversation-mutes`, `group-notifications` and
  `dm-unencrypted-notification` (23/23 together).
- **Android build:** `app-debug.apk` (`com.wireapp.arman` v1.0) rebuilt with
  the `WireFirebaseMessagingService` content-intent fix (the
  `updateGroupSummary` call was missing its sixth argument and had
  misaligned `latestSenderName` into `senderId`); APK `assets/public`
  verified byte-identical to `public/`, including `mute.js` and
  `mute-menu.js`.
- **Physical device: NOT TESTED.** No Android device or emulator exists in
  this environment (`adb` reports zero devices; the SDK has no
  emulator/system-images and Google endpoints are blocked). Installing the
  APK and re-checking the menu on the device is the open item; the ☐ APK box
  above stays unchecked until that happens.

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

---

## 16. Mute mirror and server push (R2.3)

| Step | Expected |
|------|----------|
| Mute a conversation on one device | Within a second, the server has the row (verifiable via GET /api/me/conversation-mutes with that session's token) |
| Log in on a second device of the same account, before muting anything | The second device's conversation lists show the same mutes (pull-on-login merge) |
| Mute on the first device, then act on the second | The second device's PUT merges rather than overwrites: both devices' mutes end up on the server |
| Android app backgrounded or killed, someone posts in a group you muted | No FCM notification for you (server skips you); a group you did not mute still gets one |
| Unmute on one device, then post in that group | The unmuting device gets the push again |
| Mute a DM, then background or kill the app | The muted peer's DM push doesn't reach you either — the server checks the same mirror |
| Post in a group you are not a member of | Nothing: push only goes to listed members, never the sender |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

## 17. Session drafts (R3.1)

| Step | Expected |
|------|----------|
| Type in DM A, switch to DM B, switch back to A | A's text (and reply target, if one was set) is back in the composer |
| Type in a group, switch groups, come back | Same for the group |
| Type, switch, and DON'T come back, then log out and back in | The draft is gone — drafts live in memory for one session only |
| Reload the page with a draft open | The draft is gone BY DESIGN (documented: drafts are plaintext message content; persistence is deferred to R6.4) |
| Type, hit Send | The draft is cleared (a failed send keeps the words in the draft instead) |
| Set a reply, type, switch away and back, then send | The reply target is restored and the sent message quotes it |
| Switch away from a conversation mid-debounce (type then instantly switch) | The last keystroke is captured — the switch flushes the input synchronously |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

## 18. Group thread parity: auto-load + jump to latest (R3.2)

| Step | Expected |
|------|----------|
| Open a group with more than a page of history | The "Load older messages" row is at the top, as before |
| Scroll to the top of a group thread | The older page loads automatically (no click); scroll position is preserved — the new content lands above where you were reading |
| Scroll back down | The "Jump to latest" button appears (bottom-right, same look as in DMs) |
| Click it | Smooth scroll to the bottom; the button hides |
| Someone posts while you are reading scrollback | The button shows its unread dot without moving your position |
| New message lands while you are at the bottom | The thread follows; no dot, no jump |
| Open a group in a thread you left earlier | Older pages you already loaded are still in view from cache |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

## 19. Forwarding, text only (R3.3)

| Step | Expected |
|------|----------|
| Open the toolbar on a plain text message | Reply, Forward and (if you sent it) Edit appear; reactions/copy/delete as usual |
| Click Forward | The "Forward message" dialog opens listing your people and groups — never you — with a search box and multi-select |
| Tab through the dialog | Rows are keyboard-reachable buttons; Enter/Space toggles selection; Escape closes |
| Search in the dialog | Rows filter by name; Send stays disabled until at least one target is selected |
| Forward to a person who has signed in | The text arrives as a normal message in their DM, labelled "Forwarded", text intact |
| Forward to a person who never signed in | The send explains "<name> hasn't signed in on any device yet" — no generic "Send failed" bubble |
| Forward to a group | Members see it in the group thread, labelled "Forwarded" |
| Forward a message that is itself forwarded | Exactly one "Forwarded" label; the marker never shows as text |
| Copy a forwarded message | The clipboard gets exactly what the bubble shows (no marker, no label) |
| Look for Forward on an attachment row or an undecryptable row | No Forward action at all |
| Forward a long message (routed to the attachment pipeline by the composer) | Not applicable — Forward only offers on plain text rows |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

## 20. Search within the conversation (R3.4)

Works in both DM threads and group threads.

| Step | Expected |
|------|----------|
| Click the search icon in the thread header | A search bar opens directly under the header; the input has focus |
| Press Ctrl+F (Cmd+F on Mac) while a thread is open | Same bar opens and focuses |
| Type a query | Every occurrence is highlighted; the count reads "<current> of <total>", starting at the newest match |
| Press Enter / Shift+Enter, or ArrowUp/ArrowDown, or the ‹ › buttons | The active highlight moves one match at a time; it scrolls into view; the count follows; prev/next disable at the ends |
| Type a word that is not in the conversation | "No messages"; both nav buttons disabled |
| Clear the input | All highlights unwrap; the message text is exactly as before; the count empties |
| Press Escape (in the input or anywhere in the bar) | The bar closes and every highlight unwinds |
| Reopen the bar and search again | No doubled highlights; the bar starts empty |
| Click "Search older" with no query | Older pages load until the searchable cap or the end of history; the bar stays where it was |
| "Search older" with an active match | Paging keeps you on the same match; the count is unchanged |
| Search for a word inside a forwarded message | It matches the text the bubble shows; searching for the word "Forwarded" finds nothing — the label is not content |
| Open a conversation where some messages are undecryptable | Those rows are never matched or counted; ciphertext is not searchable |
| Search on a phone | The bar fits above the thread; the input is keyboard-reachable; the buttons are big enough to tap |
| Tab through the bar | Input → prev → next → older → close, in order, with screen-reader labels on each control |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

---

## 21. Blocking a user (R4.1)

Blocks are DM-only on the server: group messages from a blocked person
are still stored and delivered, and are hidden on the BLOCKER's device
only. Test as two accounts, each in a desktop and a phone viewport.

| Step | Expected |
|------|----------|
| Open a person's profile card (avatar click) and press "Block" | A confirmation names the person and says their group messages stay hidden on this device only; Cancel does nothing |
| Confirm the block | Toast "blocked"; the card button now reads "Unblock"; pressing it again removes the block without a confirmation |
| Try to DM the blocked person | The send fails exactly as if the account did not exist — "User not found"; there is no "blocked" wording anywhere |
| Send a DM as the blocked person | The message is stored nowhere and the sender sees the same "User not found" refusal |
| Open the new-chat picker / people list as the blocker | The blocked person is not listed |
| Open the people list as the blocked person | The blocker is also not listed (they cannot learn they were blocked) |
| In a shared group, the blocked person sends a message | The blocker's device does not show it, does not notify, and does not ring; the group list still shows unread counts as normal |
| Unblock from Settings → Security → Blocked users | The list row disappears; the group message reappears in the thread on next open (it was only never drawn, never deleted) |
| Block on the desktop, open the group on the phone | The hidden message is hidden there too (the block is account state, pulled at login) |
| Tab through the DM header, profile card and blocked-users list | Every block/unblock control is keyboard-reachable with a screen-reader name; blocking always goes through the confirm dialog |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

---

## 22. Reporting a user (R4.2)

A report carries the reason + the reporter's optional text only — no
message content ever leaves the device (decision D4). Test as a
normal user and an admin, each in a desktop and a phone viewport.

| Step | Expected |
|------|----------|
| Open a DM thread and click the report icon (next to block) | A dialog opens naming the person; a note says the admin will see only the reason and any text written below — no messages, attachments or account details |
| Try to submit without choosing a reason | Nothing is sent; the toast says to choose a reason first and the dialog stays open with the words intact |
| Pick a reason, type a note, submit | Toast confirms the report; the dialog closes; the admin sees it under Settings → Admin → Reports |
| Repeat with no note | Succeeds — the note is optional; the Details column shows an em dash |
| Look for any report about you in your own UI (DM, profile, settings) | There is nowhere — no list, no count, no notification; nothing ever tells the reported user a report exists |
| As a non-admin, open `/api/admin/reports` (or check no Reports nav item is visible) | The admin surface is not visible; a direct request is refused with 403 |
| As admin, open Settings → Admin → Reports | Rows show time, reporter, reported person, reason, details; Dismiss asks a confirmation, removes the row, and the action appears in Audit log as "Dismissed report" with no details |
| Flood the report endpoint from one account (11+ in a minute) | The eleventh request is refused with 429 |
| Tab through the dialog | First reason radio is focused on open; arrow keys move the reason list; Tab reaches the note, then Cancel, then Submit; Escape closes without submitting; Back on Android closes the dialog, not the app |
| Screen-reader pass | Each reason is a labelled radio; the textarea is labelled; the note text reads out before the form |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

---

## 23. RTL prep — logical CSS properties (R5.1)

Pure refactor, no visible change in LTR: every direction-aware declaration
(`margin/padding-left|right`, positioned `left/right`, `text-align:left|right`,
`border-left|right`, corner radii) is now logical (`*-inline-start/end`,
`text-align:start|end`). The guard `tests/css-logical-direction.test.mjs`
fails on any new physical declaration until it is converted or listed as a
documented exception. The exceptions that stay physical are device geometry
(safe-area insets), the custom-background parallax offset, symmetric
centering, the native `<select>` arrow, the icon-corner unread badge, the
swipe-reply indicators and the non-mirrored phone-mockup preview.

| Step | Expected |
|------|----------|
| Open Messages on desktop (1280) and phone (390) | Conversation list and thread look exactly as before: bubble shapes, join corners, time/action positions unchanged |
| Open My Files (desktop table + phone list) and Settings | Sidebar divider, folder active bar, sort arrows and table columns render as before |
| Collapse the sidebar | Collapsed padding still centres icons on both sides |
| Open a DM picker and the emoji picker | Search icon and clear button sit on the correct side; picker menu opens under its trigger |
| Run `node --test tests/css-logical-direction.test.mjs` | Passes — and adding a new physical-direction declaration to any CSS file fails it |
| (R5.2, when `dir` lands) Re-check the screens above in RTL | Mirrors correctly — that is R5.2's acceptance, this section only proves nothing regressed in LTR |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

---

## 24. Language switch and RTL mirroring (R5.2)

Settings > **Language** offers English and Persian (فارسی), per device
(`localStorage` `wire-lang`, never synced). `js/core/lang.js` is the first
module in `index.html`, so `<html lang/dir>` follows the stored choice on
every load; `fa` sets `dir="rtl"`. `public/css/rtl.css` carries the mirror
rules a logical property cannot express: mirrored directional glyphs
(chevrons, back arrow, reply, send — stamped `.wire-icon-mirror` in
`js/icons.js`), swapped `--bubble-radius`/`--bubble-padding` tokens,
popover/progress `transform-origin`, switch-thumb and slide directions,
and the swipe-reply indicator side. R5.2 ships the mechanism only — **no
string is translated yet**; picking Persian mirrors the layout without
translating text (that is R5.3).

| Step | Expected |
|------|----------|
| Settings > Language > فارسی | `<html lang="fa" dir="rtl">` applies immediately and the option is marked selected |
| Reload the app | Direction persists: still RTL |
| Switch back to English | `<html dir="ltr">` restored |
| With RTL, Messages + My Files + Settings on desktop (1280) and phone (390) | Sidebar/bottom nav on the trailing side; back arrow, prev/next chevrons, reply and send glyphs point the other way; search-input icon and its padding on the trailing side, no text overlap |
| Toggle any switch (e.g. a notification) | Thumb travels in the reading direction |
| Open a custom dropdown / the phone more-menu | Menu expands from the trailing edge |
| Swipe a non-own message right-to-left (phone) | Reply indicator appears on the message's centre-facing side |
| Run `node --test tests/lang.test.mjs` | Passes: defaults, persist, refuse-unknown, corrupt-store fallback |
| Run `PW_USE_BUNDLED=1 CHROMIUM_DIR=... node --env-file=tests/test.env tests/ui/rtl-direction.playwright.mjs` | Passes: dir flips from the stored choice, unknown code refused, mirrored glyphs, trailing sidebar |
| Run `node --test tests/css-logical-direction.test.mjs` and `tests/ui/layout-matrix.playwright.mjs` | Pass — no LTR regression from the mirror rules or the shorthand conversions |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

---

## 25. String catalog and language waves (R5.3)

`public/js/core/i18n.js` provides `t(key, params)`: lazily loaded
per-language catalogs (`public/js/i18n/en.json`, `fa.json`, same-origin
fetch under the CSP's `connect-src 'self'`), English as fallback, the key
itself as last resort, and `Intl.PluralRules` for plural forms.
`scripts/i18n-remaining.mjs` meters what is left: per file, the prose-like
literals a wave has not extracted yet (comments, vendor bundles,
`console.*` arguments, thrown errors and protocol-string comparisons
excluded; approximate by design; log-only strings a `console.*` call
consumes within two lines are excluded too; `SENTENCE` candidates are
counted after interpolations are stripped, and CSS `--` class names are
not strings).
Extracted waves: **1** auth/unlock
(`core/auth.js`), **2** navigation (`core/app.js` nav/admin arrays,
`ui/mobile-shell.js` bottom bar + admin more-menu, plus the Electron
update prompt), **3a** settings appearance family (`settings-render.js`
whole page — appearance/notifications/profile/security/privacy/blocked/
account sections + category list, `settings-appearance-custom.js`,
`custom-background.js`, `appearance-surfaces.js`, `settings-appearance.js`,
`settings-bubble-gradient.js`, `settings-nav.js`), **3b** settings logic
modules (`settings-security.js`, `settings-message-sounds.js`,
`settings-shortcuts.js`, `settings-media.js`,
`settings-notifications.js`, `settings-profile.js`), **4a** DM chrome and
the shared message actions (`chat/dm.js`, `chat/dm-key-trust.js`,
`chat/dm-layout.js`, `chat/presence.js`, `chat/thread.js`;
`chat/dm-unencrypted.js` constants became keys resolved at paint time),
**4b** group chrome (`chat/group.js`, `chat/group-settings.js`,
`chat/group-key-trust.js`, `chat/group-attachments.js`; the
unverified-message placeholder and the attachment-unavailable label
are likewise resolved at render time), **4c** composer and interactions
(`chat/composer.js`, `chat/forward.js`, `chat/report-user.js`,
`chat/mute-menu.js`, `chat/mute.js`, `chat/search.js`,
`chat/message-body.js`, `chat/reply.js`; `MUTE_DURATIONS` and
`REPORT_REASONS` carry `labelKey` with render-time resolvers
`durationLabel()` / `reportReasonLabel()`, and the single-success
forward toast "Forwarded." stays literal because the plural key's
one-form wording differs), **4d** Files tab (`files/files.js`,
`files/share.js`, `files/delete.js`, `files/dragdrop.js`,
`files/links.js`, `files/viewer.js`, `files/share-view.js`,
`files/download.js`, `files/audio-ui.js`, `files/kinds.js`;
`EXPIRY_OPTIONS` and `KIND_LABEL` carry keys resolved at render time
(`t(o.labelKey)` / `t(KIND_LABEL[kind])`), `describeType()` no longer
re-capitalizes (that would eat the first character of non-case
languages), and thrown/rejected error messages stay English — the
convention of every previous wave), **4e** admin last (`settings/admin.js`):
every user-facing string on the Users, Shared Folders, Permissions, Audit
log, Registration, Connect, Invites and Reports cards, keyed under
`settings.admin.*` (~150 keys); `AUDIT_ACTION_LABELS`,
`REGISTRATION_MODE_HELP`, the registration-mode option labels and the
invite-state labels carry keys resolved at render time
(`t(MODE_LABELS[m])` etc.), reusing `settings.cancel`/`settings.remove`
where the wording is identical.
Theme/accent/background preset names and font stacks stay untranslated by
design (product names; listed in the meter's `INTENTIONAL`). R5.3 waves
1–4e are done; R5.4 (RTL QA and bidi, §26) followed; the 4f catch-up
(§27) closed the literals the meter could not see.

Test note: `node:test` has no server serving `/js/i18n/*.json`, so
jsdom tests that assert on rendered wording seed the English catalog
through `tests/_i18n-seed.mjs` (`seedEnglish()`); the browser-actor
harness seeds its private copy of `public/js` the same way. Browser
tests launch the real `server.js`, which serves the catalogs, so they
need no seed.

| Step | Expected |
|------|----------|
| Open login, register, email verification, forced password change and unlock (desktop + phone) | All copy comes from the catalog; with `wire-lang=fa` stored, the next load shows Persian copy |
| 2FA clock hint, "couldn't finish setting up encryption" retry hint and field errors | Text follows the active catalog |
| Open the sidebar, the phone bottom bar and the admin "more" menu | Nav labels and group headers follow the active catalog; with `wire-lang=fa` they show Persian |
| Electron: trigger the update prompt | Title/body/buttons follow the active catalog |
| Open Settings (desktop + phone): category list, theme/density/font/accent/background/bubbles/font/animations/notifications rows, profile, security, privacy, blocked users, account | All copy follows the active catalog; with `wire-lang=fa` the category rows and section titles show Persian |
| Custom background: pick an invalid file, an oversized file, or a video; apply and remove it | Status line and toasts follow the active catalog; validation errors are translated |
| Bubble-gradient panel: unsaved changes, low-contrast warning, save, reset | Status messages follow the active catalog |
| Security: change password (with each error), enable/disable Email 2FA and the authenticator, regenerate/copy/download recovery codes, block/unblock a user | Every field error, toast and confirm follows the active catalog; the 2FA clock hint is translated |
| Message sounds: preview each kind, upload/replace/remove a custom sound, reset | Labels, preview buttons and status toasts follow the active catalog |
| Keyboard shortcuts: empty state, reserved-combination toast, conflict confirm, reset all | Text follows the active catalog |
| Profile: change photo/banner, remove them, save bio; notifications blocked toast (Android) | Text follows the active catalog |
| Run `node --test tests/i18n.test.mjs` | Passes: fallback chain, params, plurals, missing catalog, `seedCatalog` |
| Open a group (desktop + phone): thread, member list, add-member picker, group settings (roles, photo, leave), key-trust banner and verify panel, attachment rows | All copy follows the active catalog; with `wire-lang=fa` the group chrome shows Persian; plurals ("Couldn't add N people") pick the right form |
| Open the composer surface (desktop + phone): reply preview kinds, voice recording errors, upload failure, forward picker (button, toasts, per-target errors), report dialog (reason list, success/failure toasts), mute menu (DM + group; unmuted shows the four durations, muted adds Unmute), search bar scope label, text-card Show all/less, attachment-type labels, reply-to-unloaded toast | All copy follows the active catalog; with `wire-lang=fa` it shows Persian; the forward plural picks the right form; the mute menu still offers all four durations |
| Open My Files (desktop + phone): folder list and sidebar, breadcrumb, sort controls, new-folder form (valid name, too long, invalid characters), empty states, share dialog (summary, permission selects, add/remove), delete confirms (file and folder), drag & drop context messages | All copy follows the active catalog; with `wire-lang=fa` it shows Persian; the share summary and upload toasts pick the right plural form |
| Open the share-link dialog, an existing link's revoke flow, the file viewer/player (image, video, audio; error states), and a share-view page | All copy follows the active catalog; the expiry line, revoke confirm and viewer error states are translated |
| Open the admin panel (desktop): Users, Shared Folders, Permissions, Audit log, Registration, Connect, Invites, Reports cards — empty states, table heads, badges (You (admin), Upgraded, Must change password, role, sign-in state, access level, invite state), forms, placeholders, confirms, password dialogs, toasts | All copy follows the active catalog; with `wire-lang=fa` it shows Persian; transferring admin, deleting a user, closing a legacy login and revoking an invite each still work end-to-end |
| Run `node scripts/i18n-remaining.mjs public/js/files/` | 5 pre-existing counted literals: `upload.js` percent-format strings and `download.js`'s throw-only `Session expired`/`Download failed` (which the meter cannot recognize as throws) — English by convention, out of R5.3 scope |
| Run `node scripts/i18n-remaining.mjs public/js/settings/` | 0 counted literals (R5.3 complete) |
| Run `node scripts/i18n-remaining.mjs` | Prints the remaining per-file counts for later waves |
| Run `tests/ui/layout-matrix.playwright.mjs` and `tests/ui/dm-list.playwright.mjs` | Pass including the CSP assertion — catalogs fetch under `connect-src 'self'`, nav and settings render through `t()` |
| Run `npm run test:groups` | Failure set matches the environmental baseline |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

---

## 26. RTL QA and bidi isolation (R5.4)

User-controlled text that sits next to other text on the same line is
now bidi-isolated: usernames, file/folder names and quoted content are
wrapped in `<bdi>` (direction resolved from their own content, never
influencing or perturbed by the surrounding text), and elements that
carry a single user string get `dir="auto"` where a sibling element
already had it. The sites (audited inventory): group member rows
(`chat/group-settings.js`), the key-verify "compare with {who}" spans
(`chat/dm.js`, `chat/group.js` — `dir="auto"` on the span that
`renderVerifyView` fills), the DM conversation preview
(`chat/dm.js` — parity with `chat/group.js`), the reply preview
("Replying to {name}", `chat/composer.js`), the report dialog title
(`chat/report-user.js`), the share dialog title and remove-access
confirm (`files/share.js`), the share-view "Shared by {name}" line
(`files/share-view.js`), the custom message-sound label
(`settings/settings-message-sounds.js`) and the auth screens
(`core/auth.js`: forced-password and unlock headings). Message bubbles,
text cards, pending-send previews and the composer textarea already
carried `dir="auto"` (R5.1–R5.3 sites, unchanged). `vendor/bidi-js.js`
is composer-caret machinery only — it is not a rendering fix and was
not touched.

| Step | Expected |
|------|----------|
| Create users with mixed names (e.g. `علی123`, `ali`, `1234علی`); open a group member list (desktop + phone) | Each username keeps its own direction on the row; the "you" badge and the role badge never jump across the name; removing/promoting a member still works |
| Open the group and DM key-verify panels | The safety-number prose reads correctly in both directions with a mixed-name member; the username never merges with "Compare these digits with" / "over a channel…" |
| Reply to a message, open the forward picker, report a user | "Replying to {name}" and "Report {name}" keep the name's direction; quoted text in the reply preview renders per its own content |
| Share a folder/file with a mixed name; open the share-view page | Dialog title and "Shared by {name} · {expires}" read correctly; the name does not drag the comma/date with it |
| Upload a message sound with a mixed name; check Settings > Message sounds | "Custom · {file name}" keeps the file name's direction |
| Sign in as a user with a mixed name; forced-password and unlock screens | "Welcome back, {name}" and the hint's bold name keep their direction |
| Conversation lists (DM + group): mixed-name peer with an English/Persian last message | Name and preview each render per their own content; no character-order jumps at the name/preview boundary |
| Run `node --test tests/groups/group-roles-ui.test.mjs` | Passes — includes the named assertion that member usernames are `<bdi>`-isolated |
| Run `npm run test:groups` | Failure set matches the environmental baseline (18 Chromium-harness failures) |
| Run `node --test tests/csp-xss-render.test.mjs` and `tests/xss-sink-guard.test.mjs` | csp-xss-render passes (element-count pinning unaffected — no `<bdi>` was added inside reactions/reply builders); sink-guard's only failure is the pre-existing electron-client-copy one, byte-identical to a clean tree |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

---

## 27. i18n catch-up wave 4f (R5.3)

The meter (`scripts/i18n-remaining.mjs`) counts prose-like literals, but
waves 1–4e left user-facing strings it could not see: text assembled
inside template literals with interpolated values — typing indicators,
empty states built through `emptyState()`, and `title`/`aria-label`/
`placeholder` attributes on buttons built by interpolation. Wave 4f
audited every wave-4 file plus `ui/new-chat-fab.js` by hand and extracted
the remainder: ~126 new keys (catalog 849 → 975 per language), keyed
under `chat.verify.*`, `chat.chrome.*`, `chat.list.*`, `chat.typing_*`,
`chat.reply.*`, `settings.background.preview.*`, `settings.shortcuts.*`
and `ui.fab.*`. Wherever the English wording matched an existing key
exactly — even across domains — the existing key is reused
(`settings.cancel`, `files.close`, `files.create`, `files.you`,
`files.try_again`, `files.done`, `files.remove`, `files.add`,
`files.volume`, `files.download`, `files.play`, `chat.dm.back`,
`chat.dm.report`, `chat.dm.no_one_found`, `chat.dm.unable_to_decrypt`,
`chat.dm.search_messages`, `nav.groups`,
`settings.categories.message_sounds`,
`chat.messages.reply`/`forward`/`copy_text`/`delete`/`actions_aria`/
`forwarded`/`kind_attachment`, `chat.forward.button`,
`chat.group.make_admin`/`remove_admin`/`transfer_ownership`/
`transferring`/`leave`/`leaving`).

Scope: user-facing text only. Internal throws, `console.*` output and
server-derived `e.message` pass-throughs stay English (the convention of
waves 1–4e). The three group-attachment validation errors
(`chat.group.file_too_large`, `chat.group.caption_too_long`,
`chat.group.envelope_too_long`) are the deliberate exception:
`uploadStagedFile`'s catch puts `e.message` on the staging chip and its
toast, so they are user-visible and translated at throw-construction
time. `tests/groups/group-attachment-envelope.test.mjs` ("the refusal
names the limit and the number of characters that are allowed") and
`group-attachment-ui.test.mjs` ("the send path refuses an empty file and
an over-cap file before reading anything") now seed the English catalog
via `tests/_i18n-seed.mjs` so their message assertions see the wording
the browser renders; `group-attachment-hostile.test.mjs` already did.

Sites (audited inventory): `chat/group.js` (typing indicator in all
three forms, group-list chrome and empty/error states, role preview,
new-group dialog, listbox label, key-verify panel, composer bar, search
placeholder, member-remove aria, fallback name),
`chat/group-settings.js` (transfer/delete/rename dialogs, member rows —
the "you" badge now renders `files.you`, capitalized — role badges via
a `roleLabel()` resolver, add-member picker, danger zone, more-actions
menu), `chat/dm.js` (conversation header/search/empty states, new-message
picker, key-verify panel, thread composer bar, both "Edited" flag
positions, "Unable to decrypt", typing), `chat/composer.js` (staging
chips, reply/edit previews, rate-limit toast), `chat/thread.js`
("Forwarded" badge, message-actions toolbar, undecryptable toast),
`chat/presence.js` ("Online"/"Offline" — every consumer renders through
it), `chat/forward.js`, `chat/report-user.js`, `chat/search.js`,
`chat/message-body.js`, `chat/reply.js`, `chat/group-attachments.js`
(download buttons, error row, validation errors), `files/share-view.js`,
`files/links.js`, `files/share.js`, `settings/settings-message-sounds.js`,
`settings-shortcuts.js`, `settings-bubble-gradient.js`,
`settings-security.js`, `settings-appearance-custom.js` (the
PHONE_SCREEN preview; the demo name "Alex", the times and the avatar
letter stay demo data), and `ui/new-chat-fab.js` (new `t` import).

| Step | Expected |
|------|----------|
| Switch the device language to Persian (Settings > Language) and reload | The surfaces below render Persian copy; English remains the fallback |
| Open the group list, its empty/error states and the new-group dialog | Header, search placeholder, empty states, dialog labels and buttons follow fa |
| Open a group: typing indicator (second account), key-verify panel, group settings (rename, transfer ownership, delete, add people), member list | All follow fa; the member "you" badge reads "You"; transfer/delete confirms show the typed name |
| Open a DM: conversation list, empty states, new-message picker, key-verify panel, thread; send from a second account and watch the typing line | All follow fa |
| Composer: reply, edit a message, stage a too-large file | Reply/edit previews and the staging chip's error text follow fa; the chip shows the translated validation error |
| Forward a message; report a user; open thread search | Picker title/search/footer, report dialog and search bar follow fa |
| Open a share-view link (valid and invalid), the share dialog | Cards, "Shared by" line, buttons and the unavailable card follow fa |
| Settings: message sounds, shortcuts, bubble gradient (other-users row), security verification code, custom-background preview | All follow fa |
| New-chat FAB (bottom bar) | Menu items and tooltip follow fa |
| Run `node --test tests/i18n.test.mjs` | Passes — includes the named assertion that the fa catalog mirrors en's keys in order |
| Run `node --test tests/groups/group-attachment-envelope.test.mjs tests/groups/group-attachment-ui.test.mjs tests/groups/group-attachment-hostile.test.mjs` | Pass — the seeded English catalog renders the translated error wording |
| Run `node scripts/i18n-remaining.mjs public/js/chat/ public/js/settings/ public/js/ui/` | 0 counted literals |
| Run `npm run test:groups` | Failure set matches the environmental baseline |
| Run `npm run test:docs` | 3/3 |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

---

## 28. Remember-me security disclosure (R0.6)

| Step | Expected |
|------|----------|
| Open the login card (sign-in mode) | Below the "Remember me on this device" checkbox: "Keeps your decryption key on this device so you don't have to unlock again. Don't use on shared computers." |
| Open the unlock screen for a remembered user | Same sentence below the checkbox |
| Switch the language to Persian and repeat both | The sentence renders in Persian (fa catalog), mirrored correctly in RTL |
| Tab to the checkbox | The screen reader reads the checkbox label AND the disclosure sentence (aria-describedby link) |
| Register mode | No checkbox, no disclosure (registration has no remember-me) |
| Run `node --test tests/auth-remember-disclosure.test.mjs` | 3/3 pass |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

---

## 29. Own bubbles hide the sender name (R0.4)

| Step | Expected |
|------|----------|
| Send a message in a group you are in | Your own bubble shows the time but NO name above it |
| Look at another member's message in the same group | Their name (with their colour class) is above their bubble, as before |
| Open a group with an old history and scroll | Existing messages keep their names (except your own) |
| Send in a DM | Unchanged — DM bubbles behave exactly as before this change |
| Run `node --test tests/groups/group-roundtrip.test.mjs` | Pass — asserts Bob sees Alice named and Alice's own confirmed row has no name |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

---

## 30. Recipient has no identity key (R0.2, F-001)

| Step | Expected |
|------|----------|
| Open a DM with a user who has never signed in on any device | After a moment, an informational banner under the thread header: "<name> hasn't signed in on any device yet, so messages can't reach them until they do." |
| Type a message and hit Send in that conversation | The optimistic row flips to an EXPLANATION ("This contact hasn't signed in on any device yet — they can't receive messages until they do.") with NO Retry button — words stay recoverable from the draft |
| A peer who HAS signed in | No banner; sends behave exactly as before |
| Network drops while opening a DM with a signed-in peer | No false "hasn't signed in" banner (only a definitive 404 counts); the next open retries |
| Persian locale | Banner renders in Persian, name isolated (no bidi bleed into surrounding text) |
| Run `node --test tests/peer-key-status.test.mjs tests/pending-send.test.mjs` | 17 tests pass (cache semantics incl. "a 500 is NOT evidence of a missing key", banner rendering, reason surfaces) |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

---

## 31. WebSocket origin gate (R7.7, F-007)

Backend-only; verified with curl plus the app still connecting normally.

| Step | Expected |
|------|----------|
| `curl -i "http://SERVER/socket.io/?EIO=4&transport=polling" -H "Origin: https://evil.example"` | 403 (or similar 4xx), no `0{...}` handshake body |
| Same request without the Origin header | 200 with a `0{"sid":...}` handshake — non-browser clients keep working |
| Same request with `-H "Origin: wire-bundled://app"` | 200 handshake with an `Access-Control-Allow-Origin: wire-bundled://app` header |
| Open the app normally in a browser (desktop + mobile) | Socket connects; presence and messages still arrive live |
| Run `node --test tests/socket-cors-bundled.test.mjs` | 15 tests pass (T7–T11 are the gate) |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

---

## 32. Message formatting (R6.1, F-018)

Receive-side only — no composer change needed. Send plain text with markers and verify the RECEIVER renders them.

| Step | Expected |
|------|----------|
| Send `**bold** _italic_ \`code\` and ```js\nconst x = 1;\n``` from another account | Bold, italic, inline code and a highlighted fenced block render; fence markers are not shown |
| Send `snake_case_name` and `unclosed ** marker` | Rendered literally (word-boundary + unclosed-marker rules) |
| Send `**see https://example.com**` | The link works INSIDE bold |
| Send `**<img src=x onerror=alert(1)>**` | Shows as escaped text; nothing executes |
| Send a 600+ character message containing markers | The collapsible text card renders the same formatting |
| An undecryptable row | Stays plain text, never formatted |
| Old client receiving a new client's markers | Sees raw asterisks (accepted degradation) |
| Run `node --test tests/csp-xss-render.test.mjs` | All tests pass (R6.1 section: 9 tests) |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

---

## 33. Link handling — hostname chips + suspicious-link confirmation (R6.5, F-020)

| Step | Expected |
|------|----------|
| Receive a message with `https://example.com/deep/path` | A hostname chip (`example.com`) appears next to the link; destination is visible without hovering |
| Receive `www.example.com` | The chip shows the RESOLVED host (`www.example.com`), not what was typed |
| Receive `https://paypa1.com/login` (lookalike) | The link is amber-tinted; clicking it opens an "Open external link?" confirmation naming the lookalike relation; nothing opens until confirmed |
| Cancel that confirmation | Nothing opens |
| Confirm it | Opens in a new tab; the original app never navigates away |
| Receive `https://xn--80ak6aa92e.com` (punycode) | Same confirmation flow, punycode wording |
| Receive `https://google.com` (a real listed domain) | NO confirmation — real domains and their subdomains (`mail.google.com`) are never flagged |
| Keyboard: Tab to a suspicious link, press Enter | Confirmation appears; Escape cancels |
| Screen reader on a suspicious link | Reads as a link; the confirmation dialog announces properly |
| A 600+ char message with links | Text card renders chips the same way |
| Run `node --test tests/link-safety.test.mjs` | All tests pass (12 tests) |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

---

## 34. Disappearing messages (R6.3)

### Setting

| Step | Expected |
|------|----------|
| Open a DM, header clock button | Menu opens with Off / 1 hour / 24 hours / 7 days / Custom… |
| Choose 1 hour | Menu closes; button lights up; tooltip says "Messages disappear after 1 hour" |
| Reopen the conversation after closing the app | Setting persists (server is authoritative) |
| Change it on device B, device A has the conversation open | System notice appears in A's thread: "Messages in this conversation disappear after 1 hour" |
| Turn it OFF | Notice retires; button dims; messages no longer disappear |
| Group header, as a plain member | Menu opens READ-ONLY: current value + "Only owners and admins can change this setting" |
| Group header, as owner/admin | Full menu available; changes apply for every member |
| Custom duration | Hours input validated inline (1–8760); out-of-range shows an inline error and keeps the menu open |
| Conversation list rows | A clock glyph with the duration appears next to the mute marker on conversations with a timer |
| Keyboard: open menu, Tab, Enter / Escape | Items reachable, choice applies, Escape closes and refocuses the trigger |
| Screen reader on the trigger and menu items | Announced as a menu with the current state |
| Android push, timed conversation | Title-only notification (no message preview body) |

### Expiry

| Step | Expected |
|------|----------|
| Send a message into a 1-hour conversation | Row shows a countdown label (e.g. `59m`) beside the timestamp |
| Wait past expiry (or set a short custom TTL) | Row disappears from the thread within ~a minute of expiry, without reloading |
| Same, with the conversation closed | Reopening shows no expired rows |
| Search within a timed conversation | Expired rows never appear in results |
| Unread badge, timed conversation with expired incoming messages | Expired rows never count unread |
| Attachment message expiring | Decrypted bytes and blob URLs are gone (no re-download possible before the server delete event) |
| Edit a message, then let it expire | Edit never re-stamps or extends expiry |
| Run `node --test tests/chat-expiry.test.mjs tests/chat-timers.test.mjs` | All tests pass (5 + 11) |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

---

## 35. Saved messages (R6.7)

### Pinned row + save action

| Step | Expected |
|------|----------|
| Open the DM list, before any save | A pinned "Saved messages" row sits at the top with the bookmark glyph |
| Hover/keyboard-focus a message in any DM, open the action bar | A bookmark button appears next to forward (text messages only; attachments and undecryptable rows have none) |
| Click it on a text message | "Saved" toast; the Saved messages row's preview updates to that text |
| Open the Saved messages row | Header shows the bookmark glyph + "Saved messages" (no peer name); no Block / Report / Verify buttons; no presence line; no timer or mute controls; composer placeholder says "Saved messages" |
| Save from a saved message itself | Works like any other save (a copy is stored) |
| Open a second device while saving on the first | The message appears in both conversations lists; unread badge on Saved messages counts until opened |
| Search conversations for "Saved" | The pinned row is findable before the first save |
| Keyboard: Tab to the row, Enter | Opens the conversation; Escape returns to the list |
| Screen reader on the save button and the row | Announced with their labels ("Save to Saved messages", "Saved messages") |

### Flag + server behaviour

| Step | Expected |
|------|----------|
| Admin CLI: flip `saved_messages_enabled` off, save a message | Refused ("You can't message yourself"); no row stored |
| Flip it back on | Saving works again without a deploy |
| Try setting a disappearing timer on Saved messages | Refused — saved messages persist (server refusal is intentional) |
| Save on Android with the app backgrounded | NO lock-screen notification (push suppressed for self-conversations) |
| Run `node --test tests/saved-messages-server.test.mjs tests/chat-saved-messages.test.mjs` | All tests pass (11 + 3) |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

---

## 36. Group description + invite links (R6.9)

### Owner / admin surfaces

| Step | Expected |
|------|----------|
| Open a group you own; open Settings | A description field with a 500-char counter sits above the member list, plus "Invite links" and "Join requests" sections |
| Type a description, Save | "Description updated" toast; the field keeps the value; closing and reopening shows it |
| Clear the description, Save | The list subtitle disappears |
| Invite links → choose policy, optional label / max uses / expiry → Create link | "Invite link created" toast; the link appears exactly once in a read-only box with a Copy button; the list underneath gains the row (state Active, uses 0/∞, label, creator) |
| Reopen Settings after copying | The link box is gone (shown once); the link row is still in the list |
| Revoke an active link (confirm dialog) | The row stays in the list marked "Revoked" with no Revoke button; the link now answers with the generic invalid-link failure |
| Join requests section after a pending request | Requester avatar + username with Approve / Decline buttons |
| Approve a request | "{name} was approved" toast; the requester appears in the member list; the request row disappears |
| Decline a request | The row disappears; the requester can request again |

### Joiner flow

| Step | Expected |
|------|----------|
| As a plain member, open Settings | No description editor (a read-only paragraph shows when one exists); NO Invite links or Join requests sections |
| Signed out, open an approve-mode invite URL | The `?invite=` param is stripped from the address bar immediately; after logging in: "Request sent to the group admins" toast and the groups LIST (not the group) |
| A pending requester opens the group | Not possible — they are not a member yet |
| Signed out, open a direct-mode invite URL, log in | "You joined {name}" toast and straight into the group thread |
| Already a member, open the same direct link again | Idempotent: lands in the group, no duplicate membership, no error |
| Open a used-up / revoked / expired / bogus link | ONE generic toast ("That invite link is invalid or no longer usable"); the app stays usable; nothing joined |
| Refresh the page after joining through a link | No second join attempt |

### Description propagation

| Step | Expected |
|------|----------|
| Owner saves a description | The group list row shows it as a subtitle under the name on every device with the group open |
| Owner edits it again while a second device has the group open | The second device's subtitle updates without a reload |
| A member opens Settings for that group | They see the description as a read-only paragraph (no editor, no save button) |

### Viewports / a11y / motion

| Step | Expected |
|------|----------|
| 390px phone viewport: open group Settings | Both sections render and scroll; no sideways scroll anywhere on the page |
| Keyboard: Tab through the create-link form and the request buttons | Every control reachable and operable; Enter activates buttons; Escape closes the dialog |
| Screen reader | Labels announced (description field + char count, policy select, Approve/Decline/Revoke buttons); toasts announced |
| System reduced-motion | No animations appear (the feature adds none); nothing shifts |

### Automated

| Check | Result |
|-------|--------|
| `node --experimental-test-module-mocks --env-file=tests/test.env --test tests/group-invite-ui.test.mjs tests/groups/group-invites.test.mjs` | 14 + 14 tests pass |
| `CHROMIUM_DIR=... PW_USE_BUNDLED=1 node --env-file=tests/test.env tests/ui/group-invites.playwright.mjs` | approve / direct / desc / invalid / phone all pass |
| `npm run test:docs` | claims + facts citations resolve |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

---

## 37. Group @mentions (R6.2)

### Composer autocomplete

| Step | Expected |
|------|----------|
| In a group, type `@` + the first letters of a member's username | A suggestion popup appears listing prefix matches (keyboard focus stays in the input; self never appears) |
| Press ArrowDown / ArrowUp, then Enter | The active row moves; Enter inserts `@username ` and moves the caret after the space |
| Press Escape with the popup open | The popup closes and the typed fragment is left untouched |
| Click a suggestion row with the mouse | The same insertion happens; focus returns to the input |
| Type `@` + a fragment with no matches, or `@` mid-token | No popup |

### Chips

| Step | Expected |
|------|----------|
| Send `@bob hello` in a group | Your bubble shows a chip for @bob; the recipient's client shows the same chip |
| Send `@nobody` (not a member) | Plain text, no chip |
| Send `**hi @bob**` | The chip renders inside the bold span |
| Send a message with `@bob` inside a code span | The token stays literal inside the code styling |
| A member changes their username; view an old message | The old `@name` renders as plain text (documented limit) |

### Mute bypass

| Step | Expected |
|------|----------|
| Mute a group (header mute control), then another member sends a plain message | No notification / sound |
| The other member sends `@you check this` while the group is muted | A notification (and sound) still arrives on web/Electron |
| Same flow on the Android APK | No notification — mute stays absolute on native builds |
| A message mentioning someone else while muted | No notification |

### Viewports / a11y / motion

| Step | Expected |
|------|----------|
| 390px phone viewport: open the popup | Visible above the input, no sideways scroll |
| Keyboard-only: Tab to the input, type, navigate, accept | All operable without a mouse; aria-expanded / aria-activedescendant announced |
| System reduced-motion | No animation anywhere (the popup appears instantly) |

### Automated

| Check | Result |
|-------|--------|
| `node --experimental-test-module-mocks --env-file=tests/test.env --test tests/groups/group-mentions.test.mjs tests/mentions.test.mjs` | 10 + 10 tests pass |
| `CHROMIUM_DIR=... PW_USE_BUNDLED=1 node --env-file=tests/test.env tests/ui/group-mentions.playwright.mjs` | chip / autocomplete / mute-bypass / phone all pass |
| `npm run test:docs` | claims + facts citations resolve |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

---

## 38. Link previews (R6.6)

### Setting

| Step | Expected |
|------|----------|
| Settings → Notifications → Link previews (default off) | Toggling on enables previews for messages you send; off leaves plain links |

### Previews on

| Step | Expected |
|------|----------|
| Send a message with a trusted-site URL (e.g. wikipedia.org, github.com) | A card appears below the bubble with the page title, description, and hostname; the recipient's client shows the same card |
| Send a message with a non-allowlisted URL | Plain link only, no card, send is not delayed or failed |
| Send a message with a URL whose page is slow or errors | Message still sends; no card |
| Open a preview card's title | Opens the URL in a new tab (the recipient's browser never fetched it before this click) |
| Send a message with two URLs | Only the first URL gets a card |

### Previews off

| Step | Expected |
|------|----------|
| Send a message with a trusted-site URL | Plain link only (hostname chip per R6.5 still applies) |

### Viewports / a11y / motion

| Step | Expected |
|------|----------|
| 390px phone viewport: open a card | Fits the bubble width, no sideways scroll |
| Keyboard-only: Tab to the card title, Enter | Opens the link; the card is a normal link in tab order |
| System reduced-motion | No animation anywhere (the card appears instantly) |

### Automated

| Check | Result |
|-------|--------|
| `node --env-file=tests/test.env --test tests/previews/preview.service.test.mjs` | 9 tests pass |
| `node --experimental-test-module-mocks --env-file=tests/test.env --test tests/link-preview.test.mjs` | 9 tests pass |
| `CHROMIUM_DIR=... PW_USE_BUNDLED=1 node --env-file=tests/test.env tests/ui/link-previews.playwright.mjs` | card / off / phone all pass |
| `npm run test:docs` | claims + facts citations resolve |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

---

## 39. Polls (R6.8)

### Creation

| Step | Expected |
|------|----------|
| Tap the poll button in a DM or group | A dialog opens: question field + two option fields |
| Add / remove options (2–10) | Rows add/remove; submit refuses <2 options, duplicates, or an empty question |
| Create a poll | The message posts with the question as text and a card below it listing the options with zero counts |

### Voting

| Step | Expected |
|------|----------|
| Click an option | Your vote lands; the count increments on both clients; your option is highlighted |
| Click a different option | The count moves (latest vote wins) |
| Another member votes | Their count increments on your client without a reload |
| Vote on a poll in a group you are not looking at | It is only counted when the group is opened (aggregation is per-client) |

### Edge cases

| Step | Expected |
|------|----------|
| Forward a poll message | The card renders with fresh results (votes reference the original message id) |
| 390px phone viewport: open a card | Fits without sideways scroll; options are tappable |
| Keyboard-only: Tab to an option, Enter | Vote lands; `aria-checked` announces the selected option |
| System reduced-motion | No animation anywhere (the card appears instantly) |

### Automated

| Check | Result |
|-------|--------|
| `node --env-file=tests/test.env --test tests/polls.test.mjs` | 6 tests pass |
| `CHROMIUM_DIR=... PW_USE_BUNDLED=1 node --env-file=tests/test.env tests/ui/polls.playwright.mjs` | create-vote / dm-poll / phone all pass |
| `npm run test:docs` | claims + facts citations resolve |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

---

## 40. Forwarding attachments (R3.3 extension)

| Step | Expected |
|------|----------|
| Send an image to a contact, then forward it to another contact | The recipient sees the image and the Forwarded label; name, mime and dimensions preserved |
| Forward a generic file (e.g. .txt) from a DM into a group | The group sees the file and the Forwarded label |
| Forward an attachment with a caption | The caption carries the Forwarded label; an empty caption shows the label with no empty text line |
| Forward a voice message | The voice flag is preserved (plays as a voice message) |
| Forward from a timed conversation | The forwarded copy follows the TARGET conversation's timer, not the source's |
| Forward an attachment to a target over the upload limit, plus a group | The group succeeds; the over-limit target is reported in the result; the picker does not abort the whole forward |
| Forward to a group with attachments disabled | That target is skipped with a clear error |
| Poll rows | No Forward button on poll messages |

### Automated

| Check | Result |
|-------|--------|
| `node --env-file=tests/test.env --test tests/forward-attachment.test.mjs` | 4 tests pass |
| `CHROMIUM_DIR=... PW_USE_BUNDLED=1 node --env-file=tests/test.env tests/ui/forward-attachments.playwright.mjs` | image-dm / file-group / text-group / over-limit / poll-hidden all pass |
| `npm run test:docs` | claims + facts citations resolve |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

---

## 41. Sessions (multi-session management)

| Step | Expected |
|------|----------|
| Settings > Sessions (right after Security) with two signed-in devices | Both rows listed; current device badged "This device"; created/last-active relative time, exact time on hover |
| Sign out one device | Confirm dialog; that device's next request 401s and it lands on the login screen with "You were signed out from another device"; the other device keeps working |
| Sign out all other devices | Confirm; this device stays signed in; others are signed out |
| Sign out everywhere | Confirm; this device returns to the login screen |
| Change password on one device | All other devices are signed out; this device stays signed in with a fresh session |
| Log in 21 times | Only the newest 20 sessions remain active; the oldest is revoked |

### Automated

| Check | Result |
|-------|--------|
| `node --env-file=tests/test.env --test tests/sessions-api.test.mjs tests/sessions-service.test.mjs tests/sessions-migration.test.mjs tests/logout-all-http.test.mjs` | all pass |
| `CHROMIUM_DIR=... PW_USE_BUNDLED=1 node --env-file=tests/test.env tests/ui/sessions.playwright.mjs` | list / revoke-one / forced-signout-message / revoke-others / sign-out-everywhere all pass |
| `npm run test:docs` | claims + facts citations resolve |

☐ Chrome ☐ Firefox ☐ Safari ☐ APK ☐ Electron

---

## Sign-off

| Platform | Tester | Date | All checks passed? |
|----------|--------|------|---------------------|
| Chrome | | | ☐ |
| Firefox | | | ☐ |
| Safari | | | ☐ |
| Android APK | | | ☐ |
| Electron | | | ☐ |

**No merge until all five columns are checked.**