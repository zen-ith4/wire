# Forward secrecy decision: pending

The decision is pending; see roadmap file 08.

The draft RFC is at `git show docs-archive-2026-12:docs/archive/PHASE3_RFC.md`.

## 2026-12-12

Scope decision: forward secrecy applies only to the bundled Electron client. The web client is out of scope because the server supplies its code. Server/client separation is planned after the roadmap, not before. Order: 09, 07, 11/12 aligned with v3, then FS.

## 2026-12-14

Roadmap 10.2 shipped SPKI certificate pinning for the bundled Electron client only; the default (server-loaded) client still relies on normal CA validation and ignores pins. The forward-secrecy scope is unchanged: bundled client only.
