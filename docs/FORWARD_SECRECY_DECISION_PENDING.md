# Forward secrecy decision: pending

The decision is pending; see roadmap file 08.

The decision document is `docs/FORWARD_SECRECY_AND_SECRET_KEY_DECISION.md`
(status: PROPOSED — owner decision pending).

The draft RFC is at `git show docs-archive-2026-12:docs/archive/PHASE3_RFC.md`.

## 2026-12-12

Scope decision: forward secrecy applies only to the bundled Electron client. The web client is out of scope because the server supplies its code. Server/client separation is planned after the roadmap, not before. Order: 09, 07, 11/12 aligned with v3, then FS.

## 2026-12-14

Roadmap 10.2 shipped SPKI certificate pinning for the bundled Electron client only; the default (server-loaded) client still relies on normal CA validation and ignores pins. The forward-secrecy scope is unchanged: bundled client only.

## 2026-12-16

The decision document exists at `docs/FORWARD_SECRECY_AND_SECRET_KEY_DECISION.md`, status PROPOSED — owner decision pending (no code, wire, crypto, schema or test change). It compares the Secret Key (A), forward secrecy via a rotating signed prekey (B), both (C) and neither (D), recommends A now with B as "not now", and lists the owner questions with defaults.

The 2026-12-12 scope note (bundled client only; web out of scope because the server supplies its code; order 09, 07, 11/12 aligned with v3, then FS) and the 2026-12-14 note (10.2 SPKI pinning for the bundled client only; default server-loaded client uses normal CA validation; FS scope unchanged) are unchanged.
