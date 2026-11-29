# Phase 3 Part A — Deliverables (A4, A7)

This document records the audit results for Part A, Step 2 (every server load
reaches the server). No server behaviour was changed; all client-side code
already routes server loads through `resolveServerUrl`.

---

## A4 — isNativeApp / isCapacitor / window.Capacitor audit

The codebase separates two distinct concerns:

| Concern | How it's determined | Used for |
|---------|---------------------|----------|
| "Needs native Capacitor features" | `isNativeApp()` → `window.Capacitor?.isNativePlatform?.()` | App updates, push registration, notifications, sounds, settings, file:// protocol |
| "Server is on another origin" | `isRemoteServerMode()` → `window.wireHost` defined or `wire-bundled:` protocol | Server endpoint resolution, API requests, Socket.IO, media URLs |

In remote host mode (`window.wireHost` defined), Capacitor plugins are NOT called:
- All `isNativeApp()` checks return `false` (no `window.Capacitor` with `isNativePlatform()`)
- `window.Capacitor.Plugins.*` calls are gated behind `isNativeApp()` and never execute
- `getServerEndpoint()` returns the validated `wireHost.serverEndpoint` origin (not Capacitor storage)
- `resolveServerUrl()` validates against `remoteEndpointOrigin`, rejecting cross-origin URLs

Files using `isNativeApp` / `isCapacitor` / `window.Capacitor`:

| File | Line(s) | Usage | Remote-mode safe? |
|------|---------|-------|-------------------|
| `public/js/core/server.js` | 7-30 | `isCapacitor()` / `isNativeApp()` definition | Yes — definition only |
| `public/js/core/server.js` | 207 | `getServerEndpoint()` Capacitor branch | Yes — returns saved endpoint |
| `public/js/core/server.js` | 267 | `resolveServerUrl()` Capacitor branch | Yes — resolves against endpoint |
| `public/js/core/appUpdate.js` | 33, 68, 316, 352 | `isNativeApp()`, `window.Capacitor?.Plugins` | Yes — gated behind `isNativeApp()` |
| `public/js/core/auth.js` | 16, 189, 1749, 2520 | `isNativeApp()` import and checks | Yes — gated behind `isNativeApp()` |
| `public/js/core/pwa.js` | 24, 116 | `isNativeApp()`, `isRemoteServerMode()` | Yes — both checked |
| `public/js/core/router.js` | 327 | `window.Capacitor?.isNativePlatform?.()` | Yes — platform detection only |
| `public/js/files/links.js` | 20, 39 | `isNativeApp()`, `isRemoteServerMode()` | Yes — share link base URL |
| `public/js/notifications/message-sounds.js` | 51, 555, 660 | `isNativeApp()` | Yes — gated behind `isNativeApp()` |
| `public/js/notifications/notification-manager.js` | 31, 64, 69, 223, 380 | `isNativeApp()`, `window.Capacitor.Plugins` | Yes — gated behind `isNativeApp()` |
| `public/js/notifications/push-registration.js` | 11-22, 121, 149, 176, 189 | `window.Capacitor.Plugins.*`, `isNativeApp()` | Yes — gated behind `isNativeApp()` |
| `public/js/settings/appearance-surfaces.js` | 114 | `window.Capacitor?.isNativePlatform?.()` | Yes — platform detection |
| `public/js/settings/custom-background.js` | 1697 | `window.Capacitor?.Plugins?.App` | Yes — native only |
| `public/js/settings/settings-notifications.js` | 12, 70 | `isNativeApp()` | Yes — gated behind `isNativeApp()` |

**Conclusion:** Remote host mode never calls Capacitor plugins. All Capacitor usage is gated behind `isNativeApp()` which returns `false` when `window.Capacitor` is not present or `isNativePlatform()` returns `false`.

---

## A7 — Server load table

Every server load in `public/js/` (not vendor) goes through `resolveServerUrl`
(or a helper built on it). No changes were required — all code was already
compliant.

### API requests (all via `api()` / `fetchBlob()`)

| File:Line | Kind | Before | After | Test |
|-----------|------|--------|-------|------|
| `public/js/core/api.js:84-85` | fetch | `resolveServerUrl(url)` | `resolveServerUrl(url)` | remote-mode-exit: web mode |
| `public/js/core/api.js:204-205` | fetch | `resolveServerUrl(url)` | `resolveServerUrl(url)` | remote-mode-exit: web mode |
| `public/js/core/appUpdate.js:87` | fetch | `resolveServerUrl('/api/apk/info')` | `resolveServerUrl('/api/apk/info')` | — |
| `public/js/crypto/identity-service.js:67` | fetch | `resolveServerUrl(IDENTITY_ENDPOINT)` | `resolveServerUrl(IDENTITY_ENDPOINT)` | — |
| `public/js/crypto/identity-service.js:136` | fetch | `resolveServerUrl(IDENTITY_ENDPOINT)` | `resolveServerUrl(IDENTITY_ENDPOINT)` | — |
| `public/js/crypto/identity-service.js:203` | fetch | `resolveServerUrl(IDENTITY_ENDPOINT)` | `resolveServerUrl(IDENTITY_ENDPOINT)` | — |
| `public/js/crypto/identity-service.js:567` | fetch | `resolveServerUrl(...)` | `resolveServerUrl(...)` | — |

### Socket.IO

| File:Line | Kind | Before | After | Test |
|-----------|------|--------|-------|------|
| `public/js/core/socket.js:90` | `io(serverEndpoint)` | `io(serverEndpoint)` | `io(serverEndpoint)` | remote-mode-exit: login and socket connect |

