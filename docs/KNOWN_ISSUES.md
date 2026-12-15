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
