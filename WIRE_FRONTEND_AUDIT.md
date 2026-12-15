# Wire Frontend Audit Journal (corrected edition)

> Original journal was produced by a heavily quantized local model (Qwen4 35B-A3B IQ1_M, 200K ctx).
> This edition was re-checked claim-by-claim against the real source: repo `zen-ith4/wire`, branch `apple`, commit `a0cc4ec`, `package.json` version 1.3.6.
> Items marked **[verified]** were re-checked in code in this pass. Items marked **[live-only]** come from the original live browser session and were NOT re-run. Items marked **[unverified]** are still open.
> The roadmap built on this file is in `WIRE_FRONTEND_ROADMAP.md`.

## 0. Correction log (what was wrong in the original and what changed)

### 0.1 Factual errors against the code

| # | Original claim | What the code actually says | Effect |
|---|---|---|---|
| C1 | F-013: group roles / rename / avatar need new backend endpoints ("Complexity High", §11 and §12) | Backend already exists: `PATCH /api/groups/:id` (rename), `POST /api/groups/:id/avatar`, `POST` and `DELETE /api/groups/:id/admins/:userId` (promote/demote), `POST /api/groups/:id/transfer-ownership`, `DELETE /api/groups/:id` (routes/groups.routes.js:80-86). The frontend even has `handleGroupUpdated()` (group.js:1658) and the server emits role/ownership events. The only thing missing is the UI: group.js calls only members add/remove/leave. | F-013 is now **frontend-only** for roles, rename, avatar, transfer, delete. Only *description* (no column in `groups`: only `name`, `avatar_path`) and *invite links* need backend. Effort High -> Medium. |
| C2 | F-010: "no group notification controls" | Worse and different: `notification-manager.js` exports only DM functions (`shouldNotifyDM`, `maybeNotifyDM`); `push.service.js` has zero group references; dm.js is the only caller. **Group messages produce no notification at all**, so there is nothing to mute yet. | F-010 is now "group notifications do not exist" (build notifications first, then mute). |
| C3 | F-007: "documented defense broken" | `docs/SECURITY_CLAIMS.md` only claims (a) the bundled origin is a CORS allowance, not authentication, and (b) hostile origins get no ACAO on the polling transport. It never claims WebSocket-upgrade origin enforcement. Code reading is consistent with the finding (`allowRequest` checks IP only, `cors` option is HTTP-only); I did not re-run the curl. | Downgraded P2 -> P3, reclassified as backend hardening, out of frontend scope. Not a "broken documented control". |
| C4 | §11/§12: forwarding needs a "BE forward endpoint (re-encrypt)" | Under E2EE the server only holds ciphertext. Forwarding must be done in the client: decrypt, re-encrypt for the new recipient, send through the existing `POST /api/dm/messages` or group send. | Forwarding is **frontend-only** (plus an envelope-compat decision). |
| C5 | §11: message search needs a "BE search endpoint"; §12 says client-side | Self-contradictory. Server-side search is impossible under E2EE. Backend has zero search code. | Search is frontend-only; the real question is whether to persist decrypted text. |
| C6 | §12: saved messages "could reuse DM-to-self pattern" | `dm.controller.js:468-469` rejects messaging yourself with 400. | Saved messages need a backend change or a different design. |
| C7 | Tech stack: "React 18 in deps (need to confirm where used)", "htm likely" | No `react`/`htm`/`preact` import anywhere in `public/js` (outside vendor). `react` and `ink` are for the TUI. The web client is plain vanilla ES modules with `innerHTML` templates + a delegated `data-action` registry (ui/actions.js). | Resolved. |
| C8 | "delivery ticks" / "multi-state delivered/read" | `dmTicksHtml` (dm.js:2658) has exactly two states: Sent and Read. There is no "Delivered". | Documented as two-state. |
| C9 | Pagination: "dm.js IntersectionObserver auto-loads older" (implied for all chats) | True for DMs only. Groups share `thread.js`, which uses a manual "Load more" row (`buildLoadMoreEl`). "Jump to latest" exists only in dm.js:1934. | New parity finding F-031. |
| C10 | "Own sender name shown" (observed in DM) | Also true in `thread.js` (group rows render `.chat-sender` for own messages). | Confirmed in both. |
| C11 | Competitor matrix: Signal has no mentions / polls / stickers; Signal "pinned notes"; Telegram scheduled = "premium-ish" | From my own knowledge (not re-searched): Signal supports @mentions in groups, added polls in 2025, and has stickers and GIF search; its self-chat is "Note to Self". Telegram scheduled messages are free. | Matrix corrected below, marked "verify before quoting". |
| C12 | "140 JS files, ~78K lines" | 135 first-party JS files + 7 vendor files; the large-file line counts (composer 4617, dm 3560, theme 3477, voice-message 2903, auth 2902, attachments 2673, group 1674) are exact. The 78K total was not re-counted. | Dropped the unverified total. |
| C13 | Phase C estimates in "weeks 1-12" | No basis for the numbers (README says the owner planned to finish by end of 2026, which is now). | Replaced with effort sizes (S/M/L/XL) in the roadmap. |

