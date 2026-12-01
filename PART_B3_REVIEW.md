# Phase 3 Part B3 — Design Doc Review: ELECTRON_BUNDLED_CLIENT_DESIGN.md

Reviewed `docs/ELECTRON_BUNDLED_CLIENT_DESIGN.md` against the current code at
commit `75bf390` (branch `electron-bundled-spike`). The design doc describes a
**planned** bundled client (Phase 4), while this tree implements the **current**
server-loaded Electron app with Phase 3 remote-mode security additions.

## 1. window.wireHost contract (as implemented)

The host contract for remote server mode is implemented in
`public/js/core/server.js`:

```
window.wireHost.serverEndpoint   // string, supplied before any app module runs
                                 // (Phase 4 preload supplies it; tests inject it)
```

**Decided by PRESENCE, not validity or readability:**

| window.wireHost value | Remote mode? | getServerEndpoint() | Notes |
|---|---|---|---|
| `undefined` (absent) | No (web mode) | `window.location.origin` | Normal web / server-loaded Electron |
| `null` | Yes (error) | throws "no server endpoint supplied" | Fail closed |
| `string` (e.g. `"https://..."`) | Yes (error) | throws | Non-object value |
| `number` / `boolean` | Yes (error) | throws | Non-object value |
| throwing getter | Yes (error) | throws "wireHost is not readable" | Fail closed |
| `{ serverEndpoint: undefined }` | Yes (error) | throws "missing or invalid server endpoint" | Missing endpoint |
| `{ serverEndpoint: "" }` | Yes (error) | throws "missing or invalid server endpoint" | Empty endpoint |
| `{ serverEndpoint: 12345 }` | Yes (error) | throws "invalid server endpoint URL" | Non-string endpoint |
| `{ serverEndpoint: "not a url" }` | Yes (error) | throws "invalid server endpoint URL" | Unparseable |
| `{ serverEndpoint: "http://evil.example.com" }` | Yes (error) | throws "http only allowed on loopback" | Non-loopback http |
| `{ serverEndpoint: "https://user:pass@127.0.0.1:9999" }` | Yes (error) | throws "server endpoint must not include userinfo" | Userinfo rejected |
| `{ serverEndpoint: "https://127.0.0.1:9999/some/path" }` | Yes (error) | throws "server endpoint must not include a path" | Path rejected |
| `{ serverEndpoint: "https://127.0.0.1:9999/?a=b" }` | Yes (error) | throws "server endpoint must not include a query" | Query rejected |
| `{ serverEndpoint: "https://127.0.0.1:9999/#frag" }` | Yes (error) | throws "server endpoint must not include a hash" | Hash rejected |
| `{ serverEndpoint: "https://127.0.0.1:9999" }` | Yes (OK) | `"https://127.0.0.1:9999"` | Valid loopback https |
| `{ serverEndpoint: "http://127.0.0.1:9999" }` | Yes (OK) | `"http://127.0.0.1:9999"` | Valid loopback http |
| `{ serverEndpoint: "myserver.com" }` | N/A (web mode only) | N/A | normalizeServerAddress prepends http:// |
| `location.protocol === "wire-bundled:"` | Yes (error) | throws "no server endpoint supplied" | Protocol implies remote mode |

**Validated once at module evaluation** via `captureWireHost()`. The result
(`remoteMode`, `remoteModeError`, `remoteEndpointOrigin`) is stored in module
scope and never re-validated. `getServerEndpoint()` and `resolveServerUrl()`
throw (fail closed) when `remoteModeError` is set.

**`resolveServerUrl(url)` in remote mode:** joins against `remoteEndpointOrigin`,
rejects cross-origin URLs with `'refusing to send request to origin other than
the server endpoint'`. Never re-validates the endpoint.

## 2. False statements in the design doc (and their status)

### 2.1 Section 5.1 — "getServerEndpoint() returns window.location.origin outside Capacitor"

**Status: PARTIALLY TRUE for web mode, FALSE for remote mode.**

The doc states:
> getServerEndpoint() returns window.location.origin outside Capacitor
> (public/js/core/server.js:73-76). But resolveServerUrl() returns the input
> unchanged when not Capacitor.

In the current code, `getServerEndpoint()` has THREE branches:
1. **Remote mode** (`wireHost` defined): returns the validated `remoteEndpointOrigin`, or throws if `remoteModeError` is set.
2. **Capacitor native app**: returns the saved endpoint from localStorage, or `DEFAULT_SERVER_ENDPOINT`.
3. **Web / server-loaded Electron**: returns `window.location.origin`.

So the statement is true for web mode (case 3) but **incomplete** — it omits remote mode entirely. The doc's claim that "resolveServerUrl() returns the input unchanged when not Capacitor" is true for web mode but false for remote mode (where it validates against `remoteEndpointOrigin`).

**Correction needed:** The doc should document all three branches and note that `resolveServerUrl()` enforces origin matching in remote mode.

### 2.2 Section 5.2 — "unlockKeyStoreOrigin() returns new URL(event.sender.getURL()).origin (electron-client/main.js:456)"

