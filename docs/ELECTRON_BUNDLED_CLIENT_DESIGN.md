# Electron Bundled Client — Design Document

**Branch:** `electron-bundled-spike`  
**Base:** main at `998fa50a6476693a6b7b7646424d7ccfeb8aabad`  
**Phase:** 1 (Feasibility + Design) — NOT implementation  
**Spike Results:** `docs/ELECTRON_BUNDLED_SPIKE_RESULTS.md`  
**Security audit of the current app:** `docs/ELECTRON_SECURITY_AUDIT.md` (read-only; diffs are PROPOSED, not applied)  
**Re-verified against code at:** `7af3627` for §2, §5 and the §10 summary list. Sections not re-verified in that pass are listed in the *Review log* at the end of this file; treat their line numbers as stale.

> **Status legend used throughout**
>
> - **Verified (code)** — read from this tree at this commit; file:line cited.
> - **Verified (experiment)** — measured in the spike, not in this repo's product code.
> - **Planned** — a decision for a later phase; nothing implements it today.
> - **Not verified** — stated as a requirement but not proven, or not testable in this environment.
> - **Dropped** — a claim from an earlier draft that the code or a later decision contradicts; it is not restored.

The existing `electron-client/` is **not** the bundled client. It is a thin shell that loads
the chosen server's own web UI (`mainWindow.loadURL(serverUrl)` in `electron-client/main.js:519`).
Everything below about `wire-bundled://app`, app-enforced CSP and per-server partitions is
therefore **Planned** unless marked otherwise. The Phase 2 hardening (address policy,
navigation lock, external-link allowlist, IPC sender checks and a default-session permission
handler) **is** implemented; §2 and §10 say where.

> **13.3a/13.3b/13.3d update (storage + IPC + callers):**
> `electron-client/secret-keys.js`, the three `identity:*secret-key` channels,
> the preload methods and erase cleanup are built (13.3a, dark at landing).
> `public/js/core/secret-key-login.js` is the only renderer caller: login
> read/save/forget (13.3b) and forced-recovery save/clear (13.3d). Settings,
> onboarding and enable/rotate/disable callers remain 13.3c. See §5.6.

Phase numbers are used throughout this document:

| Phase | Meaning |
|-------|---------|
| 2 | Harden the current server-loaded app (IPC, openExternal, navigation, CORS, permissions) |
| 3 | Prepare `public/` for a separate server origin (injectable server base, absolute URLs) |
| 4 | Build the bundled client (protocol handler, integrity manifest, CSP injection) — integrity manifest is design only; not implemented in `electron-client/protocol-handler.js` |
| 5 | Server changes (Socket.IO CORS for bundled origin, version endpoint behaviour) |
| 6 | User migration (log in again, restore identity from server) — **Dropped:** no desktop build was ever distributed, so there is no installed base to migrate. If a build is distributed before the bundled release, migration must be reconsidered — old server-origin storage (peer pins, verified marks, old DM keys, group sender keys, KDF pin) is not visible to the bundled origin (§5.4). |
| 7 | Release (code signing, packaging, update notices) |

---

## 1. Locked decisions

These are accepted; later phases implement them. They are not options in the table any more.

| # | Decision | Phase | Notes |
|---|----------|-------|-------|
| D1 | The bundled client connects to the server **directly**, restricted by an app-enforced CSP. | 4 | No main-process network bridge in Phase 2. The Q2 experiment showed direct `fetch()` and WebSocket work from the bundled scheme. The CSP is the control that limits where the page may connect. |
| D2 | **HTTPS only**, and `wss://` for sockets. | 4 | Plain HTTP/WS is allowed **only** in unpackaged development/test builds (`app.isPackaged === false`), and only to `localhost`, `127.0.0.1` or `[::1]`. No user setting and no environment variable may enable HTTP in a packaged build. Saved addresses and redirects are covered. Certificate validation is never disabled globally. |
| D3 | One **persistent session partition per server**. | 4 | Protocol handler, CSP header injection and permission handlers are registered on every partition, not just the default one. |
| D4 | **Dropped:** no migration path or tools exist; no desktop build was ever distributed. | — | If a build is distributed before the bundled release, users would be told to log in again against the server; nothing is promised as preserved. |
| D5 | Updates are a **notification only**, with a fixed link inside the app. App code is **never** downloaded from the server. | 7 | The server's version endpoint may only cause a notice. |
| D6 | Permissions: **microphone, clipboard write and fullscreen** for the allowed app origin only; notifications through the main process; **clipboard-read, automatic-fullscreen, camera, screen capture and the rest denied**. | 4 | Enforced in both `setPermissionRequestHandler` and `setPermissionCheckHandler` per partition. |
| D7 | **Code signing: still open.** | 7 | No signing/notarization decision is made by this document. |

---

## 2. What exists today (verified)

| Area | Reality in this tree | Status |
|------|----------------------|--------|
| Bundled UI | `electron-client/package.json` packages `main.js`, `identity-unlock-keys.js`, `secret-keys.js`, `security-policy.js`, `preload.js`, `csp.js`, `server-session.js`, `server-endpoint.js`, `protocol-handler.js`, `public/**/*`, `renderer/**/*`, `build/icon.png` and `package.json` (minus `*.map`). `public/` **is** included. | Bundled |
| Page origin | The window loads the remote server (`mainWindow.loadURL(serverUrl)` in `electron-client/main.js:519`); the local connect screen is `loadFile` (`mainWindow.loadFile` in `main.js:514`). | Server-loaded UI |
| Custom protocol | Only in `electron-client/spike/`; `main.js` has no `protocol.registerSchemesAsPrivileged` / `protocol.handle`. | Spike only |
| App CSP | In bundled mode the per-server CSP is delivered in the `wire-bundled://` protocol handler's response headers (`electron-client/server-session.js:51-56`); in default (server-loaded) mode the page receives the server's own CSP. No `webRequest.onHeadersReceived`. | Implemented in bundled mode (per server partition) |
| Session partition | Each server origin gets a persistent partition (`persist:wire-server:<first 16 hex of sha256(origin)>`, `electron-client/server-session.js:22-25`); in bundled mode the window is created with `webPreferences.partition` (`electron-client/main.js:402-403`) and the per-server handlers are registered on that partition's session. The startup-error path and the macOS `activate` handler create the default-session window; the `did-fail-load` fallback (`main.js:458-467`) and the `server:show-connect-screen` menu handler (`main.js:775-779`) load into the current window, which is partitioned in bundled mode (`main.js:565-591`). | Implemented (per server partition, bundled mode) |
| Permission handler | `setPermissionRequestHandler` and `setPermissionCheckHandler` are registered per partition on the server's session (`electron-client/server-session.js:59-62`, `:65-94`). The request handler (`:59-62`) decides with `isPermissionAllowed()`; the check handler (`:65-94`) uses inline logic. In default (server-loaded) mode both handlers run on `session.defaultSession` (`main.js:950-1017`). | Implemented (per partition in bundled mode; default session otherwise) |
| Navigation / external links | `will-navigate` and `will-redirect` handlers, `setWindowOpenHandler`, and `openExternalSafely()` (`main.js:193`, scheme allowlist `isAllowedExternalScheme`, `security-policy.js:33`). A blocked in-window navigation is **cancelled**; it is not handed to the OS browser. | Implemented (Phase 2) |
| IPC sender checks | Every `ipcMain.handle`/`on` handler in `main.js` checks `senderIsTrusted(event)`; the three identity unlock-key handlers get the same check through the injected `isTrustedSender` (`identity-unlock-keys.js`). The three Secret Key handlers use a stricter bundled-app-only check (`bundledSecretKeySenderIsTrusted`, §5.6). | Implemented (Phase 2; Secret Key tighter in 13.3a) |
| Update flow | `checkServerVersion()` calls `/api/version` (`net.request` in `main.js:274`), then emits `app-update:available` (`main.js:532`). The renderer (`public/js/core/app.js`, `window.electronAPI.onUpdateAvailable`) shows a confirmation; in remote server mode `updateServiceWorker()` only logs and does nothing (`public/js/core/pwa.js`). No download link, no installer execution. | Partial (notice only) |
| Code signing | No signing/notarization keys in `electron-client/package.json`. | Open |
| HTTPS enforcement (main process) | `normalizeServerAddress()` (`main.js:184-186`) delegates to security-policy.js's `normalizeServerAddress` (imported into `main.js` as the alias `normalizeAddressPolicy`, `main.js:23`; defined at `security-policy.js:78`): a bare address defaults to `https://`; **packaged** builds accept `https:` only; **unpackaged** builds also accept `http:` for `localhost`, `127.0.0.1` and `[::1]` only; redirects are re-checked against the same rule. | Implemented (Phase 2) |
| HTTPS enforcement (UI in remote server mode) | `public/js/core/server.js` `validateBareOrigin()` (`:60`): the endpoint must be a bare origin; `https:` always, `http:` only for loopback hosts, no credentials, path, query or fragment. Independent of `app.isPackaged` (the page cannot know it). Invalid values fail closed (§5.5). Note the legacy Capacitor `normalizeServerAddress()` in the same file (`:161`) is unchanged and does **not** apply this rule. | Implemented (Phase 3) |

------|----------------------|--------|
| Bundled UI | `electron-client/package.json:28-42` packages `main.js`, `identity-unlock-keys.js`, `security-policy.js`, `preload.js`, `csp.js`, `server-session.js`, `server-endpoint.js`, `protocol-handler.js`, `public/**/*`, `renderer/**/*`, an icon and `package.json` (minus `*.map`). `public/` **is** included. | Bundled |
| Page origin | The window loads the remote server (`mainWindow.loadURL(serverUrl)` in `electron-client/main.js:519`). | Server-loaded UI |
| Custom protocol | Only in `electron-client/spike/`; `main.js` has no `protocol.registerSchemesAsPrivileged` / `protocol.handle`. | Spike only |
| App CSP | In bundled mode the per-server CSP is delivered in the `wire-bundled://` protocol handler's response headers (`electron-client/server-session.js:51-56`); in default (server-loaded) mode the page receives the server's own CSP. No `webRequest.onHeadersReceived`. | Implemented in bundled mode (per server partition) |
| Session partition | Each server origin gets a persistent partition (`persist:wire-server:<first 16 hex of sha256(origin)>`, `electron-client/server-session.js:22-25`); in bundled mode the window is created with `webPreferences.partition` (`electron-client/main.js:402-403`) and the per-server handlers are registered on that partition's session. The startup-error path and the macOS `activate` handler create the default-session window; the `did-fail-load` fallback (`main.js:458-467`) and the `server:show-connect-screen` menu handler (`main.js:775-779`) load into the current window, which is partitioned in bundled mode (`main.js:565-591`). | Implemented (per server partition, bundled mode) |
| Permission handler | `setPermissionRequestHandler` and `setPermissionCheckHandler` are registered per partition on each server's session (`electron-client/server-session.js:59-62`, `:65-94`); the request handler decides with `isPermissionAllowed()` and the check handler uses inline logic. In default (server-loaded) mode both run on `session.defaultSession` (`main.js:950-1017`). | Implemented (per partition in bundled mode; default session otherwise) |
| Update flow | `checkServerVersion()` calls `/api/version` (`net.request` in `main.js:274`), then emits `app-update:available` (`main.js:532`). No download link, no installer execution. | Partial (notice only) |
| Code signing | No build/signing configuration in the repo. | Open |
| HTTPS enforcement | `normalizeServerAddress()` (`electron-client/main.js:184-185`) delegates to the security-policy `normalizeServerAddress` (imported as `normalizeAddressPolicy`, `electron-client/security-policy.js:78`). Packaged builds accept `https:` only; unpackaged builds also accept `http:` for loopback hosts. | Implemented (Phase 2) |

