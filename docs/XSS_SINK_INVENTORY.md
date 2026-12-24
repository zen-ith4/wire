# XSS sink inventory (roadmap 09a)

> Regenerated 2026-12-21: the guard's ALLOWLIST was rebuilt from the
> guard's own scan. `electron-client/public` is a byte-identical
> `build:public` copy of `public/`, so its entries mirror the
> `public/js` rows (same function, kind, count, escaping). New sinks
> since the original inventory (polls, mentions, group attachments,
> report-user, admin reports, etc.) were reviewed and are escaped
> via `escapeHtml` / the pinned unified escaper. 4 stale entries
> (sinks removed by refactors) were dropped.

Every HTML sink in the web client, service workers, Electron client and
Capacitor-bundled sources, classified as `constant`, `escaped`, or
`needs fix`. Keyed by file + enclosing function (no line numbers).

Where a sink lives inside an anonymous callback (or another site the guard's
last-named-function heuristic cannot name), the source carries
`// xss-sink-owner: <function>` on the line immediately before the sink;
`tests/xss-sink-guard.test.mjs` uses that explicit marker and the rows below
use the same enclosing-function name.

Method: mechanical extraction of every `.innerHTML` / `.outerHTML` assignment,
`insertAdjacentHTML`, direct `.href`/`.src` assignment, and the rarer sinks
(`document.write`, `DOMParser`, `createContextualFragment`, `eval`,
`new Function`, string timers, `setAttribute` with an `on*`/`href`/`src`/
`srcdoc` name), followed by a manual review of every template interpolation
that was not an obvious escaper call, numeric coercion, enum or internal
constant. `public/js/vendor/` (bundled third-party libraries) is summarised
separately at the end; `public/sw.js`, `public/sw-media-bundle.js` and
`public/sw-manifest.js` contain no HTML sinks.

Classification vocabulary:

- `escaped` — every dynamic interpolation is escaped (named escaper in the
  evidence), a numeric coercion, an internal enum, or the output of a
  builder that itself escapes (builder sinks are listed in their own right).
- `escaped (via builder)` / `escaped (at producers)` — the sink receives a
  builder result / producer-supplied HTML; the builder/producers are listed
  in their own rows and were audited there.
- `constant` — literal markup, internal constants (ICONS, bundled data,
  internal nav definitions), or literal-only call-site arguments.
- `blob/media URL` — `.href`/`.src` assigned only a `URL.createObjectURL`
  blob URL or a same-origin media-token URL, never user text.

Summary counts (post-fix, recounted from the merged tables): blob/media URL: 31, constant: 51, constant (at callers): 1, constant (bundled data): 3, constant (test-only): 4, escaped: 70, escaped (at producers): 1, escaped (blob URL): 8, escaped (via builder): 25, escaped + constant: 1, escaped (post-fix): 1, escaped (via emptyState): 1.

Trusted-parameter re-audit (follow-up, 2026-12-12): the first classification
pass missed sinks where a *data* value flows into a parameter a builder
interpolates raw. Re-audited: `emptyState`'s `icon` slot (all callers
`ICONS.*` or the passthrough `icon` from constant configs — except the
settings.js catch block corrected above, now pinned by a static test);
`sliderRow`/`switchButton` `attrs` (raw by design, internal literal callers
only; `id`/`unit`/`min`/`max`/`value` now escaped);
`settings-message-sounds` builders (`preset.name` now escaped; `kind`/
`choice`/`preset.id` attributes now escaped; presets are internal
constants regardless); `emojiButtonHtml` (`id`/`name`/char now escaped;
bundled data before); `progressBarHtml(id)` (literal callers; `id` now
escaped); `placeholderEl(html)` (constant producers only, unchanged);
`createModal(title/description/confirmText)` (literal call sites only,
unchanged); `navBadgeHtml(item.badge)` (internal key, unchanged);
`fileIcon`/`tileKind`/`previewKind` (enum by extension, name never
interpolated). No other sink was found misclassified: the settings.js
`icon`-slot case was the only one where an attacker-influenced value
actually reached a raw-HTML slot.

The one unified escaper is `escapeHtml` in `public/js/core/utils.js`
(escapes &, <, >, double-quote, single-quote and backtick; backtick included so the escaper stays safe even
in unquoted/backtick attribute contexts — the entity decodes back to a
literal backtick in text/attributes). The Electron connect renderer carries
a byte-identical copy (classic script, no module loader), pinned by
`tests/escape-html.test.mjs`.