### Media (audio/video/attachment src)

| File:Line | Kind | Before | After | Test |
|-----------|------|--------|-------|------|
| `public/js/media/audio-player.js:109` | resolveServerUrl | `resolveServerUrl(mediaPath)` | `resolveServerUrl(mediaPath)` | remote-mode-exit: token leak |
| `public/js/media/audio-player.js:135` | resolveServerUrl | `resolveServerUrl(resolved.src)` | `resolveServerUrl(resolved.src)` | remote-mode-exit: token leak |
| `public/js/media/audio-player.js:1027` | resolveServerUrl | `resolveServerUrl(refreshMediaSrcUrl(...))` | `resolveServerUrl(refreshMediaSrcUrl(...))` | remote-mode-exit: token leak |
| `public/js/media/video-player.js:83` | resolveServerUrl | `resolveServerUrl(resolved.src)` | `resolveServerUrl(resolved.src)` | remote-mode-exit: token leak |
| `public/js/media/voice-message.js:2314` | resolveServerUrl | `resolveServerUrl(refreshMediaSrcUrl(...))` | `resolveServerUrl(refreshMediaSrcUrl(...))` | remote-mode-exit: token leak |
| `public/js/media/voice-message.js:2761` | resolveServerUrl | `resolveServerUrl(resolved.src)` | `resolveServerUrl(resolved.src)` | remote-mode-exit: token leak |
| `public/js/media/attachment-e2ee.js:209` | resolveServerUrl | `resolveServerUrl(...)` | `resolveServerUrl(...)` | remote-mode-exit: token leak |
| `public/js/media/attachments.js:1413` | resolveServerUrl | `resolveServerUrl(url)` | `resolveServerUrl(url)` | remote-mode-exit: token leak |
| `public/js/media/attachments.js:1626` | resolveServerUrl | `resolveServerUrl(url)` | `resolveServerUrl(url)` | remote-mode-exit: token leak |
| `public/js/media/attachments.js:1643` | fetch | `fetch(resolvedUrl, ...)` | `fetch(resolvedUrl, ...)` | remote-mode-exit: token leak |

### File operations (download/upload/share/viewer)

| File:Line | Kind | Before | After | Test |
|-----------|------|--------|-------|------|
| `public/js/files/files.js:836` | resolveServerUrl | `resolveServerUrl(/api/files/stream/...)` | `resolveServerUrl(/api/files/stream/...)` | — |
| `public/js/files/viewer.js:217` | img.src | `media.url` (from mediaTokenFor → resolveServerUrl) | `media.url` | — |
| `public/js/files/viewer.js:249` | video.src | `media.url` | `media.url` | — |
| `public/js/files/viewer.js:285` | audio.src | `media.url` | `media.url` | — |
| `public/js/files/viewer.js:356` | el.src | `fresh.url` (from mediaTokenFor → resolveServerUrl) | `fresh.url` | — |
| `public/js/files/share-view.js:148` | resolveServerUrl | `resolveServerUrl(/api/share/links/stream/...)` | `resolveServerUrl(/api/share/links/stream/...)` | — |
| `public/js/files/download.js:88` | resolveServerUrl | `resolveServerUrl(source.url)` | `resolveServerUrl(source.url)` | — |
| `public/js/files/download.js:145` | XHR | `xhr.open('GET', resolveServerUrl(source.url))` | `xhr.open('GET', resolveServerUrl(source.url))` | — |
| `public/js/files/upload.js:83` | XHR | `xhr.open('POST', resolveServerUrl(url))` | `xhr.open('POST', resolveServerUrl(url))` | — |
| `public/js/files/links.js:39` | buildShareUrl | `getServerEndpoint()` / `location.origin` | `getServerEndpoint()` / `location.origin` | remote-mode-exit: fake-Capacitor |

### UI (avatar/banner)

| File:Line | Kind | Before | After | Test |
|-----------|------|--------|-------|------|
| `public/js/ui/avatar.js:227` | backgroundImage | `url("${url}")` (blob: URL from fetchBlob → resolveServerUrl) | `url("${url}")` | — |
| `public/js/ui/avatar.js:271` | backgroundImage | `url("${url}")` (blob: URL from fetchBlob → resolveServerUrl) | `url("${url}")` | — |
| `public/js/ui/avatar.js:438` | img.src | `url` (blob: URL from fetchBlob → resolveServerUrl) | `url` | — |

### Chat attachments

| File:Line | Kind | Before | After | Test |
|-----------|------|--------|-------|------|
| `public/js/chat/group-attachments.js:671` | resolveServerUrl | `resolveServerUrl(/api/groups/.../attachments/...)` | `resolveServerUrl(...)` | — |
| `public/js/media/attachment-e2ee.js:209` | resolveServerUrl | `resolveServerUrl(...)` | `resolveServerUrl(...)` | remote-mode-exit: token leak |

### App assets (stay on UI origin)

App assets (`/img`, `/css`, `/fonts`, `/audio`, `/js`) are loaded via relative
URLs in `public/index.html` and resolve to `window.location.origin` (the UI
origin), never to the remote server. No server load touches these paths.

### Authorization and media tokens

All requests carrying `Authorization: Bearer <token>` or media token query
params go through `resolveServerUrl`, which rejects cross-origin URLs in
remote mode (token-leak protection). Verified by:
- `remote-mode-exit.test.mjs`: "token leak: third loopback server" test
- `remote-mode-exit.test.mjs`: "fail-closed" tests (12 cases, zero requests)