---

## 3. Threat model

Only protections that are actually implemented and tested are marked **Implemented**.
Everything that depends on the bundled client is **Planned** until Phase 4 ships and tests it.

### 3.1 Current state (server-loaded UI, what ships today)

| Capability of a malicious/compromised server | Current state | Evidence |
|---|---|---|
| Replace client code | Can serve any JS. | `mainWindow.loadURL(serverUrl)` in `main.js:519` loads the server URL. |
| Weaken CSP | It sends the CSP the page obeys. | `middleware/csp.js` runs on the server; the client does not override it. |
| Serve different code per user | Possible (server-side). | Same. |
| Trigger a fake update notice | Possible: it controls `/api/version`. | `net.request` in `main.js:274`; emit at `main.js:532`. |
| Read traffic | It terminates TLS. | Deployment-dependent. |
| Read the encrypted identity blob | The server stores it. | `controllers/me.controller.js:619,639,756`; `public/js/crypto/identity-service.js:106`. |
| Read message plaintext | No for DM content and stored group ciphertext; metadata is visible. For groups, membership is decided by the server, so group confidentiality against an active server is not guaranteed (`docs/SECURITY_CLAIMS.md`). | Existing E2EE design, unchanged. |

### 3.2 After bundling (target)

| Capability | Mitigation | Phase | Status |
|---|---|---|---|
| Replace client code | UI files ship in `app.asar`; the protocol handler serves only those files. | 4 | **Implemented** (bundled mode): `public/**/*` is in `package.json` `files` (`electron-client/package.json:28-42`, `public/**/*` at `electron-client/package.json:37`); the `wire-bundled://` handler is registered in `server-session.js:51-56` (`protocol-handler.js`) and invoked from `main.js:585`, serving only those local files. |
| Serve different code per user | One identical bundle for all users. | 4 | **Planned.** |
| Weaken CSP | The app sets its own CSP on every document response, regardless of server headers. `'self'` is `wire-bundled://app`, not the server. | 4 | **Planned.** No CSP injection exists in `main.js`. |
| Reach arbitrary hosts | App-enforced `connect-src` limited to the chosen server; HTTPS/wss gate. | 4 | **Planned.** Q2 only proved fetch/WS are *possible*; it did not test a restrictive CSP. |
| Push executable updates | Notification only; fixed in-app link; no server-supplied code or installer. | 7 | **Planned.** Today the server already supplies the whole UI. |
| Read message plaintext | DM content stays end-to-end; for groups the server sees ciphertext and metadata, but membership is decided by the server, so group confidentiality against an active server is not guaranteed (`docs/SECURITY_CLAIMS.md`). | — | **Implemented** in the existing protocol, unchanged by bundling. |
| Read the raw private key | The server holds only an encrypted blob; decryption happens in the renderer. | — | **Implemented**, with the caveat that the blob and KDF parameters are server-supplied. Do **not** claim "keys never leave the renderer". |
| Server code vs renderer storage / session tokens | **Impossible for server code to run in the renderer or read renderer storage:** bundled server code runs in Node on the server; renderer `localStorage`/`IndexedDB` live in the Electron renderer process and are never exposed to it. However, the server **issues and receives session tokens** (`Authorization: Bearer ${token}` in `public/js/core/auth.js:490` and `public/js/core/auth.js:548`). Bundling does not protect against a malicious server acting with those tokens — token theft and misuse remain in scope of server trust, not of client bundling. | — | **By architecture** for storage isolation; **not mitigated** for token use by a malicious server. |

---

## 4. Architecture (direct connection, no bridge)

```
┌──────────────────────────────────────────────────────────────────┐
│                        ELECTRON MAIN PROCESS                     │
│                                                                  │
│  wire-bundled:// handler        CSP injection (per partition)    │
│  (per-session protocol.handle)  permission handlers (per part.)  │
│                                                                  │
│  safeStorage: encrypts the *derived unlock key* only             │
│  (not the identity private key — that lives in the renderer)     │
│                                                                  │
│  one persistent partition per server: persist:wire-server:<hash> │
└───────────────┬──────────────────────────────────────────────────┘
                │ loads wire-bundled://app/index.html
                ▼
┌──────────────────────────────────────────────────────────────────┐
│                 RENDERER  (wire-bundled://app)                   │
│  • bundled HTML/JS/CSS from app.asar                             │
│  • crypto.subtle — E2EE key operations                           │
│  • IndexedDB — pins, sender keys, unlock-key cache               │
│  • localStorage — session token, UI preferences                  │
│  • fetch() ───────────────────────────────────────► server HTTPS │
│  • Socket.IO WebSocket ───────────────────────────► server WSS   │
│  • IPC → main: notifications, safeStorage, connect screen        │
└──────────────────────────────────────────────────────────────────┘
```

**There is no network bridge.** The earlier revision's diagram showed a main-process
"fetch + WS proxy" next to the protocol handler, which contradicted the Q2 result and D1.
The bridge is not part of Phase 2. IPC is used only for OS integration (notifications,
safeStorage, the connect screen, settings), never to proxy HTTP or WebSocket traffic.

### Data flow

1. Connect screen: user enters a server address → main validates it (D2) → saves it.
2. Main creates/selects the persistent partition for that server and registers the
   protocol, CSP and permission handlers on it (D3).
3. Main loads `wire-bundled://app/index.html` in that partition.
4. The renderer receives the server endpoint over IPC and sets the client's base URL.
5. API calls and Socket.IO connect **directly** to the server, allowed by `connect-src`.
6. Identity unlock key (remember-me) may be stored via main-process `safeStorage`; the
   encrypted identity blob itself comes from the server, as today.

**Verified on Electron 45.4.1 (Linux, throwaway gnome-keyring, Phase 2 E2E):** the sync
`safeStorage` API (`encryptString`/`decryptString`) and the async API
(`encryptStringAsync`/`decryptStringAsync`) **interoperate** when they resolve the same
Linux keyring entry: a key written by the sync API is read by the async API across
processes, and the reverse also works. An earlier Phase 2 test wrongly concluded they
were incompatible; its seed called `app.setName()`, so it wrote to a different keyring
entry than the app under test (Linux keyring entries are scoped per application name).
Phase 2 therefore uses only the async API for new records and has **no sync fallback**.
A re-encrypt that fails does not discard the key that was just decrypted: the handler
still returns it and keeps the old record.

**Linux without a keyring (security rule).** `safeStorage.getSelectedStorageBackend()`
can report `basic_text` (or `unknown`). In that state `isAsyncEncryptionAvailable()` is
still true, but the ciphertext starts with `v10` — AES-128-CBC under Chromium's public
hardcoded password, readable by anyone. Remember-me must not use it. On Linux, when the
backend is `basic_text` or `unknown`:

- `identity:store-unlock-key` returns the pre-Phase-2 failure
  `{ success: false, error: 'OS-level secure storage is not available on this system.' }`
  and writes nothing;
- `identity:get-unlock-key` returns `null`;
- any existing `v10` record is deleted when detected (on store, on get, and whenever
  that backend is selected).

As a second line of defence, a Linux ciphertext with the `v10` prefix is never
persisted, even if the backend check were bypassed. `safeStorage.isEncryptionAvailable()`
is deprecated in Electron 45 and is false on `basic_text`; the backend check is what
protects the async-only path. The web UI needs no change: it ignores the store result
and treats `null` from get as "no cached key" (password prompt), exactly as before
Phase 2.

---

## 5. Origin, URLs and storage — corrections checked against the code

### 5.1 `getServerEndpoint()` and `resolveServerUrl()` in remote server mode

**Verified (code, and by `tests/remote-mode-exit.test.mjs` plus the `tests/remote-two-origin-*.test.mjs` files).**
Both functions live in `public/js/core/server.js` and now have a *remote server mode*
(`isRemoteServerMode()`, `:151`; contract in §5.5):

- `getServerEndpoint()` (`:197`) returns the validated `window.wireHost.serverEndpoint` in
  remote mode, `window.location.origin` on the web and the stored server address on
  Capacitor. In remote mode it never falls back to `window.location.origin`.
- `resolveServerUrl(url)` (`:238`) in remote mode joins a relative URL against that
  endpoint and **throws** if the result is not on the endpoint's origin
  ("refusing to send request to origin other than the server endpoint"). On the web (same
  origin) and in server-loaded Electron it still returns the input unchanged; on Capacitor
  it joins against the stored address.

The earlier worry (a relative `/api/...` resolving against `wire-bundled://app`) is handled
only for code that goes through `resolveServerUrl()`, `api()`, `fetchBlob()` or a local
`blob:` URL. Any new code that builds a server URL by hand reintroduces it.

### 5.2 `URL.origin` is `"null"` for `wire-bundled://app` in Node — do not compare it

**Verified (code/Node).**

```
new URL('wire-bundled://app/index.html').origin === 'null'
```

The spike observed the renderer origin as `wire-bundled://app` (Q1), so the two sides
disagree about `.origin`. The main process must compare a normalized
`scheme://host` string (e.g. `url.protocol + '//' + url.host`), not `url.origin`.

This mattered in the code at Phase 1. **Current state (verified):**

- `unlockKeyStoreOrigin()` **no longer exists**. The three unlock-key IPC handlers live in
  `electron-client/identity-unlock-keys.js` and take their origin from an injected
  `getStoreOrigin()`, which `main.js` wires to `currentServerOrigin` (set from the
  server URL the window loads by `loadRemoteServer` and `startBundledWindow`). The record id is
  `"<origin>::<userId>"` derived from that main-process value, **never** from the
  renderer-supplied `claimedOrigin` (`identity-unlock-keys.js:32-33,66`).
- Each handler first requires a trusted sender and a known store origin
  (`identity-unlock-keys.js:60-62`) and returns `Origin mismatch` otherwise.
- The renderer side keys its own records by `getIdentityStorageOrigin()` (`public/js/core/auth.js:321-322`), which returns
  `getServerEndpoint()` (`public/js/core/server.js:197`): the **server** origin, never the
  page origin. `tests/remote-two-origin-scoping.test.mjs` shows the real IndexedDB record is
  `"<server>::<userId>"` after a remember-me login.