## public/js/chat/composer.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| renderStaging | .innerHTML = | escaped | filename via escapeHtml; item.key is a numeric counter; stagingId is an internal literal config |
| renderStaging | .innerHTML = | escaped | filename via escapeHtml; item.key is a numeric counter; stagingId is an internal literal config |
| renderReplyPreview | .innerHTML = | escaped | replyPreviewText() escapes content; username via escapeHtml; stagingId internal literal |
| renderReplyPreview | .innerHTML = | escaped | replyPreviewText() escapes content; username via escapeHtml; stagingId internal literal |
| renderEditPreview | .innerHTML = | escaped | constant template; stagingId internal literal |
| renderEditPreview | .innerHTML = | escaped | constant template; stagingId internal literal |
## public/js/chat/dm.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| renderDm | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| paintConvRows | .innerHTML = | escaped (via builder) | RHS is a builder result; builder audited (see builder sinks in same file) |
| loadDmConversations | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
| refreshUnreadBadge | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| refreshUnreadBadge | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
| refreshUnreadBadge | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
| refreshUnreadBadge | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
| renderDmPickerRows | .innerHTML = | escaped | username via escapeHtml; ids numeric |
| renderDmPickerRows | .innerHTML = | escaped | username via escapeHtml; ids numeric |
| handleDmPickerListKeydown | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
| cancel | .innerHTML = | escaped | peer name escaped in template; peerId numeric id |
| renderDmMessagesFromCache | .innerHTML = | escaped | subtitle goes through emptyState(), which escapes title/subtitle |
| renderDmMessagesFromCache | .innerHTML = | escaped | subtitle goes through emptyState(), which escapes title/subtitle |
| loadRecentDm | .innerHTML = | escaped | subtitle goes through emptyState(), which escapes title/subtitle |
| loadRecentDm | .innerHTML = | escaped | subtitle goes through emptyState(), which escapes title/subtitle |
| loadRecentDm | .innerHTML = | escaped | subtitle goes through emptyState(), which escapes title/subtitle |
| buildDmMessageEl | .innerHTML = | escaped | sender via escapeHtml; bubble body via message-body.js → formatting.js (escape-first, fixed tags only) → linkifyHtml; builders escape; ids numeric |
| copyDmMessageText | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
| copyDmMessageText | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
| addDmMessage | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
| addDmMessage | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
| addDmMessage | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
| markDmMessagesSeen | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
| updateDmMessage | .innerHTML = | escaped (via builder) | RHS is a builder result; builder audited (see builder sinks in same file) |
| siblingRow | .innerHTML = | escaped | username is in an emptyState() subtitle in outer removeDmMessage, escaped by emptyState |
## public/js/chat/forward.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| openForwardPicker | .innerHTML = | constant | literal modal shell; ICONS constants only, no user data interpolated |
| renderForwardPickerList | .innerHTML = | escaped | rows: name via escapeHtml, ids numeric, kind enum, ICONS.check; empty state escapes the search filter |
## public/js/chat/forward-attachment.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| (none) | — | — | pure logic: describes forwardable attachments and re-uploads through the normal send paths; no DOM writes, no innerHTML. File names/captions are re-encrypted, never interpolated. |

## public/js/chat/group-attachments.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| renderGroupVoice | .innerHTML = | escaped (via builder) | RHS is a builder result; builder audited (see builder sinks in same file) |
| renderGroupVoice | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
| renderGroupVoice | .innerHTML = | escaped (via builder) | RHS is a builder result; builder audited (see builder sinks in same file) |
| container | .innerHTML = | escaped (via builder) | RHS is a builder result; builder audited (see builder sinks in same file) |
| container | .innerHTML = | escaped (via builder) | RHS is a builder result; builder audited (see builder sinks in same file) |
| container | .innerHTML = | escaped (via builder) | RHS is a builder result; builder audited (see builder sinks in same file) |
## public/js/chat/group-settings.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| renderPanel | .innerHTML = | escaped | group name, avatar_path, rename/transfer input values and transfer target username via escapeHtml; avatar markup via groupAvatarHtml builder (escaped); usernames/roles and member actions via escapeHtml; ids Number(); action labels are internal constants |

