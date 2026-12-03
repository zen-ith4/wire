# Stage 4 — `server:forget`, partition clearing, and recovery (read-only)

Scope: read-only analysis of the current `merge-prep/full` tree. No production
code is changed here. Line numbers are current as of 2026-12-03.

## Q3 — Restart discoverability

`server:forget` (`electron-client/main.js:877-881`) calls `clearConfig()`
(`main.js:114-116`), which removes only `server-config.json`. On the next
launch `loadConfig()` (`main.js:95-103`) returns `{ serverUrl: null }`, so
`startBundledMode()` (`main.js:605-621`) shows the connect screen with
`errorMessage: 'missing or invalid server endpoint'`. The server is therefore
discoverable after a forget + restart (the user is back at the connect screen,
not stuck on a dead server page).

## Q4 — UI / IPC paths

- UI: `renderer/connect.html:48` has a **Forget saved server** button
  (`#forget-btn`), shown only when a server is saved (`connect.js:58-62`); the
  click handler calls `window.wireClient.forgetServer()` (`connect.js:90-93`).
- Preload: `forgetServer()` → `ipcRenderer.invoke('server:forget')`
  (`preload.js:28`); `getSavedServer()` → `server:get-saved` (`preload.js:27`);
  `connect(address)` → `server:connect` (`preload.js:29`).
- Main: `server:get-saved` (`main.js:869-873`), `server:forget`
  (`main.js:877-881`), `server:connect` (`main.js:885-902`, normalizes then
  `saveConfig`). There is **no** IPC path that clears partitions or the unlock
  store today.

## Q5 — Sensitivity of what is left behind

Per-server partition (`persist:wire-server:<hash>`) holds:
- `token::<serverOrigin>` — the session JWT (bearer credential) in localStorage
  (`public/js/core/auth.js:60`).
- IndexedDB — E2EE identity keys (private key wrapped with the password-derived
  key), DM sender keys, peer pins, verified marks.
- `identity-unlock-keys.json` (userData, not the partition) — the remember-me
  AES unlock key, encrypted with Electron `safeStorage`
  (`main.js:674-688`).

## Q6 — Electron clear APIs available (not currently used)

`session.fromPartition(partition)` exposes `clearStorageData()`, `clearCache()`,
`clearData()`, and `clearStorageData({ storages: [...] })`. None are called
anywhere in `electron-client/` today (grep: no `clearStorageData`/`clearCache`).
So the APIs to implement a real wipe exist but are unused.

## Q7 — Disk growth

Every distinct server ever connected gets its own persistent partition on disk.
`forget` removes only `server-config.json`, so the partition data (localStorage,
IndexedDB, cache) stays on disk indefinitely. Re-typing the address reuses the
same partition (SHA-256 of the origin), so data is not duplicated, but
forgotten servers' partitions accumulate → unbounded disk growth over time.

## Q8 — Stale token after forget

The session token is a stateless JWT (`utils/jwt.js`): the server validates the
signature/expiry and `token_version` only. `forget` and connecting to B do not
bump `token_version`, so A's token stays valid server-side until it expires
(24h) or a password change bumps `token_version`. After retyping A, the old
token in A's partition is still accepted.

## "A is recoverable after B by retyping A's address" — exactly what happens

1. **Old token still valid?** Yes. The JWT is unchanged in A's partition and is
   not revoked by forget or by using B (no `token_version` bump). Until it
   expires or the password changes, it authenticates.
2. **Does IndexedDB open with its data?** Yes. Retyping A's address derives the
   same partition name, so the same IndexedDB opens with the identity keys, DM
   keys, peer pins and verified marks intact (proven by session F
   `partitionF:A-token-still-there`, `A-marker-still-there`,
   `A-indexedDB-still-there`).
3. **Anything usable without the user's password?** Yes, the session token: it
   is a bearer credential and grants API access (chat, DMs, settings) with no
   password. The E2EE private key is wrapped with the password, so plaintext
   E2EE needs the password — **unless** remember-me wrote an unlock key to
   `identity-unlock-keys.json`, in which case E2EE can be unlocked without the
   password too.

## Three designs + recommendation

**Design 1 — Forget = full wipe.** `server:forget` clears the partition
(`clearStorageData`) and deletes the `identity-unlock-keys.json` record in
addition to the config. Pro: complete, immediate removal. Con: destructive and
irreversible — one click loses A's data and identity; bad UX for a "forget"
label.

**Design 2 — Config-only forget + a separate explicit "Delete server data".**
Keep `forget` as config-only (current behaviour, recoverable by retyping); add a
distinct **Delete server data** action that clears the partition and unlock
record. Pro: forget stays non-destructive; the wipe is deliberate and labelled.
Con: two actions; the user must choose the right one.

**Design 3 — Config-only forget + lazy/scheduled cleanup.** `forget` removes the
config; partitions are reclaimed later (on quit, or LRU when the partition count
exceeds a cap). Pro: bounded disk with no extra button. Con: surprising delayed
data loss; more moving parts.

**Recommendation: Design 2.** It preserves the "recoverable by retyping" property
(which is a feature, not a bug) while giving users a deliberate, clearly-labelled
way to actually erase a server's data — closing the Q7 disk-growth gap without
making the common "forget" action destructive. It is also the smallest change to
the current code (add one IPC handler + one button that call `clearStorageData`
and prune the unlock record).