So the `.origin === "null"` problem no longer sits in the unlock-key path, because the
page's origin is not compared. It still applies to any new code that compares page origins
in the main process: use `originKey()` (`security-policy.js:46`, `protocol + '//' + host`).

**Not verified inside Electron:** how the main process learns `currentServerOrigin` once
the UI is loaded from `wire-bundled://app` rather than from the server (Phase 4). The
requirement stands: derive it from the app's own per-partition server mapping, and add a
test for the custom scheme before relying on remember-me there.

### 5.3 All servers share one bundled origin → shared storage

**Verified (code).** `wire-bundled://app` is one origin regardless of which server is
selected. Therefore `localStorage` and IndexedDB are shared unless the app separates them.
Some stores are namespaced by server endpoint:

- peer pins: `public/js/crypto/keys/peer-key-gate.js:143-151` + `peer-trust.js` (IndexedDB `wire-peer-trust`/`peer-pins`, key `"<server>::<own>::<peer>"`)
- DM IV replay scope (shared by the v3 envelope; store key name frozen in 12.3): `public/js/crypto/messages/dm-v2-wire.js` (localStorage `wire.dm.v2.replay.v2`, key `"<server>|<own>|<peer>"`)
- identity unlock key: `public/js/core/auth.js:321-322` (`getIdentityStorageOrigin`) + `crypto/keys/unlock-key-store.js` (IndexedDB `wire-e2ee-store`/`unlock-keys`, key `"<server>::<userId>"`)
- session token: `tokenStorageKey()` in `public/js/core/auth.js:58-60` (localStorage key `'token::' + getServerEndpoint()`; the unscoped `'token'` only as legacy fallback/migration, `public/js/core/auth.js:66-80`); `tests/remote-two-origin-scoping.test.mjs:116` asserts server 1's token is not sent to server 2.

These four scopes are **proven by behaviour** in `tests/remote-two-origin-scoping.test.mjs`:
the real records written after real flows carry the server endpoint and never the UI
origin, and a second server behind the same UI origin does not inherit them.

Others are not scoped, e.g. UI preferences (`theme.js`, `emoji-picker.js`, `message-sounds.js`).
**Historical observation, made before the token key was scoped per server (commit `09dfa48`,
2026-12-02):** a page whose `wireHost.serverEndpoint` is changed to a second server, under the same
UI origin, sends the *first* server's session token to the second server on its first
`GET /api/me` (the same browser storage holds one `'token'`). The key is now
`'token::' + getServerEndpoint()` via `tokenStorageKey()` (`public/js/core/auth.js:58-60`),
with the unscoped `'token'` only as legacy fallback/migration (`public/js/core/auth.js:66-80`).
With one fixed endpoint per
install that is harmless; if a build can switch servers under one origin, D3 (one
persistent partition per server) is what prevents it, and the endpoint-prefixed keys above
are defence in depth inside a partition, not a substitute for it. Phase 4/5 item.

### 5.4 Data under the old server origin is invisible to the bundled origin

**Verified (code/browser model).** Browser storage is origin-scoped. IndexedDB databases
such as `wire-peer-trust`, `wire-e2ee-store` and the unlock-key store
(`public/js/crypto/keys/unlock-key-store.js:19,41`) opened by the old server-origin page
cannot be read from `wire-bundled://app`. The executable's `safeStorage` file
(the `loadUnlockKeyStore`/`saveUnlockKeyStore` helpers in `main.js`) is outside the browser store, so it **can** survive —
and since the Phase 2 fix its record key uses the current server origin rather than the broken `.origin` comparison; 13.3a adds a separate `identity-secret-keys.json` store (§5.6).

Consequence for D4 (dropped): no desktop build was ever distributed, so there is no installed base to migrate. Old server-origin storage (peer pins, verified marks, old DM keys, group sender keys, KDF pin) is not visible to the bundled origin. If a build is distributed before the bundled release, migration must be reconsidered — the UI must tell users to log in again; the design must not promise "nothing is lost".

### 5.5 The `window.wireHost` contract (Phase 3, implemented)

**Verified (code: `public/js/core/server.js:34-149`; behaviour: `tests/remote-mode-exit.test.mjs` and the `tests/remote-two-origin-*.test.mjs` files).**

`window.wireHost` is how the host (the Phase 4 preload; tests inject it) tells the UI which
server to talk to when the UI itself is not served by that server.

| Item | Rule |
|------|------|
| Shape | `window.wireHost = { serverEndpoint: "<bare origin string>" }`, defined **before any app module runs**. Nothing else on the object is read. |
| Source | Host-supplied only. It must never be derived from the URL, `localStorage`, user content or a server response. |
| Read | Once, at evaluation of `core/server.js` (`captureWireHost()`, called at `:149`). Later changes to `window.wireHost` have no effect. |
| Remote mode on | `window.wireHost !== undefined` (**any** value, including `null`, a string, a number, a boolean, an object without a valid endpoint, or a getter that throws), **or** `location.protocol === "wire-bundled:"`. Presence decides, not validity. |
| Remote mode off | Otherwise: web (same origin) and Capacitor behave exactly as before. |
| Valid endpoint | A non-empty **string** (never coerced) that parses as a URL, with protocol `https:`, or `http:` only for `localhost`, `127.0.0.1` or `[::1]`; no userinfo; path `/` only; no query; no hash. The stored value is `new URL(x).origin`. |
| Invalid or missing | Remote mode **with an error**: `getServerEndpoint()` and `resolveServerUrl()` throw, no request is sent, and `public/js/core/app.js:591` shows a blocking error screen. No fallback to `DEFAULT_SERVER_ENDPOINT` or `location.origin`. |
| `getServerEndpoint()` | Returns the stored origin in remote mode. |
| `resolveServerUrl(url)` | Joins `url` against the stored origin; throws if the result is on any other origin (so a token cannot be sent elsewhere); throws `invalid URL` if it cannot be parsed. |
| Service worker | Not registered in remote mode (`public/js/core/pwa.js`, `registerServiceWorker()`); media falls back to `blob:` URLs. `updateServiceWorker()` only logs. |
| Server side | The real server must allow the UI origin: set `CLIENT_URL` to it (HTTP CORS and Socket.IO CORS). The tests run with it set; behaviour without it was not tested. The UI origin itself must have no `/api` or `/socket.io`. |
| Socket.IO | `core/socket.js` connects to `getServerEndpoint()` with `transports: ['websocket', 'polling']` and `tryAllTransports: true` (`public/js/core/socket.js:110-114`). Polling itself works cross-origin (tested with the vendored client). |

Not covered by this contract: how the host learns the endpoint (Phase 4), per-server storage
separation beyond the endpoint-prefixed keys in §5.3 (D3), and any code that builds a
server URL without `resolveServerUrl()`, `api()` or `fetchBlob()`.

### 5.6 Secret Key storage and IPC (ROADMAP 13.3a, built; 13.3b/13.3d callers)

**Built (13.3a), dark at landing.** The bundled app has a main-process Secret
Key store and IPC layer; 13.3b adds the login renderer caller and 13.3d adds
the forced-recovery save/clear caller, both in
`public/js/core/secret-key-login.js`. Settings, onboarding and enable/rotate/
disable callers remain 13.3c, and real-keyring E2E remains open. The store is
separate from the identity unlock key.

- **Store:** `identity-secret-keys.json` under Electron's `userData` (not
  `identity-unlock-keys.json`), one record per `(origin, normalised username)`
  keyed `<origin>::<username>`, value base64 `safeStorage` ciphertext from
  `encryptStringAsync`. Normalisation is trim + lowercase
  (`normalizeSecretKeyUsername`); `clearSecretKeysForOrigin` matches the exact
  `<origin>::` prefix. Pinned by `electron-client/tests/secret-keys.test.mjs`
  tests `secret key storage: records are isolated per origin and normalised
  username` and `secret key storage: clearSecretKeysForOrigin removes only the
  exact origin prefix`.
- **Rules (`electron-client/secret-keys.js`):** protected backend only.
  Store/get refuse on Linux `basic_text`/`unknown`, async-unavailable and
  Linux v10 ciphertext, and prune stale v10 records on load/read via
  `pruneUnprotectedRecords`/`hasV10Prefix` from
  `electron-client/security-policy.js`. Main validation is shape-only:
  non-empty string of at most 64 characters from `[A-Za-z0-9-]`, no checksum or
  parser (the renderer side remains authoritative). A refused or failed
  attempt never overwrites an existing record; clear is idempotent and works
  on unprotected storage. Pinned by `electron-client/tests/secret-keys.test.mjs`
  tests `secret key storage: nothing is stored on an unprotected backend and
  the key is typed every launch`, `secret key storage: a protected backend
  stores automatically and Forget on this device clears only the local
  record`, `secret key storage: pruneUnprotectedRecords removes records when
  the backend is no longer protected`, `secret key storage: shape-only
  validation accepts non-checksum text and rejects bad shape without
  overwriting`, `secret key storage: async unavailable, Linux v10 ciphertext
  and non-Linux v10 rules` and `secret key storage: forget works even on an
  unprotected backend and only removes the requested record`.
- **Trust:** `bundledSecretKeySenderIsTrusted` accepts only the top frame
  (`event.senderFrame === event.sender.mainFrame`) at the exact bundled app
  origin, and `electron-client/main.js` passes the app origin only while
  `BUNDLED_MODE` is on. The claimed origin must also exactly equal
  `currentServerOrigin` (`getStoreOrigin`); record ids derive from that current
  origin. Server pages, the connect screen, foreign hosts/ports, subframes and
  server-loaded mode are all refused without store access. This is stricter
  than the unlock-key `senderIsTrusted`, which also accepts the connect screen
  and server-loaded origins. Pinned by
  `electron-client/tests/secret-keys-wiring.test.mjs` tests `wiring bundled:
  server pages, connect screen, foreign hosts, subframes and origin mismatches
  are refused without store access` and `wiring server-loaded mode: all three
  Secret Key handlers refuse every sender with matching origin and write
  nothing`, and by `electron-client/tests/secret-keys.test.mjs` test `secret
  key trust: bundled-app-only sender check accepts only the top frame at the
  exact app origin`.
- **Channels, preload and lifecycle:** `identity:store-secret-key`,
  `identity:get-secret-key`, `identity:clear-secret-key`;
  `electronAPI.storeSecretKey` / `getSecretKey` / `clearSecretKey`; package
  `build.files` includes `secret-keys.js`. `server:erase-local-data` removes
  only the erased origins' Secret Key records, reports `removed_secret_keys`
  and leaves the unlock-key store untouched; plain `server:forget` keeps the
  records. Pinned by `electron-client/tests/secret-keys-wiring.test.mjs`
  tests `wiring: main.js registers exactly the three Secret Key IPC channels`,
  `preload: electronAPI exposes the three Secret Key methods on their exact
  channels; connect screen and wireHost expose none`, `wiring bundled:
  trusted app frame stores, reads and clears only its origin/username record;
  unlock-key file untouched`, `wiring bundled erase: removes only this origin
  Secret Key records, reports removed_secret_keys, keeps other origins` and
  `wiring bundled: plain forget keeps stored Secret Key records (only erase
  removes them)`.
