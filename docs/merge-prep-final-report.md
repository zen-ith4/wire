# Merge-Prep — Final Report (Stages 1–4 + Gate)

Date: 2026-12-03 · Branch: `merge-prep/full` · Push: none · Merge into main: none
New commits added on top of `merge-prep/full` (one per item, owner will squash):

| Item | Commit |
|------|--------|
| 1 (Stage 1 gaps) | `bd9373e` |
| 2 (Stage 2 gaps) | `7b85ef4` |
| 3 (Stage 3 gaps) | `9677014` |
| 4 (Stage 4 gaps) | `3b6fdbb` |
| 5 (sweep errors) | evidence only — no code change |
| 6 (bucket e) | evidence only — no code change |
| 7 (this report) | `docs/merge-prep-final-report.md` |

Baseline head = `b44544b` (phase4d). Stage branches unchanged: `full/stage-b`=`64adeed`, `full/stage-a`=`79963b0`, `full/stage-c`=`caa7221`. No history rewritten, no stage branch moved.

Environment note: this shell exports `ELECTRON_FORCE_IS_PACKAGED=true` / `ELECTRON_IS_DEV=0`, which forces `app.isPackaged=true` and makes the app reject the E2E's http-loopback servers. The tip harness now clears these (`electronEnv`); the baseline/stage harnesses do not, so for the per-commit comparison they were unset on the command line.

## Stage 1 (B) — D3 per-server partitions