### 0.2 Internal contradictions fixed

| # | Contradiction | Resolution |
|---|---|---|
| I1 | Header says phases 0-4c complete, "Final Checkpoint" says phases 0-3 and lists search/virtualization/admin as future work | Final Checkpoint removed; header is authoritative. |
| I2 | ID collisions: Phase 4 notes call forwarding F-015, RTL F-016, link previews F-017; the master table says drafts F-015, forwarding F-016, RTL F-017, link preview F-020 | The master table (section 3) is canonical; see ID map in section 11. |
| I3 | F-009 shown as "Likely/open" and F-011 as "Dead code?/Unverified" in Phase 3 notes, but resolved later | Both are RESOLVED (not bugs). |
| I4 | F-012 and F-025 are the same finding; F-010 and F-029 overlap | F-025 merged into F-012. F-029 merged into F-010. `F-029a` renamed F-030. |
| I5 | Disappearing messages: P1 in the competitive table, P2 in F-021 and the ranked list | P2 (strategic) everywhere. |
| I6 | Message search "❓ unverified, P1 if missing" in the matrix while F-014 is "Confirmed absent" | Matrix updated: absent. Same for link previews, mentions, chat folders (no evidence), multi-device UI. |
| I7 | §2 "Partially implemented / unverified" lists search/forward/etc., but Phase 4 confirmed them absent | Moved to Confirmed ABSENT. |
| I8 | T-ADMIN-1 / "Well-implemented" say admin is "not live-testable", Phase 4c live-tested it | T-ADMIN-1 superseded; admin panel is live-tested. |
| I9 | §7 and §15 say virtualization / search / viewer / voice are "not tested", but F-028, T-IMG-1, T-VOICE-1 cover them | Lists reconciled (voice remains source-only). |
| I10 | §12 says the group role column exists yet F-013 says no role API exists | Both fixed by C1. |
| I11 | Roadmap put a P1 (group notifications) in Phase B after other P1s in Phase A | Roadmap re-ordered by real dependency (see roadmap file). |
| I12 | Executive summary lists the socket origin issue as a dominant frontend gap | Moved out of frontend scope (C3). |
| I13 | "Estimated coverage ~95%" | Unsupported; replaced by "source sweep complete, live coverage partial". |

## 1. Audit metadata

- Project: Wire v1.3.6, commit `a0cc4ec`, branch `apple` [verified: same commit as audited].
- Original audit ran against a checkout at `/home/mkop/WIre-android` on a dev server (:3003).
- Scope: web frontend in `public/` (vanilla ES modules, no build step, served by Express; wrapped by Capacitor for Android and by Electron). Both wrappers are stale per README.
- Status: source sweep complete; live coverage partial (desktop 1265px only).
- README states: UI/UX rough, E2EE "never tested on a real server", Electron/APK not updated.

## 2. Stack (corrected)

