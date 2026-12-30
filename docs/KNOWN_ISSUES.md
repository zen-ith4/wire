# Known issues

## Electron e2e: `identity:legacy-key-opens` fails on this host (observed 2026-12-15, roadmap 10.4; investigated in 10.5)

- **Symptom:** `electron-client/e2e/run-e2e-test.js` ends with
  `E2E: 111 passed / 114 total, 1 failed, 2 skipped`; the one failure is
  `identity:legacy-key-opens — expected legacy key, got null`. The other
  identity checks (including `identity:legacy-record-kept`) pass.
- **On clean main:** yes. Reproduced on a fresh worktree based on
  `github/main` (`4376e25`, PR #21 merge) with no identity-code changes,
  under `xvfb-run -a`. It is not a roadmap 10.x regression.
- **Root cause (standalone, no repo code):** on this host, a value encrypted
  with the synchronous `safeStorage.encryptString` can be decrypted with
  synchronous `decryptString` but `decryptStringAsync` rejects the same
  ciphertext with `Error while decrypting the ciphertext provided to
  safeStorage.decryptStringAsync`.

Investigation findings (roadmap 10.5, item 3; no code changed):

- **Write/read today:** `storeUnlockKey` in
  `electron-client/identity-unlock-keys.js` writes with
  `safeStorage.encryptStringAsync`; `getUnlockKey` in the same module reads
  with `safeStorage.decryptStringAsync` only (and re-encrypts async when
  Chromium reports `shouldReEncrypt`). `electron-client/main.js` wires them
  as the `identity:store-unlock-key` / `identity:get-unlock-key` IPC
  handlers; the renderer side is `attemptAutoUnlock` /
  `storeIdentityUnlockKey` in `public/js/core/auth.js`.
- **Legacy production path:** yes. Before the Phase-2 hardening, `main.js`
  used the sync `encryptString`/`decryptString` pair (visible at PR #2's
  parent). The async switch landed in the squashed PR #2 commit `794f10c`
  (2026-12-07), which introduced `identity-unlock-keys.js`. Any record
  written by a pre-Phase-2 build and still on disk is therefore read through
  `decryptStringAsync` today. `electron-client/e2e/seed-legacy-key.js`
  deliberately writes a sync record to simulate exactly that.
- **User impact:** `getUnlockKey` catches the decrypt failure, logs it and
  returns `null`; `attemptAutoUnlock` then returns `false` and the user
  logs in with their password as normal. The stored record and the local
  identity are untouched, and the next successful login overwrites the
  record via `encryptStringAsync` — so the failure is self-healing with no
  data loss. The unlock key is depended on only by remember-me
  auto-unlock (`restoreIdentityWithUnlockKey`); password login does not use
  it.
- **Would a sync fallback be safe?** A `decryptString` attempt after
  `decryptStringAsync` fails would only ever run on records that survived
  both v10 gates in `getUnlockKey`/`storeUnlockKey`
  (`hasUnprotectedStorage()` in `electron-client/main.js` and
  `pruneUnprotectedRecords`/`hasV10Prefix` in
  `electron-client/security-policy.js`): on Linux an unprotected-backend
  record returns `null` before any decrypt, and v10-prefixed records are
  pruned first, so the fallback cannot resurrect unprotected records.
  **Recommendation (10.5): do not add it now.** The affected population is
  only pre-Phase-2 records on hosts whose backend rejects sync ciphertext
  via the async API (host-specific; the e2e async store/get round-trip
  passes here), the failure already self-heals via one password login, and
  the sync API is deprecated in current Electron. Revisit only if field
  reports appear; if implemented, treat a fallback success like
  `shouldReEncrypt` and immediately re-encrypt async.

## Pinning live suite: inherited `APPIMAGE` env breaks the relaunch (observed 2026-12-15, roadmap 10.4; fixed in 10.5)

- **Symptom:** `npm run test:e2e:pinning` dies in the first bundled scenario
  with `connect attempt did not finish (no app window, no error state)`.
- **Cause:** this desktop session exports
  `APPIMAGE=/home/arman/Applications/Claude.AppImage` (the GUI itself is an
  AppImage). The roadmap 10.3 relaunch passed
  `execPath: process.env.APPIMAGE` unconditionally, so an unpackaged dev
  run relaunched the wrong binary.
- **Fixed in roadmap 10.5:** `relaunchOptions`/`plainRelaunchOptions` in
  `electron-client/main.js` set `execPath` from `$APPIMAGE` only when
  `app.isPackaged` is true. Packaged AppImage behaviour is unchanged, no
  `env -u APPIMAGE` workaround is needed any more, and a real packaged
  AppImage relaunch remains a manual maintainer check (see
  `docs/TLS_PINNING_DESIGN.md`, "Manual verification").

## Chromium 587018903: cached service-worker shell scripts abort as `net::ERR_ABORTED` (observed 2026-12-30, roadmap 14.5; workaround in place)

- **Symptom:** `tests/dm-unencrypted-browser.test.mjs` intermittently fails to
  boot after a page reload: the reload never reaches `#unlock-password` or
  `.nav-link[data-view="messages"]`, and the diagnostics added in PR #68 show
  precached shell module requests failing with `net::ERR_ABORTED` even though
  the server served `/` and the service-worker fetch events completed. In
  roadmaps 14.1/14.2 this presented as a reload timing flake.
- **Cause:** upstream Chromium bug **587018903**. For a service-worker response
  delivered as a stream (the normal `cache.match()` `Response`), Chromium's
  `ServiceWorkerSubresourceLoader` can see body completion before the cached
  metadata/side-data read has finished; a major GC on the service-worker thread
  can then collect `FetchLoaderClient` and abort the stream. Upstream fix:
  commit `bba627ef8072e7a1ab29a448e147c8f38df4e650` ("[ServiceWorker] Reset
  StreamWaiter before waiting on cached metadata", Chromium review
  https://chromium-review.googlesource.com/c/chromium/src/+/8910645). The pinned
  test browser, `@sparticuz/chromium` 158.0.1 (`HeadlessChrome/158.0.8127.0`),
  predates the fix.
- **Affected path:** `public/sw.js` `fromShell()` returned a cache-hit
  `Response` directly, so precached shell responses used that streaming path.
  The observed failures are `/js/...` module scripts during app start/reload.
- **Workaround (roadmap 14.5):** `fromShell()` now buffers a cache hit with
  `await cached.arrayBuffer()` and returns a new `Response` with the cached
  `status`, `statusText` and all `headers` (including CSP and `Content-Type`).
  Cache misses still call `fetch(request)`; query-string and non-shell routes
  are unchanged. `tests/sw-buffered-shell.test.mjs` pins this contract:
  `SW-B1: cached shell navigation and shell-file responses keep body bytes,
  status and headers` and `SW-B2: buffered shell responses preserve non-UTF-8
  body bytes` fail against the old direct `return cached` path, while
  `SW-B3: cache misses, query-string URLs and non-shell URLs keep their
  existing behaviour` checks the untouched fallback paths.
- **Evidence:** deterministic forced service-worker GC reproduction on the same
  machine: 3/3 runs failed on the unbuffered code, each with aborted cached
  shell requests (`net::ERR_ABORTED`, 6, 18 and 19 modules in the three runs);
  3/3 runs with the workaround passed all 14 `dm-unencrypted-browser` tests
  (42 reloads per run, 126 reloads and 19,996 GC operations in total, zero
  aborted requests). Commands, timings and logs are recorded in
  `docs/TEST_BASELINE_2026-12.md`. The test Chromium was not changed.
- **When to remove:** remove the buffering and this entry once the pinned test
  browser and the minimum supported Electron/Chrome Chromium builds include the
  upstream fix (`bba627ef8072`). Verify by re-running the forced-GC
  reproduction against unbuffered `fromShell()` (it must stop failing), then
  `tests/dm-unencrypted-browser.test.mjs` and
  `tests/sw-buffered-shell.test.mjs`; update or remove `SW-B1`/`SW-B2`, which
  deliberately assert the buffered copy. Do not remove it based only on
  flake-free CI runs: the natural failure is low-frequency, and the forced-GC
  reproduction is the acceptance check.