- **Logging and isolation:** debug tokens are fixed reason strings emitted
  only through `e2eLog` when `WIRE_E2E=1` in an unpackaged bundle; error logs
  carry only a sanitized error name; key text, username, origin and ciphertext
  never appear in logs, errors or non-get returns. `tests/secret-key-storage-
  guard.test.mjs` scans every text file under `public/` for the channel and
  preload method tokens and includes planted positive controls.
- **Limits:** real-`safeStorage`/real-keyring E2E is **NOT VERIFIED** — the
  harness has no bundled-mode E2E session and no harness change was made;
  coverage is unit tests with injected `safeStorage` plus `main.js`/`preload.js`
  wiring tests against the Electron mock (`electron-client/tests/
  secret-keys-wiring.test.mjs`). 13.3b adds the login caller and 13.3d the
  forced-recovery caller; Settings/lifecycle callers remain 13.3c, and a
  real-keyring E2E remains open.

---

## 6. Network policy enforcement (D2)

| Situation | Allowed |
|---|---|
| Packaged build (`app.isPackaged === true`) | `https://` for HTTP APIs; `wss://` for Socket.IO. No `http:`/`ws:` at all. |
| Unpackaged dev/test (`app.isPackaged === false`) | `http:`/`ws:` only when the host is exactly `localhost`, `127.0.0.1` or `[::1]`. |
| Any user setting / environment variable | Cannot relax the above. Not read for this decision. |

Enforcement points (all four **Implemented**; see the per-item notes):

1. Address validation at connect time and again when a saved address is loaded. The current
   validator is `normalizeServerAddress()` (`electron-client/main.js:184-185`), which
   delegates to the security-policy `normalizeServerAddress` (imported as `normalizeAddressPolicy`, `electron-client/security-policy.js:78`): packaged builds accept `https:` only,
   unpackaged builds also accept `http:` for loopback hosts.
2. Redirects: **Implemented.** The `will-redirect` handler validates the target with
   `isAllowedAddress` (`main.js:443-453`); `onRedirect` (`security-policy.js:143`, used by the
   `net.request` redirect hooks at `main.js:226` and `:292`) applies the same rule.
   `will-redirect` is the preventable webContents event; `did-redirect-navigation` fires after
   the redirect and cannot cancel it, and `webRequest.onBeforeRedirect` is a webRequest event,
   not a webContents event. A redirect to a disallowed scheme/host is cancelled, never
   followed and then blocked only by CSP. **Note:** the `will-redirect` handler has no
   dedicated test; the `onRedirect` unit tests (`security-policy.test.mjs`) cover the same rule.
   See section 11.
3. The renderer's own Socket.IO/API URLs come from the injected endpoint; they are validated
   by `validateBareOrigin` (`public/js/core/server.js:60`) rather than trusted because the
   user typed them once. **Implemented.**
4. `connect-src` in the app CSP is built from the validated server origin only
   (`buildCsp`, `electron-client/server-session.js:51`). **Implemented.**

Why the app must enforce it: `wire-bundled` is registered `secure: true`, so the page is a
secure context and Web Crypto is available even when it talks to plain HTTP. The spike's Q2
experiment confirmed Chromium does **not** block `http://`/`ws://` from this scheme.
Therefore HTTPS-only is an application policy, not something the platform enforces.

Certificate validation is never disabled globally: no `--ignore-certificate-errors`, no
`certificate-error` handler that returns `callback(true)` for arbitrary certificates.

---

## 7. Session partitions (D3)

**Verified (code):** each server origin gets a persistent partition
(`persist:wire-server:<first 16 hex of sha256(origin)>`, `electron-client/server-session.js:22-25`),
so in bundled mode the window is created with `webPreferences.partition` (`electron-client/main.js:402-403`).

**Implemented:** for each server origin:

- The partition name is `persist:wire-server:<first 16 hex of sha256(origin)>`
  (`electron-client/server-session.js:22-25`); one stable partition per server.
- Pass it as `webPreferences.partition`.
- On that session, register (three registrations per partition):
  - `protocol.handle('wire-bundled', ...)` with the per-server CSP in the handler's
    response headers (`electron-client/server-session.js:51-56`),
  - `setPermissionRequestHandler` (`electron-client/server-session.js:59-62`),
  - `setPermissionCheckHandler` (`electron-client/server-session.js:65-94`).
- `protocol.registerSchemesAsPrivileged` stays a one-time, app-level call before `ready`;
  the scheme privileges are global, the handlers are per partition.
- Switching servers switches partitions (new partition per origin). Clearing a server's
  partition (e.g. via Electron's `session.clearStorageData({ partition })`) is **not
  implemented** — there is no `clear*` storage call anywhere in `electron-client/`; this
  remains **Planned**.

Chosen design (see `docs/stage4-forget-designs.md`, Design 2): two separate actions, **Forget saved server** (remove address and connection settings; implemented today as `server:forget` → `clearConfig`) and **Delete server data** (clear the per-server partition and identity-unlock keys; **not implemented**).

This is also what prevents server A's IndexedDB (`token`, pins, caches) from being visible
to server B on the same machine.

---

## 8. CSP applied by the app (requirement a)

### 8.1 `'self'` is `wire-bundled://app`, not the server

**Verified (code/spike).** The Q1/Q2 experiments showed the renderer on the bundled scheme
has origin `wire-bundled://app` (`docs/ELECTRON_BUNDLED_SPIKE_RESULTS.md`, Q1). In the CSP
header, `'self'` therefore resolves to `wire-bundled://app` — **not** to the configured
server origin. The server origin must be listed explicitly as a separate origin in
`connect-src` (and `wss://` separately, since `https://host` does **not** authorize
`wss://host`).

### 8.2 Every client load of server resources, traced with file:line

The bundled client fetches these resource classes from the server. Each is resolved through
`resolveServerUrl()` → `getServerEndpoint()` → the injected server base, so each counts
against `connect-src` (for fetch/XHR/WebSocket) or `img-src`/`media-src` (for elements):

| Resource class | Example endpoint | file:line | CSP directive |
|---|---|---|---|
| API fetch (JSON) | `/api/version`, `/api/auth/...` | `public/js/core/api.js:84`, `:204` | `connect-src` |
| Blob fetch → objectURL (avatars) | `/api/me/avatar/${userId}` fetched, then `URL.createObjectURL` | `public/js/ui/avatar.js:146` | `connect-src` (fetch) + `img-src` (`blob:`) |
| Blob fetch → objectURL (banners) | `/api/me/banner/${userId}` | `public/js/ui/avatar.js:180` | `connect-src` (fetch) + `img-src` (`blob:`) |
| Direct image load from server | `media.url` from `item.getMedia()` set on `img.src` | `public/js/files/files.js:829-838` (produces `media.url`), `public/js/files/viewer.js:217`, `:356` | `img-src` (`https://<server>`) |
| Direct audio load from server | attachment audio set on `audio.src` | `public/js/media/audio-player.js:1111`, `public/js/files/viewer.js:285` | `media-src` (`https://<server>`) |
| Direct video load from server | attachment video set on `video.src` | `public/js/media/video-player.js`, `public/js/files/viewer.js:249` | `media-src` (`https://<server>`) |
| Message sounds (local app asset, **not** a server resource) | `/audio/message-sent.wav` fetched then decoded | `public/js/notifications/message-sounds.js:64` | `connect-src` (`'self'` only) |
| File downloads | `/api/dm/attachments/<id>?download=1` | `public/js/files/download.js:88`, `:145` | `connect-src` |
| Socket.IO WebSocket | `/socket.io/?EIO=4&transport=websocket` | `public/js/core/socket.js:110` (`transports`) | `connect-src` (`wss://`) |
| Socket.IO polling fallback | `/socket.io/?EIO=4&transport=polling` | `public/js/core/socket.js:110` | `connect-src` (`https://`) |
| Share links | built from server origin | `public/js/files/links.js:41` | `connect-src` (when fetched) |

**Element vs fetch separation:** element `src`/`poster`/`backgroundImage` assignments that point directly at a server URL load through `img-src`/`media-src` and therefore need `https://<server>` in those directives. Avatars/banners are fetched first (`connect-src`) and exposed via `URL.createObjectURL`, so those elements see a `blob:` URL. The file viewer, however, assigns `media.url` directly to element `src` (`public/js/files/viewer.js:217` `img.src`, `:249` `video.src`, `:285` `audio.src`), so viewer elements see the server URL directly (not a `blob:` URL) and rely on `img-src`/`media-src` allowing `https://<server>`. Message sounds are bundled app assets (`public/audio/*.wav` served as `wire-bundled://app`), so they are `'self'`, not the server origin.

### 8.3 Directive table — exactly the required origins, no wildcards

`middleware/csp.js:41-54` is the server's policy that the app must mirror **plus** the
bundled client's cross-origin needs. `'self'` = `wire-bundled://app`; the server origin is
added explicitly per directive:

| Directive | Value | Why |
|---|---|---|
| `default-src` | `'self'` | Baseline; `'self'` is `wire-bundled://app`. |
| `script-src` | `'self'` | Bundled module scripts only; no inline/eval. |
| `style-src` | `'self'` | Fonts are self-hosted under `/fonts/` (`public/index.html` links `css/fonts.css`, not Google Fonts). No `'unsafe-inline'`. |
| `font-src` | `'self'` | Font files are bundled locally (`public/fonts/`); no `fonts.gstatic.com` reference is needed in the bundled client CSP. |
| `img-src` | `'self' data: blob: https://<server>` (+ loopback `http://localhost`/`127.0.0.1` in unpackaged dev) | Avatars/banners via `blob:` (fetched over `connect-src` — `public/js/ui/avatar.js:146,180` then `URL.createObjectURL`; `public/js/ui/avatar.js:227,271` assign blob: URLs, **not** server URLs), plus direct server image URLs set on `img.src` from `media.url` produced at `public/js/files/files.js:829-838` (`public/js/files/viewer.js:217,356`). |
| `media-src` | `'self' blob: https://<server>` (+ loopback `http://localhost`/`127.0.0.1` in unpackaged dev) | Audio/video via `blob:` (fetched over `connect-src`), plus direct server media URLs set on `audio.src`/`video.src` (`public/js/media/audio-player.js:1111`, `video-player.js`, `public/js/files/viewer.js:249,285`). Message sounds are bundled app assets, so they are `'self'`, not the server origin. |
| `connect-src` | `'self' https://<server> wss://<server>` (+ loopback `http://`/`ws://` only in unpackaged dev) | Both HTTPS and WSS origins are required; `https://host` does **not** authorize `wss://host`. Socket.IO starts with `websocket` and may fall back to `polling` (`public/js/core/socket.js:110`), so both the HTTP(S) and WS(S) origins of the server are needed. |
| `worker-src` | `'self' blob:` | Any worker/blob worker. The service worker is separate (Q5). |
| `object-src` | `'none'` | Missing from the old draft, present on the server (`middleware/csp.js:50`). |
| `base-uri` | `'self'` | As on the server. |
| `form-action` | `'self'` | As on the server. |
| `frame-ancestors` | `'none'` | As on the server. |
| `manifest-src` | `'self'` | Missing from the old draft, present on the server (`middleware/csp.js:54`). |

No directive uses `*`. `upgrade-insecure-requests` is only meaningful in an enforcing policy
and should not be used as a substitute for the HTTPS gate in section 6 (it does not fix
WebSocket or saved addresses). **Status: Planned.** The Q2 experiment did not test CSP
enforcement; it only proved the connections are mechanically possible.

### 8.4 Q5 status (service workers)

The spike's Q5 is **analysis only, not verified by experiment** (see
`docs/ELECTRON_BUNDLED_SPIKE_RESULTS.md`). Decision: the bundled client does **not** register
a service worker. The existing guard already skips non-HTTP(S) pages:

```js
!/^https?:$/.test(location.protocol)   // public/js/core/pwa.js:112-118
```

so `wire-bundled:` returns before `navigator.serviceWorker.register('/sw.js', ...)`.
Consequence: service-worker media streaming (`public/js/media/sw-stream-client.js`) is not
available; `MEDIA_STREAM_ENABLED` stays false. This is a stated limitation, not a claim that
service workers are impossible on the scheme.

---

## 9. Permissions (requirement b, D6)

**Verified (code):** per-partition permission handlers exist
(`electron-client/server-session.js:59-62`, `electron-client/server-session.js:65-94`).

**Implemented (handlers exist; policy list below not verified bullet-by-bullet)**, per persistent partition:

- `media`: allow only `audio` (`microphone`), **only when the requesting frame's origin is
  exactly `wire-bundled://app`** — the bundled app origin, not the server origin. Camera
  and all other media types are denied. The comparison uses the frame's normalized
  `protocol + '//' + host`, **not** `URL.origin` (which is `"null"` for `wire-bundled://`
  — see section 5.2).
- `clipboard-write` / `clipboard-sanitized-write`: allow for the bundled app origin only
  (the web UI calls `navigator.clipboard.writeText()`). `clipboard-read` is **denied**.
- `fullscreen`: allow for the bundled app origin only.
- `notifications`: **deny** in the renderer. Notifications go through the main process
  (`dm-notification:show`, already validated in `electron-client/main.js:801`). The web
  path currently calls `Notification.requestPermission()` / `new Notification()`
  (`public/js/notifications/web-notifications.js:31,50`); in the bundled client that path
  must be routed to the main process.
- `display-capture` (screen sharing): **deny**.
- `automatic-fullscreen`: **denied** (only user-gesture fullscreen is allowed).
- Everything else: deny by default.

Both `setPermissionRequestHandler` and `setPermissionCheckHandler` must implement the same
table; a request handler alone can be bypassed by permission checks. This follows the
owner decision; the Electron-45 screen-sharing note is a rationale, not a tested claim here.
Per the Electron 45 blog, a handler that grants `media` and denies everything else also
blocks `display-capture` (screen sharing); allowing it is an owner decision.

**Phase 2 (current server-loaded app, implemented):** the same rule runs with
`currentServerOrigin` in place of `wire-bundled://app`, and additionally allows clipboard
write (`clipboard-write` / `clipboard-sanitized-write`) and `fullscreen` for the server origin's
main frame, because both worked before Phase 2 and the web UI uses them. `clipboard-read` is
NOT granted: the web UI only calls `navigator.clipboard.writeText()`, and granting
`clipboard-read` would let the page read arbitrary clipboard contents from outside the page.
`clipboard-read` and `automatic-fullscreen` are intentionally not granted. All of these are
still origin- and main-frame-scoped. The check handler decides `media` from
`details.mediaType` (`audio` allowed, `video`/`unknown` denied); returning `false` for all
`media` would have blocked microphone requests before the request handler ran.

---

## 10. IPC hardening, openExternal, navigation (requirement c)

**Status at `7af3627` (re-verified).** `docs/ELECTRON_SECURITY_AUDIT.md` listed four gaps in
`electron-client/` at Phase 1. They are **fixed** (Phase 2); the code blocks in 10.1-10.3
below are the original *proposals* and differ in detail from what shipped:

- IPC sender check: every `ipcMain.handle`/`on` handler in `main.js` calls
  `senderIsTrusted(event, ...)` (`security-policy.js:193`: top frame only, exact connect-screen
  path, otherwise `originKey(frame.url)` must be an allowed origin). The three identity
  unlock-key handlers get the same check via the injected `isTrustedSender`
  (`identity-unlock-keys.js:60-62`).
- `setWindowOpenHandler` (`main.js:423`) denies the window and calls `openExternalSafely()`
  (`main.js:193`), which applies a scheme allowlist (`isAllowedExternalScheme`,
  `security-policy.js:33`) instead of passing any URL to `shell.openExternal`.
- `will-navigate` (`main.js:435`) **cancels** every navigation except the connect screen and
  the current server origin; invalid URLs are blocked inside a `try/catch`. It does not hand
  the target to the OS browser (the proposal in 10.3 did). `will-redirect` (`main.js:443`)
  adds the same-origin and HTTPS rule for server redirects.
- `app:relaunch`, `app:hardware-acceleration:set` and the other handlers have the sender check.

**Still open for Phase 4:** the navigation check compares `target.origin` (`main.js:446`),
which is `"null"` for `wire-bundled://app` (§5.2); and none of this runs per partition (§2).

### 10.1 IPC hardening with `senderFrame` checks

> **Implemented (Phase 2)** as `senderIsTrusted()` in `electron-client/security-policy.js:193`; see the status list above. The block below is the original proposal.

13.3a adds three Secret Key storage channels that use the stricter
`bundledSecretKeySenderIsTrusted()` (exact bundled top frame only, no connect
screen/server origin; server-loaded mode always refuses); see §5.6.

Every `ipcMain.handle`/`ipcMain.on` must validate the caller's frame before acting.
**`URL.origin` must NOT be used:** `new URL('wire-bundled://app/index.html').origin === 'null'`
in Node, so an `.origin` comparison would reject the bundled app itself. Compare the
normalized `protocol + '//' + host` instead.

```js
// PROPOSED, not applied. Compares scheme://host, never .origin.
function originKey(url) {
  const u = new URL(url);
  return u.protocol + '//' + u.host;
}

function senderIsTrusted(event, allowedOrigins) {
  const f = event.senderFrame;
  if (!f || f !== event.sender.mainFrame) return false; // top frame only
  try {
    return allowedOrigins.includes(originKey(f.url));
  } catch { return false; }
}
```

**Node check** (run with plain `node`; demonstrates the bundled helper accepts
`wire-bundled://app` and rejects `wire-bundled://evil`, `https://app` and invalid URLs):

```js
function originKey(url) {
  const u = new URL(url);
  return u.protocol + '//' + u.host;
}
const bundled = originKey('wire-bundled://app/index.html');   // 'wire-bundled://app'
const evil    = originKey('wire-bundled://evil/index.html');   // 'wire-bundled://evil'
const https   = originKey('https://app/index.html');            // 'https://app'
let invalid   = null;
try { invalid = originKey('not-a-url'); } catch { invalid = 'THREW'; }
console.log({ bundled, evil, https, invalid });
// bundled === 'wire-bundled://app'  -> accept
// evil      === 'wire-bundled://evil' -> reject (not in allowlist)
// https     === 'https://app'        -> reject (not in allowlist)
// invalid   === 'THREW'              -> reject
```

**Phase 2 — current server-loaded app.** The server-origin frame is matched with
`originKey(currentServerOrigin)` (never `.origin`). The connect screen is loaded via
`loadFile` (`file:` protocol; `electron-client/main.js:514`) so its `event.senderFrame.url`
begins with `file://`; **`originKey()` must NOT be used for the connect screen**, because it
reduces every `file:` URL to `file://` and cannot distinguish `renderer/connect.html` from
other local files. Match it by exact file path instead:

```js
// PROPOSED, not applied. Phase 2.
const { pathToFileURL } = require('node:url');
const CONNECT_SCREEN_PATH = path.join(__dirname, 'renderer', 'connect.html');
const CONNECT_SCREEN_PATHNAME = pathToFileURL(CONNECT_SCREEN_PATH).pathname; // e.g. '/renderer/connect.html'

function senderIsConnectScreen(event) {
  const f = event.senderFrame;
  if (!f || f !== event.sender.mainFrame) return false;
  try {
    return f.protocol === 'file:' && new URL(f.url).pathname === CONNECT_SCREEN_PATHNAME;
  } catch { return false; }
}
```

Allowed senders per channel (Phase 2):