`public/js/chat/group-avatar.js` (`groupAvatarHtml`) has no HTML sink of its own: it returns a builder string whose class/title/data attributes and initials are all escaped and whose group id is `Number()`; callers insert it into their already-inventoried `.innerHTML` sinks.
## public/js/chat/group.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| paintGroupList | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
| q | .innerHTML = | escaped | group name via escapeHtml; role is a literal ternary; id Number() |
| q | .innerHTML = | escaped | group name via escapeHtml; role is a literal ternary; id Number() |
| renderActiveGroupShell | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| showGroups | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| showGroups | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| paintPeople | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
| paintPeople | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| toggleRow | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
## public/js/chat/mute-menu.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| refreshControl | .innerHTML = | constant | RHS is `ICONS.bellOff \|\| ICONS.bell` — internal constant icons, no interpolation |

## public/js/chat/pending-send.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| buildPendingSendRow | .innerHTML = | escaped | username via escapeHtml/avatarHtml; preview text through linkifyHtml (the optimistic row is plain; the confirmed bubble renders through message-body.js → formatting.js); reply quote through buildReplyQuoteHtml; times/icons are constants |
| setPendingSendState | .innerHTML = | constant | Failure labels resolve through the seeded catalog (`t()`) — no user-data interpolation; retry glyph is `ICONS.reset`; the R0.2 peer-no-key explanation is static catalog text with no Retry button |

