# Forward secrecy decision: decided 2026-12-16

The decision was made on 2026-12-16; see roadmap file 08 and the decision record
below.

The decision document is `docs/FORWARD_SECRECY_AND_SECRET_KEY_DECISION.md`
(status: DECIDED 2026-12-16 — stage 13 = Secret Key (A); forward secrecy (B) =
"not now", not "no"). The implementation-ready design is
`docs/SECRET_KEY_DESIGN.md` (status: 13.1/13.2a/13.2b/13.2c implemented;
13.2b/13.2c are dark behind `SECRET_KEY_UPGRADE_ENABLED`, which now gates
only new enable/rotate, no UI; the 13.3 product surface
remains; see the updates below and the document's top status).

The draft RFC is at `git show docs-archive-2026-12:docs/archive/PHASE3_RFC.md`.

## 2026-12-12

Scope decision: forward secrecy applies only to the bundled Electron client. The web client is out of scope because the server supplies its code. Server/client separation is planned after the roadmap, not before. Order: 09, 07, 11/12 aligned with v3, then FS.

## 2026-12-14

Roadmap 10.2 shipped SPKI certificate pinning for the bundled Electron client only; the default (server-loaded) client still relies on normal CA validation and ignores pins. The forward-secrecy scope is unchanged: bundled client only.

## 2026-12-16 (before the decision)

The decision document exists at `docs/FORWARD_SECRECY_AND_SECRET_KEY_DECISION.md`, status PROPOSED — owner decision pending (no code, wire, crypto, schema or test change). It compares the Secret Key (A), forward secrecy via a rotating signed prekey (B), both (C) and neither (D), recommends A now with B as "not now", and lists the owner questions with defaults.

The 2026-12-12 scope note (bundled client only; web out of scope because the server supplies its code; order 09, 07, 11/12 aligned with v3, then FS) and the 2026-12-14 note (10.2 SPKI pinning for the bundled client only; default server-loaded client uses normal CA validation; FS scope unchanged) are unchanged.

## 2026-12-16 decision

The owner decided: stage 13 = Secret Key (option A); forward secrecy (B) = "not now" with the return conditions in §4 of the decision document, not "no". The ten owner decisions, recorded verbatim, are in `docs/FORWARD_SECRECY_AND_SECRET_KEY_DECISION.md`, now status DECIDED 2026-12-16; the implementation-ready design is `docs/SECRET_KEY_DESIGN.md`, status DESIGN ONLY, NOT BUILT at that stage (13.1/13.2a/13.2b implemented later; see updates below). The earlier `## 2026-12-16 (before the decision)` note above records the state before the decision and is unchanged. The 2026-12-12/2026-12-14 scope notes stand for forward secrecy, with one narrow change for the Secret Key (decision 5): an account that already has a Secret Key may type it on the web to log in, with the honest database-dump-only label; the web client never stores it. Nothing was implemented by this decision: code, wire format, crypto, schema and tests are unchanged.

## 2026-12-17 (follow-up decisions)

The owner recorded five follow-up decisions on the Secret Key design on 2026-12-17 — email-2FA baseline accepted for enable/rotate (TOTP only; password + session otherwise); Recovery Key prerequisite applies to enable and rotate, not disable; bundled storage automatic only on a protected safeStorage backend, nothing stored on Linux without a keyring, no weak fallback; no window without a recovery path (atomic new Recovery Key record in recovery `/complete` for all accounts — proposed, recommended one path — and in identity rotation while a Secret Key is on; the new Secret Key is shown and re-type-confirmed before the server commit in enable, rotate and recovery-with-SK); and web login only by typing the Secret Key at every login with a visible warning that the server can see it, enable/rotate bundled-only. They are recorded verbatim in `docs/FORWARD_SECRECY_AND_SECRET_KEY_DECISION.md` ("Follow-up decisions (2026-12-17)") and applied to `docs/SECRET_KEY_DESIGN.md`; the recovery `/complete` proposal is marked as a proposed change in `docs/RECOVERY_KEY_DESIGN.md`. At that stage everything remained DESIGN ONLY, NOT BUILT — no code, wire format, crypto, schema or test change.

**Update (ROADMAP 11.4, shipped):** the Recovery Key half of "no window without a recovery path" is now implemented for ALL accounts: recovery `/complete` and identity rotation atomically replace the record (`new_recovery_key:{recovery_auth_key, record, identity_public_key}`), the new key is shown and re-type-confirmed before `/complete`, and the forced post-recovery step is gone (`docs/RECOVERY_KEY_DESIGN.md`, `docs/SECURITY_CLAIMS.md` "Recovery Key login (11.3/11.4)"). At that point the Secret Key parts (forced new Secret Key, Secret-Key-gated rotation, Secret Key storage/entry) were still DESIGN ONLY, NOT BUILT; 13.2b below shipped the server/service half.

**Update (ROADMAP 13.2b, shipped dark):** the Secret Key server enforcement and client service layer are built behind `SECRET_KEY_UPGRADE_ENABLED` (default `false`, no UI): enable/rotate/disable routes and atomic state machine, schema triggers, Recovery Key prerequisite and DELETE guard, recovery `/complete` `new_secret_key` enforcement (409 `secret_key_required`, flag-0 property present 400 `secret_key_not_enabled`, ticket untouched on refusal), four lifecycle events, and the client service layer (local self-check, re-type confirmation callback, forced recovery retry); pinned by `tests/secret-key-server.test.mjs`, `tests/secret-key-service.test.mjs`, `tests/secret-key-client.test.mjs`, `tests/secret-key-e2e.test.mjs`, `tests/secret-key-absence.test.mjs` and `tests/secret-key-unused-guard.test.mjs`. **Update (ROADMAP 13.2c):** the flag is now a kill switch for new exposure only: while false `POST` (enable) and `PUT` (rotate) are 404, while `DELETE` (disable), Secret Key login, recovery `/start`+`/complete`, identity rotation and sessions keep working so existing Secret Key accounts are never locked out; parsing is strict (`true`/`false` exact after trim, other values and near-miss variable names FATAL); added the ordering state-machine test and writer-inventory guard (`tests/secret-key-server.test.mjs`, `tests/secret-key-flag-parsing.test.mjs`, `tests/secret-key-writer-guard.test.mjs`). The 13.3 product surface remains: login/Settings UI, show/re-type screens, saved-key UI wiring, web typed entry, `/api/me/reauth`, the status endpoint and the flag flip; **Update (ROADMAP 13.3a):** the bundled-client Secret Key storage + IPC layer is built dark (no UI caller, no `public/` change), pinned by `electron-client/tests/secret-keys.test.mjs`, `electron-client/tests/secret-keys-wiring.test.mjs` and `tests/secret-key-storage-guard.test.mjs`; see `docs/SECURITY_CLAIMS.md` ("Secret Key bundled storage and IPC (13.3a, dark)").