| Channel | file:line | Allowed sender | Rule |
|---|---|---|---|
| `server:get-saved` | `ipcMain.handle('server:get-saved')` in `electron-client/main.js:869` | top frame only; server-loaded: exact connect-screen path only (`allowedOrigins` is `[]`); bundled: exact connect-screen path or bundled app origin (`allowedOrigins` ignored) | `senderIsTrusted(event, [], CONNECT_SCREEN_PATHNAME, bundledAppOrigin())` |
| `server:forget` | `ipcMain.handle('server:forget')` in `electron-client/main.js:877` | top frame only; server-loaded: exact connect-screen path only (`allowedOrigins` is `[]`); bundled: exact connect-screen path or bundled app origin (`allowedOrigins` ignored) | `senderIsTrusted(event, [], CONNECT_SCREEN_PATHNAME, bundledAppOrigin())` |
| `server:connect` | `ipcMain.handle('server:connect')` in `electron-client/main.js:885` | top frame only; server-loaded: exact connect-screen path only (`allowedOrigins` is `[]`); bundled: exact connect-screen path or bundled app origin (`allowedOrigins` ignored) | `senderIsTrusted(event, [], CONNECT_SCREEN_PATHNAME, bundledAppOrigin())`, then `normalizeServerAddress` validates the address |
| `server:show-connect-screen` | `ipcMain.handle('server:show-connect-screen')` in `electron-client/main.js:775` | top frame only; server-loaded: current server origin or exact connect-screen path; bundled: exact connect-screen path or bundled app origin (`allowedOrigins` ignored) | `senderIsTrusted(event, [currentServerOrigin].filter(Boolean), CONNECT_SCREEN_PATHNAME, bundledAppOrigin())` |
| `identity:store-unlock-key` | `ipcMain.handle('identity:store-unlock-key')` in `electron-client/main.js:720` | top frame only; server-loaded: current server origin or exact connect-screen path; bundled: exact connect-screen path or bundled app origin (`allowedOrigins` ignored) | `senderIsTrusted(event, [currentServerOrigin].filter(Boolean), CONNECT_SCREEN_PATHNAME, bundledAppOrigin())` via injected `isTrustedSender` (also requires a non-null stored origin, `identity-unlock-keys.js:60-63`) |
| `identity:get-unlock-key` | `ipcMain.handle('identity:get-unlock-key')` in `electron-client/main.js:724` | top frame only; server-loaded: current server origin or exact connect-screen path; bundled: exact connect-screen path or bundled app origin (`allowedOrigins` ignored) | `senderIsTrusted(event, [currentServerOrigin].filter(Boolean), CONNECT_SCREEN_PATHNAME, bundledAppOrigin())` via injected `isTrustedSender` (also requires a non-null stored origin, `identity-unlock-keys.js:60-63`) |
| `identity:clear-unlock-key` | `ipcMain.handle('identity:clear-unlock-key')` in `electron-client/main.js:728` | top frame only; server-loaded: current server origin or exact connect-screen path; bundled: exact connect-screen path or bundled app origin (`allowedOrigins` ignored) | `senderIsTrusted(event, [currentServerOrigin].filter(Boolean), CONNECT_SCREEN_PATHNAME, bundledAppOrigin())` via injected `isTrustedSender` (also requires a non-null stored origin, `identity-unlock-keys.js:60-63`) |
| `app:hardware-acceleration:get/set` | `ipcMain.handle('app:hardware-acceleration:get')` in `electron-client/main.js:739` and `ipcMain.handle('app:hardware-acceleration:set')` in `electron-client/main.js:746` | top frame only; server-loaded: current server origin or exact connect-screen path; bundled: exact connect-screen path or bundled app origin (`allowedOrigins` ignored) | `senderIsTrusted(event, [currentServerOrigin].filter(Boolean), CONNECT_SCREEN_PATHNAME, bundledAppOrigin())` |
| `app:relaunch` | `ipcMain.handle('app:relaunch')` in `electron-client/main.js:757` | top frame only; server-loaded: current server origin or exact connect-screen path; bundled: exact connect-screen path or bundled app origin (`allowedOrigins` ignored) | `senderIsTrusted(event, [currentServerOrigin].filter(Boolean), CONNECT_SCREEN_PATHNAME, bundledAppOrigin())` |
| `dm-notification:show` | `ipcMain.on('dm-notification:show')` in `electron-client/main.js:801` | top frame only; server-loaded: current server origin or exact connect-screen path; bundled: exact connect-screen path or bundled app origin (`allowedOrigins` ignored) | `senderIsTrusted(event, [currentServerOrigin].filter(Boolean), CONNECT_SCREEN_PATHNAME, bundledAppOrigin())` |
| `app:hardware-acceleration:*` via `preload.js` | `getHardwareAcceleration` in `electron-client/preload.js:75` and `setHardwareAcceleration` in `electron-client/preload.js:78` | — | preload gate only exposes these to remote pages; main-handler rule above applies |

The proposal block above uses a helper named `senderIsConnectScreen`; the shipped code uses `senderIsTrusted` in `electron-client/security-policy.js:193`.

`currentServerOrigin` is the exact server origin the main process connected to
(the `normalizeServerAddress` result), compared with `originKey()`, never
`.origin`. `claimedOrigin` supplied by the renderer is dropped — the bucket is derived from
the origin the main process connected to plus the user id (`docs/ELECTRON_SECURITY_AUDIT.md`,
section b).

**Phase 4 — bundled client.** In bundled mode `senderIsTrusted` accepts exactly the origin passed as its fourth argument `bundledAppOrigin()` — `BUNDLED_APP_ORIGIN`, `'wire-bundled://app'` (`electron-client/main.js:554`) — and ignores `allowedOrigins` (`electron-client/security-policy.js:211-217`); in server-loaded mode it uses `allowedOrigins` (`:221`). Server pages
never load in the window (§10.3), so no server origin is ever allowed. The helper accepts
`wire-bundled://app` and rejects `wire-bundled://evil`, `https://app`, `http://...`,
`file://...` and invalid URLs (per the Node check above).

Apply `senderIsTrusted` to every handler: `identity:store-unlock-key` in `electron-client/main.js:720`,
`identity:get-unlock-key` in `electron-client/main.js:724`, `identity:clear-unlock-key` in `electron-client/main.js:728`,
`app:hardware-acceleration:get/set` in `electron-client/main.js:739` and `electron-client/main.js:746`, `app:relaunch` in `electron-client/main.js:757`,
`server:show-connect-screen` in `electron-client/main.js:775`, `dm-notification:show` in `electron-client/main.js:801`,
`server:get-saved` in `electron-client/main.js:869`, `server:forget` in `electron-client/main.js:877`, `server:connect` in `electron-client/main.js:885`.
For identity storage, drop the renderer-supplied `claimedOrigin` and derive the bucket from
the origin the main process connected to (Phase 2: `currentServerOrigin`; Phase 4: the
per-partition bundled mapping) plus the user id — `claimedOrigin` adds nothing because the
main process already knows the real frame origin (`docs/ELECTRON_SECURITY_AUDIT.md`, section b).

### 10.2 `openExternal` allowlist

> **Implemented (Phase 2)** as `openExternalSafely()` (`main.js:193`) with `isAllowedExternalScheme` (`security-policy.js:33`). The block below is the original proposal.

Only `http:` and `https:` may be handed to the OS; every other scheme is denied:

```js
function openExternalSafely(rawUrl) {
  let u;
  try { u = new URL(rawUrl); } catch { return; }
  if (u.protocol === 'http:' || u.protocol === 'https:') shell.openExternal(u.toString());
}
```

Used by both `setWindowOpenHandler` and the `will-navigate` fallback. `shell.openExternal(url)`
with an arbitrary scheme (`file:`, `smb:`, `ms-*`, custom app protocols, etc.) is **not**
allowed.

### 10.3 Navigation lock / window open handler

> **Implemented (Phase 2)** at `main.js:423-453`. Differs from the proposal: a blocked `will-navigate` is cancelled, not offered to the OS browser. The block below is the original proposal.

**Phase 2 — current server-loaded app.** Only the exact connect-screen `file:` URL may
load locally; server pages load via `loadURL(serverUrl)`. `will-navigate` allows only the
connect screen file and the current server origin; everything else is cancelled and offered
to the OS browser only for `http:`/`https:`:

```js
// PROPOSED, not applied. Phase 2 variant.
const { pathToFileURL } = require('node:url');
const CONNECT_SCREEN_PATH = path.join(__dirname, 'renderer', 'connect.html');
const CONNECT_SCREEN_PATHNAME = pathToFileURL(CONNECT_SCREEN_PATH).pathname; // e.g. '/renderer/connect.html'

mainWindow.webContents.setWindowOpenHandler(({ url }) => {
  openExternalSafely(url);
  return { action: 'deny' };
});

mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
  let target;
  try { target = new URL(targetUrl); } catch { event.preventDefault(); return; }
  // Ignore query/hash: loadFile(path, { query }) appends ?auto=1 etc.
  const isConnectScreen =
    target.protocol === 'file:' && target.pathname === CONNECT_SCREEN_PATHNAME;
  const isCurrentServer = currentServerOrigin && target.origin === currentServerOrigin;
  if (!isConnectScreen && !isCurrentServer) {
    event.preventDefault();            // cancel: never followed in-process
    openExternalSafely(targetUrl);     // http/https only to the OS browser
  }
});
```

`file:` is **not** generally allowed — only the exact connect-screen path (with any query
string). `new URL()` is wrapped in try/catch (the `isAllowedNavigationUrl` helper). Comparing against
`pathToFileURL(CONNECT_SCREEN_PATH).pathname` avoids breaking on spaces or Windows paths,
where a naive string compare against `CONNECT_SCREEN_PATH` would fail.

**Phase 4 — bundled client.** Only the exact bundled origin may load in the window; server
pages never load (the window loads `wire-bundled://app/index.html` directly), and `file:`
is not generally allowed:

```js
// PROPOSED, not applied. Phase 4 variant.
const BUNDLED = 'wire-bundled://app';

mainWindow.webContents.setWindowOpenHandler(({ url }) => {
  openExternalSafely(url);
  return { action: 'deny' };
});

mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
  let target;
  try { target = new URL(targetUrl); } catch { event.preventDefault(); return; }
  const isBundled = target.protocol === 'wire-bundled:' && originKey(target) === BUNDLED;
  if (!isBundled) {
    event.preventDefault();
    openExternalSafely(targetUrl);
  }
});
```

`originKey()` is the protocol+host helper from §10.1. `window.open` is always denied
(`action: 'deny'`) and, if `http:`/`https:`, opened in the user's OS browser via
`openExternalSafely`.

### 10.4 Protocol path safety + build-time integrity manifest (spike Q6)

**Status: design, verified only in spike Q6 (`electron-client/spike/protocol-handler-with-integrity.js:4`, `:16-19`, `:38-42`); not implemented in the production handler `electron-client/protocol-handler.js` (which checks traversal at `:79-103` but has no manifest).**

**Verified (experiment, spike Q6).** `docs/ELECTRON_BUNDLED_SPIKE_RESULTS.md`, Q6:
14/14 manifest, tamper and traversal checks pass on a temp copy of `public/`.

Handler rules:
- URL-decode; reject undecodable input, NUL and backslash (403 "forbidden characters").
- `path.posix.normalize`; reject `..` segments or absolute paths (403 "path traversal blocked").
- Look the file up in the integrity manifest — the manifest is an **allowlist**: anything not listed is 404 "not in manifest".
- Re-check the resolved path stays under the root.
- Hash the file on every read and compare to the manifest (SHA-256); mismatch → 500 "integrity check failed".

The manifest is generated **at build time** (electron-builder `afterPack` or a dedicated
build step) and covers every file under `public/` that the protocol handler may serve,
including `public/audio/*.wav`, `public/img/logo.jpg`, `public/fonts/*` and all of
`public/js/**`. Limits: the manifest is regenerated on every build; a one-byte flip to any
listed file causes a 500; any file not in the manifest (including an attacker-injected
`injected.js`) returns 404.

Note on ASAR: ASAR gives **no** integrity or tamper detection by itself. ASAR integrity
checking is disabled by default and is enabled at package time with the
`EnableEmbeddedAsarIntegrityValidation` fuse; the docs list support for macOS
(electron >= 16) and Windows (electron >= 30) and do not list Linux; you typically also
enable `OnlyLoadAppFromAsar`. Whether electron-builder 26.18.0 provides the header hash and
flips these fuses is **[NOT VERIFIED]**. On Linux there is, per those docs, no built-in
ASAR integrity check, so the per-read manifest check would be the only runtime integrity
check there. Limit: an attacker who can modify the installed app files can also modify the
manifest and handler code, so the manifest detects corruption and partial tampering of
`public/`; its strength against a local attacker depends on OS code signing and the fuses.
It does not address a malicious SERVER, which never touches these files; that protection
comes from bundling the client at all.

### 10.5 Socket.IO CORS allowance for bundled origin only

**Verified (experiment, Q3).** `docs/ELECTRON_BUNDLED_SPIKE_RESULTS.md`, Q3: Electron sends
`Origin: wire-bundled://app` from the bundled page.