**Status: FALSE — function no longer exists at that location.**

The doc references `unlockKeyStoreOrigin()` at `electron-client/main.js:456`. This function
was removed during the IPC refactor (Phase 3). The unlock-key handler logic now lives in
`electron-client/identity-unlock-keys.js`, which receives `getStoreOrigin` as an injected
parameter (wired to `() => currentServerOrigin` in main.js line 577). There is no
`unlockKeyStoreOrigin()` function in main.js.

### 2.3 Section 10 — "No event.senderFrame check on any IPC handler"

**Status: FALSE — IPC handlers now use senderIsTrusted() with senderFrame checks.**

The doc states (section 10):
> No event.senderFrame check on any IPC handler (main.js:481,515,542,571,575,583,598,621,662,667,672).

In the current code, all IPC handlers in main.js use `senderIsTrusted(event, [currentServerOrigin].filter(Boolean), CONNECT_SCREEN_PATHNAME)`, which checks `event.senderFrame` and `event.sender.mainFrame` (top frame only). The line numbers in the doc no longer match because main.js was refactored (IPC handlers extracted to `identity-unlock-keys.js`, test hooks added/removed).

**Correction needed:** The doc should be updated to reflect that `senderIsTrusted()` is now used for all IPC handler authorization, comparing `originKey(f.url)` against `[currentServerOrigin]`.

### 2.4 Section 2 — "HTTP enforcement: normalizeServerAddress() accepts http: and https: in both packaged and unpackaged builds (main.js:141). Not implemented"

**Status: PARTIALLY ADDRESSED.**

`normalizeServerAddress()` still accepts both `http:` and `https:`. However,
`validateBareOrigin()` (called from `captureWireHost()`) now rejects `http:` on
non-loopback hosts. So plain HTTP is only allowed on `localhost`/`127.0.0.1`/`[::1]`
in remote mode. Web mode (no wireHost) still uses `normalizeServerAddress()` directly
which accepts any HTTP URL — but web mode loads the server's own UI, so the server
controls what addresses are entered.

**Correction needed:** The doc should note that `validateBareOrigin()` now enforces
loopback-only for `http:` in remote mode.

### 2.5 Section 9 — "no permission handlers exist in electron-client/"

**Status: TRUE — still accurate.**

`main.js` does not call `session.setPermissionRequestHandler()` or
`session.setPermissionCheckHandler()`. Permission handlers are still **not implemented**.

### 2.6 Section 10.1 — Line numbers no longer match

**Status: FALSE — line numbers are stale.**

The doc cites `main.js:481,515,542,571,575,583,598,621,662,667,672` for various IPC
handlers. After the Phase 3 refactor (extraction to `identity-unlock-keys.js`, test hook
changes), these line numbers no longer correspond to the cited handlers.

**Correction needed:** Update line numbers or remove them.

## 3. Items for Phase 4 / Phase 5

### Phase 4 (bundled client)

These items are **Planned** per the design doc and **not yet implemented**:

1. **`wire-bundled://` protocol handler** — `main.js` has no
   `protocol.registerSchemesAsPrivileged` / `protocol.handle`. The bundled client
   cannot load `wire-bundled://app/index.html`.

2. **App CSP injection** — `main.js` has no `webRequest.onHeadersReceived`; the page
   receives the **server's** CSP, not an app-enforced one.

3. **Session partitions** — `BrowserWindow` is created without `partition`
   (`main.js:314-321`), so all servers share the default session.

4. **Permission handlers** — No `setPermissionRequestHandler`/`setPermissionCheckHandler`
   anywhere in `electron-client/`.

5. **IPC `senderFrame` checks** — Now partially implemented via `senderIsTrusted()`,
   but the design doc's proposed `originKey()` protocol+host comparison (instead of
   `.origin`) should be adopted for the bundled client where `.origin === 'null'`.

6. **`openExternal` allowlist** — Only `http:`/`https:` should be handed to the OS.
   Currently `setWindowOpenHandler` passes any URL to `shell.openExternal()`.

7. **Navigation lock** — `will-navigate` passes every non-`file:`, non-server-origin
   target to `shell.openExternal()` with no scheme check.

8. **Build-time integrity manifest** — `public/` is not included in
   `electron-client/package.json:25-32` (`build.files`), and there is no integrity
   manifest generation.

### Phase 5 (server changes)

1. **Socket.IO CORS for bundled origin** — `config/socket.js:19-21` uses
   `origin: process.env.CLIENT_URL || false`. With `CLIENT_URL` unset, the polling
   fallback has no CORS headers. For the bundled origin, `CLIENT_URL` must be set or
   Socket.IO CORS must allow `wire-bundled://app` only.

2. **`net.request` redirect policy** — Both `net.request` calls use the default
   `'follow'` redirect policy with no `'redirect'` handler. Section 11.3 proposes
   `'manual'` with a same-origin HTTPS check.

## 4. Code diff for secrets check

No secrets were introduced in this review. All changes are in test files and source
code; no `.env`, database, uploads, keyring, clipboard, or userData references were
added.