## public/js/chat/reactions.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| updateMessageReactions | .outerHTML = | escaped (via builder) | RHS is a builder result; builder audited (see builder sinks in same file) |
| updateMessageReactions | insertAdjacentHTML( | escaped (via builder) | RHS is a builder result; builder audited (see builder sinks in same file) |
## public/js/chat/search.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| buildBar | .innerHTML = | escaped + constant | searchBarHtml(): title via escapeHtml, ICONS constants only, no user data elsewhere; match marks wrap text-node contents via fragments and never rewrite message HTML (R3.4) |

## public/js/chat/formatting.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| formatProse | string concat (returned as innerHTML by message-body.js) | escaped | @mention chip: username via escapeHtml, id is a numeric coercion from the member index; unmatched tokens stay escaped plain text |
## public/js/chat/mentions.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| render (initMentionAutocomplete) | .innerHTML = | escaped | option username via escapeHtml in text and data-username attribute; index is numeric |
## public/js/chat/link-preview.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| previewCardHtml | string concat (returned as innerHTML by message-body.js) | escaped | href re-validated http(s) then escapeHtml'd; title/description via escapeHtml; hostname from the parsed URL |
## public/js/chat/poll-dialog.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| syncQuizRadios (attribution: last named function before the sink; the sink itself is in openPollDialog) | insertAdjacentHTML | escaped | RHS is optionRow(), which escapeHtml's the value attribute; labels are t() constants |
| openPollDialog | innerHTML | escaped | labels/placeholders via t(); option rows built by optionRow() with escapeHtml'd values |

## public/js/chat/poll-votes.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| openPollVotes | innerHTML | escaped | question, options and voter names via escapeHtml; counts numeric |

## public/js/chat/poll.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| pollCardHtml | string concat (returned as innerHTML by thread.js / dm.js) | escaped | question and option text via escapeHtml; poll id and option index are numeric coercions; scope via escapeHtml |
## public/js/chat/swipe-reply.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| buildIndicator | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
## public/js/chat/thread.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| buildMessageEl | .innerHTML = | escaped | sender via escapeHtml; bubble body via message-body.js → formatting.js (escape-first, fixed tags only) → linkifyHtml; quote/reactions builders escape |
| renderEmptyState | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
| paintFromCache | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
| loadRecent | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
| placeholderEl | .innerHTML = | escaped (at producers) | html is a constant placeholder (UNVERIFIED_HTML) from onDecorateError sites |
| addLiveMessageInner | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
## public/js/core/app.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| buildNav | .innerHTML = | constant | nav item label/icon are internal NAV_ITEMS literals |
| buildNav | .innerHTML = | constant | nav item label/icon are internal NAV_ITEMS literals |
| hideApp | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
| showRemoteModeErrorScreen | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
## public/js/core/auth.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| renderVerification | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| renderForcedPasswordChange | .innerHTML = | constant | MIN_PASSWORD_LENGTH is an imported numeric constant; username escaped |
| renderTwoFactor | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| renderRecoveryStart | .innerHTML = | constant | literal markup only; all dynamic text goes through textContent/value |
| renderRecoveryTwoFactor | .innerHTML = | constant | ternary picks one of two literal hint sentences; no interpolation |
| renderRecoveryNewPassword | .innerHTML = | constant | literal markup only; all dynamic text goes through textContent/value |
| renderRecoveryNewKey | .innerHTML = | constant | literal markup only; all dynamic text goes through textContent/value |
| renderRecoveryNewKey (marker; sink is the new-key download handler inside it) | .href = | blob/media URL | href is a locally created object URL for the one-time new Recovery Key text download; never user/server text |
| renderAuthCard | .innerHTML = | constant | ternary branches are literal markup (the 07.3 closed-registration card is a literal too); dynamic fields escaped |
| renderAuthCard | .innerHTML = | constant | ternary branches are literal markup; dynamic fields escaped |
| renderUnlock | .innerHTML = | constant | ternary branches are literal markup; username escaped |
## public/js/core/view-session.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| (top-level) | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
## public/js/crypto/identity-passphrase.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| createModal | .innerHTML = | constant (at callers) | title/description/confirmText are string literals at both call sites |
## public/js/crypto/messages/attachment-crypto.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| computeImageDimensions | .src = | blob/media URL | assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text |
## public/js/files/audio-ui.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| buildAudioPlayer | .innerHTML = | constant | SEEK_STEPS is a module numeric constant |
## public/js/files/download.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| downloadWeb | .href = | blob/media URL | assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text |
## public/js/files/files.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| mountShell | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| paintSidebar | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| group | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
| paintHeader | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| paintList | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| paintList | .innerHTML = | escaped (via builder) | RHS is a builder result; builder audited (see builder sinks in same file) |
| paintList | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| paintList | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| paintList | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| renderFiles | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
| renderFiles | .innerHTML = | escaped (via builder) | RHS is a builder result; builder audited (see builder sinks in same file) |
## public/js/files/links.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| openLinkDialog | .innerHTML = | escaped | file via escapeHtml; kind is the tileKind() enum |
| renderLinks | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
## public/js/files/share-view.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| goToFiles | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
| goToFiles | .innerHTML = | escaped (via builder) | RHS is a builder result; builder audited (see builder sinks in same file) |
| goToFiles | .innerHTML = | escaped (via builder) | RHS is a builder result; builder audited (see builder sinks in same file) |
| goToFiles | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
## public/js/files/share.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| openShareDialog | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| render | .innerHTML = | escaped (via builder) | rows built by the share-row builder, which escapes usernames |
| load | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
## public/js/files/viewer.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| openViewer | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| showLoading | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
| showError | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| buildImage | .src = | blob/media URL | assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text |
| buildVideo | .src = | blob/media URL | assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text |
| buildAudio | .src = | blob/media URL | assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text |
| recover | .src = | blob/media URL | assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text |
## public/js/media/attachments.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| loadChatImage | .innerHTML = | escaped (blob URL) | cachedUrl is a URL.createObjectURL blob URL; id numeric |
| loadPromise | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
| loadPromise | .src = | blob/media URL | assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text |
| loadPromise | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
| loadPromise | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
| downloadAttachmentWeb | .href = | blob/media URL | assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text |
| downloadAttachmentWeb | .href = | blob/media URL | assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text |
| downloadEncryptedAttachment | .href = | blob/media URL | assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text |
## public/js/media/audio-player.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| renderAudio | insertAdjacentHTML( | escaped (via builder) | RHS is a builder result; builder audited (see builder sinks in same file) |
| onRetryMetadata | .src = | blob/media URL | assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text |
## public/js/media/image-viewer.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| openImageViewer | .src = | blob/media URL | assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text |
| openImageViewer | .innerHTML = | escaped (via builder) | RHS is a builder result; builder audited (see builder sinks in same file) |
## public/js/media/lazy-e2ee-media.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| applyBlobSource | .src = | blob/media URL | assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text |
| restore | .src = | blob/media URL | assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text |
| onMediaError | .src = | blob/media URL | assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text |
## public/js/media/preview.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| createVideoPoster | .src = | blob/media URL | assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text |
| openPreview | .innerHTML = | escaped (blob URL) | objectURL is a created blob URL; file via escapeHtml |
| openPreview | .innerHTML = | escaped (blob URL) | objectURL is a created blob URL; file via escapeHtml |
| openPreview | .innerHTML = | escaped (blob URL) | objectURL is a created blob URL; file via escapeHtml |
| openPreview | .innerHTML = | escaped (blob URL) | objectURL is a created blob URL; file via escapeHtml |
| openPreview | .innerHTML = | escaped (blob URL) | objectURL is a created blob URL; file via escapeHtml |
| openPreview | .innerHTML = | escaped (blob URL) | objectURL is a created blob URL; file via escapeHtml |
| closePreview | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
## public/js/media/sw-stream-client.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| purge | .src = | blob/media URL | assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text |
## public/js/media/video-player.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| renderVideo | insertAdjacentHTML( | escaped (via builder) | RHS is a builder result; builder audited (see builder sinks in same file) |
## public/js/media/voice-message.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| renderVoiceMessage | insertAdjacentHTML( | escaped (via builder) | RHS is a builder result; builder audited (see builder sinks in same file) |
| diagnoseAndShowError | .src = | blob/media URL | assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text |
| startAnalysis | .src = | blob/media URL | assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text |
## public/js/settings/admin.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| renderAdminUsers | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| renderAdminUsers | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| renderAdminUsers (marker; catch-block error card) | .innerHTML = | escaped (via emptyState) | e.message goes through emptyState subtitle escaping |
| renderAdminFolders | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| renderAdminFolders | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| renderAdminFolders | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| renderAdminPermissions | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| renderAdminPermissions | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| renderAdminPermissions | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| renderAdminPermissions | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| renderAdminAudit | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| renderAdminAudit | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| renderAdminAudit | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| renderAdminRegistration | .innerHTML = | escaped | invite mode/label/creator/expiry escaped, numeric ids and counts (the in-place rows refresh reuses the escaped builder); the one-time invite code and link are NOT interpolated into HTML (rendered with textContent/createElement) |
| renderAdminRegistration | .innerHTML = | escaped | invite mode/label/creator/expiry escaped, numeric ids and counts (the in-place rows refresh reuses the escaped builder); the one-time invite code and link are NOT interpolated into HTML (rendered with textContent/createElement) |
| renderAdminRegistration | .innerHTML = | escaped | invite mode/label/creator/expiry escaped, numeric ids and counts (the in-place rows refresh reuses the escaped builder); the one-time invite code and link are NOT interpolated into HTML (rendered with textContent/createElement) |
| renderAdminRegistration | .innerHTML = | escaped | invite mode/label/creator/expiry escaped, numeric ids and counts (the in-place rows refresh reuses the escaped builder); the one-time invite code and link are NOT interpolated into HTML (rendered with textContent/createElement) |
| revokeInviteFlow | .innerHTML = | escaped | re-renders the invite table body through inviteRowsHtml(), every field escaped or numeric |
| renderAdminRegistration | .src = | constant | img.src is the server-generated data:image/svg+xml QR payload from the pinned qrcode dependency (no remote URL, blackout-safe) |
| renderConnectCard | .src = | constant | img.src is the server-generated data:image/svg+xml QR payload from the pinned qrcode dependency (local data URL, no remote URL, blackout-safe) |
## public/js/settings/custom-background.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| naturalSize | .src = | blob/media URL | assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text |
| close | .src = | blob/media URL | assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text |
| attachVideo | .src = | blob/media URL | assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text |
| syncVars | .src = | blob/media URL | assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text |
| activate | .src = | blob/media URL | assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text |
| activate | .src = | blob/media URL | assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text |
## public/js/settings/settings-appearance-custom.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| start | .src = | blob/media URL | assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text |
| buildPreview | .src = | blob/media URL | assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text |
| buildPreview | insertAdjacentHTML( | constant | literal/empty/icon-only RHS, no interpolation |
## public/js/settings/settings-bubble-gradient.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| syncStops | .innerHTML = | escaped (via builder) | RHS is a builder result; builder audited (see builder sinks in same file) |
## public/js/settings/settings-message-sounds.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| repaint | .innerHTML = | escaped (via builder) | RHS is a builder result; builder audited (see builder sinks in same file) |
## public/js/settings/settings-nav.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| openSettingsCategory | .innerHTML = | escaped (via builder) | RHS is a builder result; builder audited (see builder sinks in same file) |
## public/js/settings/settings-shortcuts.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| repaint | .innerHTML = | escaped (via builder) | RHS is a builder result; builder audited (see builder sinks in same file) |
## public/js/settings/settings-security.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| createTotpController (marker; TOTP enrollment QR assignment inside it) | .src = | escaped (blob URL) | qrDataUrl is a server-generated SVG data URL (qrcode lib); assigned via property, not markup |
| createTotpController (marker; recovery-codes download handler inside it) | .href = | blob/media URL | href is a locally created object URL for the recovery-codes text download |
| createRecoveryEnrolmentFlow (marker; Recovery Key download handler inside it) | .href = | blob/media URL | href is a locally created object URL for the one-time Recovery Key text download; never user/server text |

## public/js/settings/settings-sessions.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| sessionRowHtml | .innerHTML (via template) | escaped | Every dynamic value (device_label, client_kind, ids, timestamps) passes through escapeHtml; static strings only otherwise |
| renderList | .innerHTML | escaped | Composes sessionRowHtml output and static i18n strings only |

## public/js/settings/settings.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| data | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| data | .innerHTML = | escaped (via builder) | RHS is a builder result; builder audited (see builder sinks in same file) |
| bindCategory | .innerHTML = | escaped (post-fix) | CORRECTED (follow-up): originally classed "escaped" in error — `e.message` occupied `emptyState`'s raw `icon` slot. Now `emptyState(ICONS.empty, 'Failed to load settings', e.message)` (subtitle is escaped by `emptyState`). Pinned by `tests/xss-sink-guard.test.mjs` — test `xss sink guard: emptyState icon slot only ever receives ICONS.* or the passthrough icon` |
## public/js/ui/avatar.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| validateImageBlob | .src = | blob/media URL | assigned value is a createObjectURL blob: URL or a same-origin media-token URL, never user text |
## public/js/ui/emoji-picker.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| renderLazySection | .innerHTML = | escaped (via builder) | RHS is a builder result; builder audited (see builder sinks in same file) |
| buildPicker | .innerHTML = | constant (bundled data) | category/skin data is bundled emoji-mart data, not user input |
| buildPicker | .innerHTML = | constant (bundled data) | category/skin data is bundled emoji-mart data, not user input |
| buildPicker | .innerHTML = | constant (bundled data) | category/skin data is bundled emoji-mart data, not user input |
| renderBody | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| renderBody | .innerHTML = | escaped (via builder) | RHS is a builder result; builder audited (see builder sinks in same file) |
## public/js/ui/mobile-shell.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| renderMoreMenu | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
| renderMoreMenu | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
| renderMobileNav | .innerHTML = | constant | tab label/icon are internal literals |
| renderMobileNav | .innerHTML = | constant | tab label/icon are internal literals |
## public/js/ui/profile-card.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| openProfileCard | .innerHTML = | constant | literal/empty/icon-only RHS, no interpolation |
| openProfileCard | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| renderProfileCard | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
## public/js/wireguard/wireguard.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| renderWireguard | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| renderWireguard | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
| renderWireguard | .innerHTML = | escaped | all interpolations escaped, numeric, enum, internal-constant or builder output (see sink evidence) |
## electron-client/e2e/run-e2e-test.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| backend | .href = | constant (test-only) | e2e harness URL literals / test server URLs |
| backend | .href = | constant (test-only) | e2e harness URL literals / test server URLs |
| installMonitors | .href = | constant (test-only) | e2e harness URL literals / test server URLs |
| setV | .src = | constant (test-only) | e2e harness URL literals / test server URLs |
## electron-client/renderer/connect.js

| Enclosing function | Sink | Class | Evidence |
|---|---|---|---|
| renderStatus | .innerHTML = | escaped | message via the pinned unified escaper copy; kind allowlisted info/ok/error |
| renderStatus | .innerHTML = | escaped | message via the pinned unified escaper copy; kind allowlisted info/ok/error |
## Third-party vendor bundles (public/js/vendor/)

Bundled libraries, not edited by this roadmap and excluded from the guard
test's scan (see `tests/xss-sink-guard.test.mjs`). Mechanical count:

- `capacitor.js`: 1 `.href =` (library-internal navigation), no HTML sinks.
- `socket.io-client.js`: 1 `.href =` (library-internal URL handling), no HTML sinks.
- `bidi-js.js`, `capacitor-app.js`, `capacitor.entry.js`, `emoji-data.js`,
  `emoji-mart-data.js`: no sinks of any inventoried kind.

## Service workers

`public/sw.js`, `public/sw-media-bundle.js`, `public/sw-manifest.js`: no
`innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write`/`DOMParser`/
`createContextualFragment`/`eval`/`new Function`/`.href=`/`.src=` sinks.

## Code execution sinks (all scanned trees)

`document.write`, `DOMParser`, `createContextualFragment`, `eval`,
`new Function`, string-form `setTimeout`/`setInterval`, jQuery-style `.html(`:
**none present** in `public/js` (excluding vendor), `public/sw*.js`,
`electron-client`, or the Capacitor-bundled sources. `setAttribute` is never
called with an `on*`, `href`, `src` or `srcdoc` name.