- `middleware/cors.js:26-29`: `cors({ origin: true, credentials: false })`. `origin: true`
  reflects the request Origin; `credentials:false` means no
  `Access-Control-Allow-Credentials` is ever sent. This already works for the bundled
  origin — **no server change is needed** for the HTTP middleware.
- `config/socket.js:32` `allowedSocketOrigins()` always includes the bundled origin
  `wire-bundled://app` (`config/socket.js:19`) and adds `CLIENT_URL` only when it is a
  non-empty string that is not already the bundled origin; the Socket.IO CORS origin is
  set from it at `config/socket.js:46`. No wildcards, no reflection, no credentials.

---

## 11. Redirects (requirement e)

Redirects can reach the bundled client through four paths. Each is listed below with the
control that applies and its verification status.

### 11.1 Navigation (`will-navigate`) — blocking for in-window navigation

The main-process `will-navigate` handler (section 10.3) validates the target URL's scheme
and origin **before** the navigation is followed. A disallowed target is **cancelled**
(`event.preventDefault()`) and optionally offered to the OS browser via `openExternalSafely`
— it is never followed in-process.

`will-navigate` covers top-frame navigations in the window only. It does **not** cover
server-driven HTTP redirects (those are handled by the network stack / CSP, see §11.2 and
§11.3). `will-redirect` is the webContents event for in-window redirects that can be
prevented; `did-redirect-navigation` fires after the redirect has been followed and
therefore **cannot** block it (§11.4). `webRequest.onBeforeRedirect` is a webRequest event,
not a webContents event, and cannot block navigation.

### 11.2 Renderer `fetch()` / XHR / WebSocket

The renderer's `fetch()` calls go through `resolveServerUrl()` → injected server base
(`public/js/core/api.js:84`, `:204`). Socket.IO uses `transports: ['websocket','polling']`
(`public/js/core/socket.js:110`). All of these are governed by the app CSP `connect-src`
(section 8): a redirect to a host not in `connect-src` is blocked by the browser's CSP
enforcement. There is **no** main-process interception of renderer-level redirects — the
CSP is the control.

### 11.3 Main-process `net.request` — policy per call

Electron's `net.request`/`ClientRequest` supports `redirect: 'follow'` (default) |
`'error'` | `'manual'`, with a `'redirect'` event and `followRedirect()` (Electron 45
`net` API). Neither current call sets `redirect`, so both use the default `'follow'`;
neither installs a `'redirect'` handler, so redirects are followed automatically and there
is **no** per-redirect allowlist or blocking hook on `net.request` itself. `will-navigate`
does not apply to `net.request`.

**Required policy (Step 1c — implement both calls):**

```js
// PROPOSED, not applied. Use for every net.request call.
function buildRequestOptions(serverUrl, path) {
  const url = serverUrl.endsWith('/') ? serverUrl.slice(0, -1) + path : serverUrl + path;
  return {
    method: 'GET',
    url,
    redirect: 'manual',          // never follow redirects blindly
  };
}

// Called inside the 'redirect' event handler.
function onRedirect(event, redirectUrl) {
  try {
    const target = new URL(redirectUrl);              // event.redirectUrl, not response.url
    const allowed =
      target.origin === currentServerOrigin &&
      (target.protocol === 'https:' ||
        (!app.isPackaged && /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])/.test(target.origin)));
    if (allowed) {
      event.followRedirect();                          // proceed only for same-origin HTTPS
    } else {
      event.abort();                                    // redirect to a different host/scheme
      showUserMessage('Server redirected to a different address. Please enter the final address.');
    }
  } catch {
    event.abort();
    showUserMessage('Server redirected to an invalid address.');
  }
}
```

The rule applied to both `net.request` calls:

| Call | file:line | `redirect` policy | What happens on redirect |
|---|---|---|---|
| `testServerReachable()` | `electron-client/main.js:208` | `'manual'` | Follow only if `redirectUrl` is `currentServerOrigin` and passes the HTTPS rule (§6); otherwise abort and ask the user to enter the final address. Any final HTTP response still counts as reachable. |
| `checkServerVersion()` | `electron-client/main.js:270` | `'manual'` | Same rule; on abort or failure, resolve to `null` (non-fatal) so connecting is never blocked by the version check (`main.js:270`). |

**Use `event.redirectUrl`, not `response.url`** — `response.url` is the final URL after following, which defeats the check.

| Call | file:line | Current `redirect` policy | What happens on redirect today |
|---|---|---|---|
| `testServerReachable()` | `electron-client/main.js:208` | `'follow'` (default, not set) | Any final HTTP response (even 401/403/404) counts as reachable; redirects to another host are followed. Non-fatal: network failure rejects. |
| `checkServerVersion()` | `electron-client/main.js:270` | `'follow'` (default, not set) | Only the final response body is parsed for the version string; a failed/non-200 version check resolves to `null` and is non-fatal (`main.js:270`). |

**Not currently implemented:** the `'manual'` policy and `'redirect'` handler above; they must be added in Phase 2.

### 11.4 Official Electron 45 docs citation and untested behavior

