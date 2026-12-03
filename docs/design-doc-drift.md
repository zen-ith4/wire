# Design-doc drift table

Drift between `docs/ELECTRON_BUNDLED_CLIENT_DESIGN.md` and the current tree
(`merge-prep/full`, 2026-12-03). The line-number and duplicate-table fixes are
captured in `/tmp/design-doc-proposed.patch` (verified with `git apply --check`).

| # | Doc location | Stale claim | Current reality (code) | Proposed fix |
|---|--------------|-------------|------------------------|--------------|
| 1 | §2 table, "Page origin" | `main.js:464` `loadURL`, `main.js:459` `loadFile` | `loadURL` at `main.js:519`, `loadFile` at `main.js:514` | patch: 464→519, 459→514 |
| 2 | §2 table, "Session partition" | `BrowserWindow` without `partition` (`main.js:369-382`) | `createMainWindow` at `main.js:388-416`; `partition` set at `main.js:402-406` in bundled mode | patch: 369-382→388-416 |
| 3 | §2 table, "Permission handler" | default session only (`main.js:801-830`) | per-session handlers at `main.js:957-1016` (server-loaded) + `server-session.js:59,65` (bundled) | patch: 801-830→957-1016 |
| 4 | §2 table, "Navigation / external links" | `openExternalSafely` at `main.js:173` | `main.js:193` | patch: 173→193 |
| 5 | §2 table, "Update flow" | `/api/version` at `main.js:250-`, emit at `main.js:477` | `checkServerVersion` at `main.js:270`, emit at `main.js:532` | patch: 250→270, 477→532 |
| 6 | §2 table, "HTTPS enforcement (main)" | `normalizeServerAddress` at `main.js:164` | `main.js:184` | patch: 164→184 |
| 7 | §2 duplicate table (lines 71-80) | an older draft table with `main.js:380/314-321/201-263/382-397/141` | duplicate of the table above, with older line numbers | patch: delete the duplicate block |
| 8 | §2 statuses | "Not bundled" / "Not implemented" for protocol, CSP, partition, permissions | bundled mode is implemented (`--wire-bundled-client`, `server-session.js`, per-partition CSP/permissions) | (not in patch) §2 describes the pre-bundling baseline; current state is in §4-§10 |
| 9 | §10.5 Socket.IO CORS | `origin: process.env.CLIENT_URL || false` | `origin: allowedSocketOrigins(process.env.CLIENT_URL)` (`config/socket.js:46`) | fixed in the stage-2 commit (not in this patch) |

Notes:
- Items 1-7 are the mechanical, reviewable fixes in the proposed patch.
- Items 8-9 are documented here; item 9 was already corrected in the stage-2
  commit, and item 8 is a "describes the baseline" note rather than a code fix.