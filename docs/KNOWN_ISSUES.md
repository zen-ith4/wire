# Known issues

## Electron e2e: `identity:legacy-key-opens` fails on this host (observed 2026-12-15, roadmap 10.4)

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
  safeStorage.decryptStringAsync`. The legacy-key path seeds a
  sync-encrypted record and reads it back through the async API, so the
  read returns nothing here.
- **Scope:** host/Electron safeStorage backend behaviour on this machine.
  No identity code was changed in roadmap 10.4; treat the check as
  environment-blocked until the sync→async decrypt mismatch is understood
  (candidate directions, not done here: seed/read through matching APIs, or
  report/decide at startup if async decryption of sync ciphertext fails).

## Pinning live suite: inherited `APPIMAGE` env breaks the relaunch (observed 2026-12-15, roadmap 10.4)

- **Symptom:** `npm run test:e2e:pinning` dies in the first bundled scenario
  with `connect attempt did not finish (no app window, no error state)`.
- **Cause:** this desktop session exports
  `APPIMAGE=/home/arman/Applications/Claude.AppImage` (the GUI itself is an
  AppImage). The roadmap 10.3 relaunch passes `execPath: process.env.APPIMAGE`,
  so the relaunched process is Claude, not Wire, and the suite times out.
  Running with the variable removed (`env -u APPIMAGE xvfb-run -a npm run
  test:e2e:pinning`) passes 94/94. Anyone running the suite from inside
  another AppImage's environment hits the same trap; it is an environment
  artifact, not a pinning failure (10.4 does not change relaunch code).