- Vanilla ES modules, template-string `innerHTML` rendering, one delegated click registry (`ui/actions.js`, CSP-safe `data-action`), no framework, no bundler.
- Realtime: socket.io client (vendored). Storage: localStorage (token per server origin), IndexedDB (`wire-e2ee-store`, `wire-attachment-cache`).
- Service workers: `sw.js`, `sw-manifest.js`, `sw-media-bundle.js` (E2EE media streaming).
- 8 font families bundled: AnthropicSansDisplay/Text, Inter, NotoSans, OpenSans, Poppins, Roboto, Vazirmatn (the original's "9 options" count came from the live select dump; not re-checked).
- Project rules that constrain any frontend work: strict CSP (no inline handlers), every HTML sink must be escaped and listed in `docs/XSS_SINK_INVENTORY.md`, security claims need a named test (`CLAUDE.md`, `npm run test:docs`).

## 3. Summary

Wire's web client is a functional, security-conscious vanilla SPA: E2EE DMs and groups with send/edit/delete/reply/reactions, two-state ticks (Sent/Read), presence, typing, key-trust UI, voice messages, E2EE attachments with an image viewer, a Drive-style Files area, a large Appearance settings surface, and a working admin panel.

The real gaps are:
1. **Group management UI is missing even though the backend supports it** (rename, avatar, promote/demote, transfer, delete): the cheapest high-value win in the whole audit.
2. **Group messages generate no notifications at all**, and there is no per-conversation mute.
3. No block/report (frontend and backend both absent).
4. Missing baseline chat features: message search, forwarding, drafts.
5. RTL/i18n: Persian font is bundled but the layout is LTR-only and all strings are hardcoded English.
6. Unverified quality areas: real mobile/tablet layout, keyboard-only navigation, contrast, touch targets, voice flow.

Verdict: solid foundation; the next step is to use the backend that already exists and to verify mobile/RTL/a11y on real devices before adding new feature surface.

## 4. Feature inventory

**Works** (live and/or source): login, forced password change, server-scoped JWT, remember-me unlock key; DM send/edit/delete/reply/reactions (223 emoji with search), Sent/Read ticks, presence, date separators and unread marker, hover action toolbar (Reply / Edit / React / Copy / Delete), swipe-reply and tap-reveal modules, DM key-verify button and key-trust banners; groups (create, member list with owner/admin/member badges, add members with partial-failure toast, remove with confirm, leave with key cleanup, typing, trust banner); Files (folders, share, upload, dropzone, sort, share-link landing); Settings (Appearance, Profile, Notifications [DM only], Message sounds, Security with Email 2FA, Keyboard shortcuts, Account); voice recording (5 min cap); image viewer; mobile shell (bottom tab bar); admin panel (users, folders, permissions, audit, WireGuard; live-tested).

**Confirmed ABSENT [verified by grep in this pass for search, drafts, forward, mention, mute, block/report, i18n]:** message search, draft persistence, forwarding, @mentions, rich-text formatting, link preview cards, disappearing messages, saved messages, polls, per-conversation mute, group notifications, block/report (also absent in backend), session/device management UI, language selection, group rename/avatar/role/transfer/delete UI.

## 5. Findings (canonical IDs)

Legend: **Where** = FE (frontend only), BE (needs backend), FE+BE.

| ID | Title | Priority | Where | Status |
|---|---|---|---|---|
| F-001 | DM to a user who never logged in fails with a generic "Send failed" | P2 | FE (explain) / FE+BE (queue) | open, confirmed [live-only] |
| F-002 | Thread open but conversation absent from list until first successful message | P3 | FE | open (self-healing) |
| F-003 | Remember-me caches the derived unlock key in IndexedDB without saying so | P3 | FE (copy) | open [verified in code] |
| F-004 | Token persists across reload; identity unlock does not (by design) | note | n/a | note |
| F-005 | Avatar 404 requests for users with no avatar | P3 | FE | open |
| F-006 | New-chat picker lists the whole user directory | P3 | n/a | by design on a private server; confirm intent |
| F-007 | WebSocket upgrade ignores the Origin allow-list (JWT still required) | P3 | BE | open, hardening, out of FE scope |
| F-008 | Animations off by default | note | n/a | deliberate, accessible |
| F-009 | Custom-bg toggle disabled until an image is picked | - | - | RESOLVED, not a bug |
| F-010 | Group messages never notify; no per-conversation mute (merged with F-029) | P1 | FE then FE+BE | open, corrected |
| F-011 | settings-media.js looks orphaned | - | - | RESOLVED, live module |
| F-012 | No block or report user, FE or BE (merged with F-025) | P1 | FE+BE | open [verified] |
| F-013 | Group management UI missing though BE exists | P1 | FE (BE only for description/invites) | open, corrected |
| F-014 | No in-app message search | P1 | FE | open [verified] |
| F-015 | No draft persistence | P2 | FE | open |
| F-016 | No message forwarding | P1 | FE (+ envelope-compat decision) | open [verified] |
| F-017 | LTR-only layout despite Persian font | P2 | FE | open (151 physical-direction CSS declarations, 2 logical) |
| F-018 | No rich-text formatting | P2 | FE | open |
| F-019 | No @mentions | P2 | FE+BE (notify) | open |
| F-020 | No link previews (URLs only linkified) | P3 | FE+BE | open; privacy-sensitive |
| F-021 | No disappearing messages | P2 | FE+BE | open |
| F-022 | No saved messages | P3 | FE+BE (self-DM rejected by BE) | open |
| F-023 | No polls | P3 | FE | open |
| F-024 | Shortcuts cover only Alt+1/2/3 tab navigation | P3 | FE | open [verified] |
| F-026 | No session/device management UI | P2 | FE+BE | open |
| F-027 | No i18n system; strings hardcoded; dates use browser locale | P2 | FE | open |
| F-028 | No virtualization; DMs auto-paginate, groups need manual "Load more" | P3 | FE | open, measure first |
| F-029 | (merged into F-010) | - | - | merged |
| F-030 | Sidebar does not reflect an `is_admin` change until re-login | P3 | FE | open (was F-029a) |
| F-031 | Group threads lack DM parity: no auto-load-older, no "Jump to latest" | P2 | FE | new |
| F-032 | "Jump to latest" rendered in an empty DM; own sender name rendered above own bubbles | P3 | FE | open (micro-UX) |

(F-025 merged into F-012.)

## 6. Finding details

### F-001 Generic "Send failed" when the recipient has no identity key
`pending-send.js:126` renders "Send failed" + Retry with no reason. Root cause [live-only]: recipient never logged in, so `GET /api/me/identity-key/:id` returns 404 and the client cannot encrypt. After the recipient logged in, sending worked. Fix: detect the 404 at thread open and show a clear banner; queueing is a separate (BE+crypto) decision.

### F-003 Remember-me and key caching
`crypto/keys/unlock-key-store.js` stores the base64 PBKDF2-derived AES key in IndexedDB (`wire-e2ee-store`/`unlock-keys`, keyed by origin+userId) only when remember-me is on; Electron uses safeStorage instead. The checkbox does not tell users this.

### F-007 WebSocket origin (reclassified)
`config/socket.js` passes `cors.origin` (HTTP polling only); `allowRequest` checks the client IP only. WS upgrades therefore do not check Origin [code-reading, curl not re-run]. Mitigations are real: session-JWT `io.use` middleware (rejects media/password-change tokens, checks `is_active` and `token_version`). Docs do not claim WS origin enforcement. Fix (backend, small): reject WS upgrades whose Origin is not allow-listed and add a named test next to `tests/socket-cors-bundled.test.mjs`.

### F-010 Notifications (corrected)
`notification-manager.js` has DM-only logic; `dm.js:3079` is its only caller; `push.service.js` mentions no groups. So group messages notify nowhere (web, Electron, native push). Mute cannot be meaningful until group notifications exist. Local (web/Electron/sounds/badge) mute is frontend-only; suppressing native push needs a backend preference.

### F-012 Block / report
No block/report string in any FE file; no block/report route, table or service in the backend [verified]. Needs new BE (blocked pairs, enforcement on DM send and sockets, listing hidden from the picker) plus FE entry points (profile card, DM header, Settings list). Under E2EE a "report" must carry evidence chosen and attached by the reporter's client; the server cannot read messages. On a small self-hosted server "report to admin" is the realistic scope.

### F-013 Group management (corrected)
Existing FE: `openGroupSettings` (group.js ~1395-1529) = members list with role badges, add (sequential POST per user), remove (confirm), leave (confirm + key cleanup). Backend already supports rename, avatar, promote/demote (owner only), transfer ownership, delete group. A role change does not rotate the sender-key epoch (comment in groups.controller.js:313-317), clients refresh via `group:membership-changed` types such as `admin_promoted` and `ownership_transferred`. Kick rule: owner removes anyone; admin removes members only (`canRemove`).

### F-014 / F-016 / F-015 Search, forwarding, drafts
All absent [verified]. Only conversation-list search (`#dm-conv-search`) and the people picker search exist. Composer has no draft store (only a comment in pending-send.js about long drafts). Forwarding does not exist in the toolbar (`thread.js` builds Reply / reactions / Copy / Delete; DM adds Edit).

### F-017 / F-027 RTL and i18n
2 logical-property declarations versus 151 physical left/right declarations (most in `messages.css` 40, `settings.css` 17, `responsive.css` 15, `sidebar.css` 11, `files.css` 11); no `[dir=rtl]` selector; `<html lang="en">` hardcoded. `dir="auto"` is applied to message bubbles, composer and previews, so mixed-direction message text renders correctly while the app chrome never flips.

### F-028 / F-031 Long threads
DM: IntersectionObserver triggers `loadOlderDm`. Groups: shared `thread.js` with a manual load-more row. No windowing/virtualization anywhere. `core/perf.js` already provides opt-in timing (`localStorage wire_perf=1`) for measurement.

## 7. Testing log

| ID | Test | Result |
|---|---|---|
| T-RT-1 | Live socket DM delivery across two tabs | PASS (<8s) [live-only]. Earlier "no live delivery" was a pipe-only test proxy without WS upgrade, not an app bug. |
| T-RT-2 | Plaintext POST /api/dm/messages | PASS: 400 `DM_NOT_ENCRYPTED` [live-only] |
| T-GR-1 | Group creation | PASS [live-only] |
| T-GR-2 | Group message send via synthetic Enter | INCONCLUSIVE (test artifact); retest with real keypress |
| T-FL-1 | Files page | mostly solid [live-only] |
| T-KBD-1 | Alt+1/2/3 navigation | PASS [live-only]; 3 default shortcuts [verified] |
| T-IMG-1 | Image viewer | PASS (source + DOM) |
| T-VOICE-1 | Voice recording | source-only (no mic) |
| T-MOBILE-1 | Mobile shell | source-only |
| T-RESP-1 | Responsive | source-only; CDP emulation failed |
| T-ADMIN-1 | Admin panel | SUPERSEDED by Phase 4c: live-tested all views (users, folders, permissions, audit); test user promoted then reverted |
| T-PAGI | Pagination | DM auto, group manual [verified] |

Environment notes from the original session: the ego-browser build never fires `requestAnimationFrame` (monkey-patched for tests), so any animation or class-add gated on rAF looked dead there; verify visual issues in a real browser before filing. A harness cursor overlay shows stray "DeepSeek ... reading" text in screenshots; it is a tool artifact. Temp proxy `.audit-proxy2.js` should be deleted.

## 8. Strengths worth keeping

Motion system with `prefers-reduced-motion` enforced at CSS-variable level; consistent aria-labels and role semantics; confirm dialogs on destructive actions; partial-failure toasts; character counters; DM and group key-trust banners; server-scoped token key; strict CSP with delegated actions; large Appearance surface (accents, backgrounds, bubble gradients, fonts incl. Vazirmatn); admin audit log that never records message content.

## 9. Competitive matrix (corrected; competitor cells are from general product knowledge and must be verified before being quoted)

| Feature | Telegram | WhatsApp | Signal | Wire | Notes |
|---|---|---|---|---|---|
| Block | yes | yes | yes | **no (FE+BE)** | P1 |
| Report | yes | yes | yes | **no (FE+BE)** | P1, admin-routed |
| Disappearing messages | yes | yes | yes | no | P2 |
| Saved messages / notes | Saved Messages | Message yourself | Note to Self | no | P3 (self-DM rejected by BE) |
| Forward | yes | yes | yes | **no** | P1 |
| Reactions, reply, edit, delete | yes | yes | yes | **yes** | |
| Read receipts / typing / presence | yes | yes | yes (optional) | yes (2-state ticks) | |
| Group roles / rename / avatar | yes | yes | yes | **BE yes, FE no** | P1 |
| Group invite links | yes | yes | yes | no (BE+FE) | P3 |
| Polls | yes | yes | yes (2025) | no | P3 |
| Mentions | yes | yes | yes | no | P2 |
| Scheduled messages | yes (free) | no | no | no | P3 |
| Stickers / GIF | yes | yes | yes | no | not planned (CSP/privacy) |
| Voice messages | yes | yes | yes | yes | |
| Message search | yes | yes | yes | **no** | P1 |
| Link previews | yes | yes | yes | no | P3 (privacy) |
| Chat folders | yes | no | no | no evidence | P3 |
| Multi-device session UI | yes | yes | yes | no UI | P2 |
| E2EE by default | secret chats only | yes | yes | yes | crypto not independently verified |

## 10. Limitations

Not verified (needs a real device/browser, not this environment): true mobile/tablet rendering and landscape, virtual keyboard vs composer, RTL rendering quality, keyboard-only navigation, screen-reader behavior, contrast ratios, touch-target sizes, voice record-to-send, multi-device behavior, offline-banner behavior when the socket fails to init. E2EE cryptographic correctness was out of scope and no crypto claims are made here.

## 11. ID map (original Phase-4 labels -> canonical)

| Original label | Canonical |
|---|---|
| "F-015 candidate" forwarding | F-016 |
| "F-016 candidate" RTL | F-017 |
| "F-017 candidate" link previews | F-020 |
| F-025 | merged into F-012 |
| F-029 | merged into F-010 |
| F-029a | F-030 |
| (new) | F-031, F-032 |