Electron 45 documentation
(https://www.electronjs.org/docs/latest/api/web-contents) describes `will-navigate`,
`did-start-navigation`, `did-redirect-navigation` and `did-navigate`. `will-navigate` is the
blocking event (`event.preventDefault()` cancels the navigation). `did-redirect-navigation`
fires **after** a redirect has been followed, so it is **not a blocking control** — it
observes, it does not prevent. The claim that `did-redirect-navigation` can block a redirect
is **false** and is **not** restored here.

**Not verified inside Electron:** exact redirect behaviour for `wire-bundled://` pages,
behaviour of the CSP on that scheme, per-partition protocol handlers, and any
Windows/macOS build. These are Phase 4 tests, not claims.

---

## 12. Updates (D5) — version compatibility, upgrade and rollback tests

**Verified (code):** the main process calls `GET /api/version`
(`net.request` in `electron-client/main.js:274`), compares versions (`isNewerVersion` in `main.js:349`), and sends
`app-update:available` to the renderer (`main.js:532`). It never downloads or executes an
installer.

**Planned:** keep the check, show a notification plus a **fixed link** that is compiled into
the app (project site / release page), and never load app code from the server. No
auto-download, no server-provided installer URL, no update of the bundle over HTTP. Code
signing remains open (D7), so no signed-update claim is made.

**Version compatibility:** `isNewerVersion()` (`main.js:349`) parses `X.Y.Z` and compares
component-wise; prerelease suffixes are accepted but ignored in comparison. A test must
cover: equal version → no notice; server newer → notice; server older → no notice; malformed
version → no notice, no crash.

**New client against an old server.** A bundled client may connect to a server that pre-dates
the bundled-client requirements (for example one without the Socket.IO CORS allowance for
`wire-bundled://app`, §10.5). Detection:
- Socket.IO polling fallback fails CORS when `config/socket.js` has `origin: false` and no
  `CLIENT_URL`/`wire-bundled://app` allowance (`config/socket.js:19-21`); the client falls
  back to WebSocket-only (`transports: ['websocket','polling']`, `public/js/core/socket.js:110`) and the
  polling transport errors.
- `/api/version` still returns the server version (`net.request` in `main.js:274`), so `isNewerVersion()` can
  compare, but the server has no bundled-client awareness.
- The bundled client cannot upgrade the server. What the user sees is an owner decision
  (open question): show the fixed update notice pointing at the server operator, or allow
  the connection with degraded real-time transport (WebSocket only) and warn that polling is
  unavailable. Not decided — mark as open question (§17, item 5).

**Upgrade test:** install old version → connect → configure server → upgrade to bundled
version → verify the app starts and shows the connect screen (or migrates per D4).

**Rollback test:** uninstall bundled version → reinstall old version → verify config files
(`server-config.json`, `app-settings.json`) are still readable and the old app connects.

---

## 13. Self-signed and private-CA servers — open question

`utils/tlsSetup.js` offers a "wireguard" mode that generates a **self-signed** certificate
for a private IP. Its old header comment claimed the Electron client pins the certificate
fingerprint in `main.js`; that claim was false and was corrected in roadmap 10.1 (the
comment now says pinning is planned, not built).

**Verified false today (10.1):** `electron-client/main.js` contains no `certificate-error`
handler and no `setCertificateVerifyProc`, and no fingerprint storage. Pinning exists only
in the spike (`electron-client/spike/test-q2-options.js`). A packaged client pointed at a
self-signed/private-CA server would therefore fail the TLS connection with a certificate
error; there is no user path today.

Options for the owner (none implemented):

1. **Public CA only (recommended).** Domain mode with Caddy/Let's Encrypt. Private-IP users
   are out of scope for the packaged client.
2. **Operator installs a private CA** into the OS trust store. The client keeps normal
   certificate validation; no bypass code. LAN operators can do this with their own CA.
3. **SPKI pinning at first connect (chosen direction, roadmap 10.2).** Store the SHA-256
   of the DER SubjectPublicKeyInfo per server; on mismatch, hard-fail; check hostname and
   validity dates too. This replaces CA chain validation with an exact-key equality for
   that host, and unlike a whole-certificate pin it survives certificate renewal (10.1
   keeps the key stable; see `docs/TLS_PINNING_DESIGN.md`). It is a deliberate, reviewed
   exception — not "disable certificate validation" — and needs its own tests (10.2).
4. **Unpackaged dev only:** loopback HTTP (section 6). This does not solve self-signed LAN
   production servers.

Recommendation: option 1, with option 2 for operators who control their own CA. Option 3
(SPKI pinning) is the direction chosen for roadmap 10.2 for self-signed operators; the
decision and threat model live in `docs/TLS_PINNING_DESIGN.md`. The client must never ship
an accept-all
certificate handler.

---

## 14. Document-vs-code verification table

| Claim checked | Result | Evidence |
|---|---|---|
| `resolveServerUrl()` returns relative URLs outside Capacitor, so changing only `getServerEndpoint()` is insufficient | **True** | `public/js/core/server.js:73-76` and `:104-111` |
| `URL.origin` for `wire-bundled://app` is `"null"` in Node | **True** | `node -e` against WHATWG URL; renderer origin is `wire-bundled://app` per spike Q1 |
| Origin checks (including remember-me) must not compare `.origin` | **Implemented** | `electron-client/main.js`: `isAllowedNavigationUrl` handles `origin === 'null'` via `protocol + '//' + host`; `senderIsTrusted` and `originKey` compare `originKey` (not `.origin`); remember-me origin via `getIdentityStorageOrigin` (`public/js/core/auth.js`) |
| All servers would share storage under one bundled origin | **Mitigated (D3)** | In bundled mode each server gets its own storage partition (D3: `partitionNameForServer`, `electron-client/server-session.js:22-25`, assigned at `electron-client/main.js:402-403`) and the token key is per server (`tokenStorageKey()`, `public/js/core/auth.js:58-60`; the unscoped `'token'` only as legacy fallback/migration, `public/js/core/auth.js:66-80`), mitigating the original cross-server storage-sharing risk. Endpoint-prefixed stores remain defence in depth. |
| Browser data under the old server origin is not visible to the new origin | **True** | origin-scoped IndexedDB `public/js/crypto/keys/unlock-key-store.js:19,41`; `public/js/crypto/keys/peer-trust.js:191-193` |
| `config/socket.js` CORS uses `CLIENT_URL` or `false`, not `origin: true` | **True** | `config/socket.js:19-21`. The HTTP middleware does use `origin: true` (`middleware/cors.js:26-29`); do not conflate them. With `origin:false`, WebSocket transport is unaffected but the polling fallback has no CORS headers — relevant because the client lists `['websocket','polling']` (`public/js/core/socket.js:110`). |
| The proposed CSP missed directives the server policy needs | **True for the old draft; no longer true of the shipped policy** | the old draft missed `media-src`, `object-src`, `manifest-src` and explicit `wss:`/dev `ws:`. The server policy in `middleware/csp.js` now lists those and has no external font origin (`style-src 'self'`, `font-src 'self'`). |
| `electron-client/package.json` `build.files` does not include `public/` | **False** | `public/**/*` is in `files` (`electron-client/package.json:28-42`, `public/**/*` at `:37`); the `wire-bundled://` handler serves it (`server-session.js:51-56`) |
| Service worker (Q5) | **Analysis only, not experimentally verified**; decision: no SW in bundled client | `public/js/core/pwa.js:112-118`; spike Q5 |
| `utils/tlsSetup.js` says `main.js` pins the certificate | **False today** | no cert handler in `electron-client/main.js`; pinning only in `spike/test-q2-options.js:329-351` |

**Not verified inside Electron:** the exact origin string in `event.sender.getURL()` for
`wire-bundled://`, behavior of the CSP on that scheme, per-partition protocol handlers,
permission handler results, redirect handling, and any Windows/macOS build. These are Phase 4
tests, not claims.

---

## 15. Phase test plan (phases 2-7; planned, nothing here is implemented)

| Test | Phase | What it must prove |
|---|---|---|
| Origin normalization | 2 | `wire-bundled://app` compares equal across main and renderer without using `.origin`; IPC rejects a different host/port. |
| HTTPS gate | 2 | Packaged: `http://` and `ws://` are rejected for connect, saved address and redirect. Unpackaged: only loopback allowed. No env/setting override. |
| Partition isolation | 4 | Two servers get different `persist:server:*` partitions; the second cannot read the first's token/pins. |
| CSP | 4 | Injected on every document response; `connect-src` includes exactly the chosen HTTPS/WSS origins; violation for another host is blocked. `'self'` resolves to `wire-bundled://app`. |
| Permissions | 4 | Microphone allowed only for `wire-bundled://app` main frame (protocol+host, not `.origin`); camera, notifications in renderer, display-capture and unknown permissions denied; check handler agrees with request handler. |
| Protocol handler | 4 | Traversal (`../`), absolute paths and files outside `public/` rejected (`electron-client/protocol-handler.js:79-103`); packaged files come from `app.asar`. Integrity manifest (tampered file → 500, unknown file → 404) was verified in spike Q6 only (`electron-client/spike/protocol-handler-with-integrity.js:16-19`, `:38-42`); the production handler has no manifest. |
| IPC senderFrame | 2 | Every handler rejects a non-top-frame or wrong-origin caller. |
| openExternal allowlist | 2 | Only `http:`/`https:` handed to the OS; `file:`, `smb:`, custom schemes denied. |
| Navigation lock | 2 | `will-navigate` cancels disallowed targets; `window.open` is denied and opened externally only for allowed schemes. |
| Socket.IO CORS | 5 | `wire-bundled://app` allowed; arbitrary origins rejected; `CLIENT_URL` or explicit allowlist, not blanket `origin: true`. |
| Update notice | 7 | A newer `/api/version` produces only a notice; no fetch of app code/installer from the server. |
| Migration | — | **Dropped:** no desktop build was ever distributed, so there is no installed base to migrate. |
| Certificate strategy | — (§13, open question) | Whatever the owner picks in section 13 is tested: self-signed fails closed by default; a pinned cert only matches the stored fingerprint. Not assigned to a numbered phase; owner decision pending (D7). |

---

## 16. Old-document section mapping

The previous revision of this document (`git show 93f44ae:docs/ELECTRON_BUNDLED_CLIENT_DESIGN.md`)
had the sections below. Each is mapped to its new location, or explained why it was dropped.
Subsections are included where they exist in the old file.

| Old section (line in `93f44ae`) | New location / disposition |
|---|---|
| 1. Threat Model (line 10) | §3 Threat model (token row corrected, status labels added) |
| 2. Recommended Architecture (line 48) | §4 Architecture (direct connection; no network bridge — Q2/D1). Old line 52-54 already states the bridge is **not** technically required, only optional. |
| 3. IPC Hardening Plan (line 98) | §10 IPC hardening, openExternal, navigation (protocol+host checks, not `.origin`) |
| 4. openExternal Allowlist (line 131) | §10.2 `openExternal` allowlist (`http:`/`https:` only) |
| 5. Navigation Lock (line 165) | §10.3 Navigation lock — Phase 2 allows only the exact connect-screen `file:`; Phase 4 allows only the exact bundled origin (old line 201's `did-redirect-navigation` blocking claim is not restored — it cannot block) |
| 6. CSP Applied by App (line 205) | §8 CSP (`'self'` = `wire-bundled://app`, server origin listed explicitly per directive) |
| Client Changes Needed (line 249, unnumbered) | §5 Origin, URLs and storage (`resolveServerUrl()` must change with `getServerEndpoint()`) |
| 7. Update Strategy (line 258) | §12 Updates (notification only; version compatibility added; new-client/old-server behavior) |
| 8. Server-Side Changes (PROPOSED DIFFS) (line 296) | §10.5 Socket.IO CORS for bundled origin only; version endpoint unchanged (§12) |
| 8. Server-Side Changes → 4. APK Info Endpoint (line 335) | Not restored as a requirement: APK download link is out of scope for the bundled client; update is a notice with a fixed in-app link (D5, §12). |
| 9. Client Changes in public/ (PROPOSED DIFFS) (line 341) | §5.1 + proposed client diffs (`getServerEndpoint()`/`resolveServerUrl()` injectable server base) |
| 10. Test Plan (line 409) | §15 Phase test plan (phases 2-7 only) |
| 11. Risks & Open Questions (line 459) | §13 Self-signed/private-CA; §17 Open questions |
| 12. Decisions the Owner Must Make Before Phase 2 (line 483) | §1 Locked decisions (D1-D7); remaining open questions in §17 |

Claims from the old draft that are **contradicted by code or decisions and therefore not restored** (each quoted with a line number from `93f44ae`):
- Old line 28: "Code is bundled in `app.asar`, integrity-verified on every load" — **false**: ASAR gives no integrity or tamper detection by default; a build-time integrity manifest with per-read SHA-256 comparison is the planned replacement (§10.4, design only).
- Old lines 189-190: `target.origin === BUNDLED_ORIGIN` in the navigation lock — **false**: `new URL('wire-bundled://app/index.html').origin === 'null'`, so `.origin` must not be compared; use `protocol + '//' + host` (§5.2, §10.1).
- Old line 201: block disallowed targets "via `did-start-navigation` and `did-redirect-navigation`" — **false**: `did-redirect-navigation` fires after the redirect has been followed and cannot block it; only `will-navigate` can prevent a navigation (§11).
- Old line 272: version check "Same, but via main-process bridge" — **false**: there is no network bridge; `net.request` is used directly (`main.js:274`, Q2/D1).

Not removed as "claimed by the old draft" because the old draft does not contain a quotable line for them: "microphone allowed for the server origin" (no permission section in the old draft), and "CSP `connect-src 'self'` covers the server" (old line 225 lists `currentServerOrigin` separately, so it does not claim `'self'` alone covers the server).

---

## 17. Open questions

1. **Code signing** (D7): EV certificate (Windows), Apple Developer Program/notarization
   (macOS), GPG (Linux) — budget and timeline.
2. **Self-signed/private-CA strategy** (§13): public CA only, private CA in the OS
   trust store, or exact-certificate pinning. No bypass is implemented either way.
3. **Network model detail** (D1): whether an optional main-process bridge is ever added
   for tighter destination control is a security-versus-complexity choice, not a
   technical necessity — direct connection works per Q2.
4. **Web Notifications** (§9): decide whether the renderer's `Notification.requestPermission()`
   path is allowed for `wire-bundled://app` or relies only on the main-process path
   (`electronAPI.showDmNotification`).
5. **New client against an old server** (§12): Resolved for servers whose Socket.IO CORS
   includes `wire-bundled://app` — `allowedSocketOrigins()` always allows the bundled
   origin (`config/socket.js:32-41`).
   Still open for servers predating that change: whether the client shows the
   update notice or falls back to WebSocket-only transport.

---

*Phase 1 only. No Electron implementation, no packaging change and no server change is made
by this document. Windows/macOS builds, a real microphone in Electron, CSP enforcement on the
custom scheme and permission-handler behaviour remain unverified.*

---

## Review log (re-verification against `7af3627`)

Changes made to this document in that pass:

1. Header: added the *Re-verified against code at* line.
2. Introduction: `main.js:380` corrected to `main.js:464`; the claim that permission handlers
   are all Planned was narrowed (a default-session handler is implemented).
3. §2 table rewritten: packaged file list (adds `identity-unlock-keys.js`, `security-policy.js`);
   page origin line number; session partition line numbers; **permission handler now exists
   (default session only)**; new rows for navigation/external links and IPC sender checks;
   update flow (renderer confirmation, remote-mode `updateServiceWorker()` is a no-op);
   HTTPS enforcement split into the main-process policy (`normalizeServerAddress` in
   `security-policy.js:78`, imported as `normalizeAddressPolicy` in `main.js:23`; packaged =
   https only, unpackaged adds loopback http, redirects covered) and the UI-side remote-mode rule.
4. §5.1 rewritten: `getServerEndpoint()` and `resolveServerUrl()` **do** have remote mode now.
5. §5.2: removed the `unlockKeyStoreOrigin()` bullets (function no longer exists); described
   `identity-unlock-keys.js` and `getStoreOrigin()`.
6. §5.3: replaced stale line numbers with the storage names and key formats; added the
   behavioural test reference and the observed unscoped `'token'` leak between servers under
   one UI origin (historical; since superseded by the per-server token key).
7. New §5.5: the `window.wireHost` contract.
8. §10 intro: the four "gaps" are fixed; status notes added to §10.1, §10.2 and §10.3.

**Not re-verified in that pass** (line numbers and statements may be stale): §1, §3, §4, §6,
§7, §8, §9, §10.4, §10.5, §11 and later. In particular §10.5 (Socket.IO CORS) was only
touched by the tests, which run with `CLIENT_URL` set to the UI origin and show that setting is
sufficient for both HTTP and Socket.IO polling.