| Item | Status | Commit / raw evidence |
|------|--------|-----------------------|
| 1.0 inventory table | DONE | `session.defaultSession` `main.js:956` (server-loaded, intentional); `protocol.handle` `server-session.js:56`; `setPermissionRequestHandler/CheckHandler` `server-session.js:59,65` + `main.js:957,972`; `new BrowserWindow` `main.js:406` with `webPreferences.partition` `main.js:403`; `currentCsp` removed (per-request CSP via `cspFn`, `server-session.js:51-56`). |
| 1.1 partition name + pinned vectors | DONE | `partitionNameForServer` SHA-256 `persist:wire-server:<16hex>`; 5 pinned vectors + 2 fake-session tests. |
| 1.2 configureServerSession idempotent | DONE | both sessions register exactly once; A CSP≠B; second call adds nothing. |
| 1.3 window per server + dist:dir/asar | DONE | `webPreferences.partition` from `partitionNameForServer`; `server-session.js` in `build.files`. |
| 1.4 session F (7 checks) | DONE | 7/7 (register-on-A, A-token, A-indexedDB, switch-to-B, B-no-A-token, B-no-A-indexedDB, B-csp-is-B). |
| 1.4 positive control (return to A) | DONE | `partitionF:return-to-A`, `A-token-still-there`, `A-marker-still-there`, `A-indexedDB-still-there` PASS. |
| 1.4 both directions | DONE | `B-register-on-B`, `B-own-token-present`, `B-own-marker-present` (B's data on B) + `A-no-B-token`, `A-no-B-marker` (nothing from B on A) PASS. |
| 1.4 per-partition CSP (fetch) | DONE | `A-csp-own-origin-loads` (ok:200), `A-csp-fetch-B-blocked` (err:TypeError + securitypolicyviolation blockedURI=B), `B-csp-own-origin-loads`, `B-csp-fetch-A-blocked` PASS. `partitionF:B-csp-is-B` only compares headers; the observed-fetch assertions are `partitionF:*-csp-fetch-*-blocked`. |
| 1.4 mic allowed / camera denied per partition | DONE | `A-mic-allowed` (ok), `A-camera-denied` (NotAllowedError), `B-mic-allowed` (ok), `B-camera-denied` (NotAllowedError) PASS. |
| Session F total | DONE | **25/25 pass, 0 fail, 0 skip**. |
| mutation a (constant name) | DONE | 3 fail (B-no-A-token, B-no-A-indexedDB, B-csp-is-B). |
| mutation a2 (constant name + collision guard bypassed) | DONE | Literal bypass throws `Failed to register protocol: wire-bundled` (B never loads). Refined a2 (guard bypassed + tolerate re-registration) → **10 leakage failures**, incl. tests 1/2/3 = `B-no-A-token`, `B-no-A-indexedDB`, `B-csp-is-B`. |
| mutation b (skip 2nd configure) | DONE | B-no-A-token / B-no-A-indexedDB fail. |
| mutation c (global CSP) | DONE | B-csp-is-B fails (global.example.com). |
| Unit coverage (112→119) | DONE | 7 new tests: `partitionName: pinned literal vectors`; `partitionName: different spellings of one server give the same name` (strengthened to run the real `validateServerEndpoint`→partition pipeline); `partitionName: different host, port or scheme give different names`; `partitionName: invalid or disallowed addresses are rejected as the normalizer rejects them`; `configureSession: each of two sessions gets every registration exactly once`; `configureSession: A CSP has A origin and not B, and vice versa`; `configureSession: a second call for the same partition adds nothing`. All 5 required coverage items present. |

## Stage 2 (A) — Socket.IO CORS

| Item | Status | Commit / raw evidence |
|------|--------|-----------------------|
| 2.1 allowedSocketOrigins | DONE | `config/socket.js:32-46`; always includes bundled origin, adds CLIENT_URL only if non-empty and not bundled. |
| T1 unset | DONE | bundled origin gets ACAO. |
| T2 both | DONE | CLIENT_URL + bundled both allowed. |
| T3 hostile | DONE | no ACAO for hostile origins. |
| T4 authenticated polling-only | DONE | valid session token connects over `polling` (transport=polling); bad token refused. |
| T5 .env trap | DONE | temp cwd `.env` CLIENT_URL does not leak through `CLIENT_URL=''` (same `buildServerEnv` as harness). |
| T6 explicit wins over .env | DONE | explicit CLIENT_URL allowed, .env value ignored. |
| socket-cors-bundled total | DONE | **10/10 pass**. |
| mutation array→true | DONE | T3 fails. |
| mutation bundled removed | DONE | T1 fails. |
| mutation helper deletes CLIENT_URL | DONE | T5 fails. |
| E2E unset CLIENT_URL → transport websocket | DONE | `bundled-unset:transport-websocket` = websocket PASS. |
| E2E polling-only observed Origin + ACAO | DONE | `bundled-unset:polling-origin-observed` = wire-bundled://app, `polling-acao-observed` = wire-bundled://app PASS (missing observation is FAIL, never SKIP). |
| mutation reverting config/socket.js | DONE | bundled-unset polling checks fail (3), websocket still connects. |
| stale comment 2.6 (§10.5) + proof | DONE | §10.5 rewritten to `allowedSocketOrigins`; proof = T1–T6 + `bundled-unset:*`. |
| dm-v2-vanishing-row 10+10 | DONE | 10/10 pass on baseline `b44544b`, 10/10 on tip; 4/4 tests each; **0 failing tests**. |
| cors-config.test.mjs unchanged | DONE | 5/5 green. |

## Stage 3 (C) — False claims

| Item | Status | Commit / raw evidence |
|------|--------|-----------------------|
| SECURITY_CLAIMS citations re-verified | DONE | `sed` re-checked; corrected `constants.js:277-282`, `authenticate.js:36/62`, `user.service.js:723/654`. |
| "session tokens" | DONE | wording updated. |
| updatePassword dead-code + alias | DONE | `updatePassword` (`user.service.js:645`, bump `:654`) is unreachable: only consumer is alias `updatePassword: updateUserPassword` (`me.controller.js:18`), never exported/routed. |
| claims A and B with limits | DONE | A (isolation, localStorage+IndexedDB only; cookies not investigated); B (forget is config-only, does not clear partitions). |
| GUIDE private-CA claim | DONE | shrunk to a code-inspection claim (no `certificate-error`/`setCertificateVerifyProc`); live experiment **not isolated** (stated). |
| design-doc drift table + patch | DONE | `docs/design-doc-drift.md`; `/tmp/design-doc-proposed.patch` → `git apply --check` **OK**. |
| Q1–Q4 | DONE | Q1 GUIDE claim = code-inspection, experiment not isolated; Q2 no false pinning claims remain (grep); Q3 citations re-verified; Q4 updatePassword dead code. |
| tlsSetup.js comments-only | DONE | stage-c diff touches only `*` comment lines. |
| setupWizard.js strings-only | DONE | stage-c diff touches only `console.log('…')` string literals. |

## Stage 4 (D) — Read-only

| Item | Status | Commit / raw evidence |
|------|--------|-----------------------|
| Q1–Q2 (saved config, switch) | DONE | `server-config.json` one address; `server:forget`→`clearConfig()`. |
| Q3 restart discoverability | DONE | config gone → connect screen with "missing or invalid server endpoint". |
| Q4 UI/IPC paths | DONE | `#forget-btn`→`server:forget`; `server:connect/get-saved/show-connect-screen`. |
| Q5 sensitivity | DONE | token:: JWT, IndexedDB (identity/DM keys, pins), identity-unlock-keys.json. |
| Q6 Electron clear APIs | DONE | `clearStorageData`/`clearCache`/`clearData` available, currently unused. |
| Q7 disk growth | DONE | partitions persist; forget leaves them → unbounded growth. |
| Q8 stale token | DONE | stateless JWT, no token_version bump on forget/B → old token valid until exp/password change. |
| three designs + recommendation | DONE | Design 1 full wipe / Design 2 config-only + explicit Delete-data (recommended) / Design 3 lazy cleanup. |
| A recoverable after B | DONE | old JWT still valid; IndexedDB reopens with data; session token usable without password (E2EE needs password unless remember-me unlock key present). |

## Gate — buckets (a)–(g)

| Bucket | Status | Result |
|--------|--------|--------|
| (a) electron-client unit | DONE | 119/119 pass. |
| (b) mutations | DONE | Stage 1 a/a2/b/c + Stage 2 array→true / bundled-removed / helper-delete / revert-socket.js — all caught by a named test. |
| (c) E2E server-loaded A–D (no keyring / basic) | DONE | 56/56 pass (session D = 7/7). |
| (d) E2E bundled E + F | DONE | E 32/33 (1 honest skip: websocket handshake Origin not surfaced), F 25/25. |
| (e) E2E A–D **with keyring** on 4 commits | DONE | baseline `b44544b`, `full/stage-b`, `full/stage-a`, `full/stage-c` each **56/56**, per-check **identical** (diff empty). Bucket (e) matched the baseline on all four commits. |
| (f) packaged launch | PARTIAL | `dist:dir` + `asar list` confirmed `server-session.js` in `app.asar` (prior run); real packaged launch not re-run this session. |
| (g) root sweep | PARTIAL | prior sweep 206 files / 203 PASS / 3 ERROR; this session the two named error files were run 5×baseline + 5×tip (see below). |

### "E2E without keyring: 7/7" — what ran
Session **D** only (`--password-store=basic`, hardcoded in `sessionD`): the 7 checks
`nokeyring:auto-connect`, `nokeyring:backend` (basic_text), `nokeyring:store-refused`,
`nokeyring:get-null`, `nokeyring:v10-not-returned`, `nokeyring:nothing-written`,
`nokeyring:v10-record-deleted`. All 7 pass.

### Sweep-error investigation (item 5)
| File | Baseline status (Step 0 / this run) | 5× baseline | 5× tip | Failing test(s) | Verdict |
|------|-------------------------------------|-------------|--------|-----------------|---------|
| `dm-key-trust-account-switch-browser` | FAIL (did **not** pass at baseline) | 5/5 FAIL | 5/5 FAIL | `K4(ii): a revoked-token 401 logs out without a reload and clears alice's held state` — `429 Too many registration attempts` | deterministic registration rate-limit (5 / 15 min per IP, `middleware/rateLimiter.js`); pre-existing; **not flaky, not a regression**. |
| `groups/group-e2e-browser` | FAIL (did **not** pass at baseline) | 5/5 FAIL | 5/5 FAIL | `group lifecycle in real Chromium: create, send, receive, reply, delete, add/remove member, rotation, two tabs` — `Runtime.callFunctionOn timed out` (protocolTimeout 90 s) | deterministic in these 10 runs (not flaky here); pre-existing; **not a regression**. |

## Merge-readiness
Stage 1 and Stage 2 have **no NOT-DONE items**, and bucket (e) matched the baseline on all four commits, so the "NOT merge-ready" label is **not** kept for Stage 1/Stage 2. Remaining non-blocking gaps: bucket (f) real packaged launch not re-run; bucket (g) full sweep not re-run (only the two named files, 5+5 each).