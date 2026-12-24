# Dependency and license policy

Status: reviewed 2026-12-20 for roadmap 14.2. This is an engineering policy
for this repository, **not legal advice**. When a license or obligation is
unclear, the default is to block the change and ask a maintainer to review it.

## Wire's own license and the compatibility rule

Wire is licensed **AGPL-3.0-only**: `package.json` and
`electron-client/package.json` both declare `"license": "AGPL-3.0-only"`, and
`LICENSE` contains the GNU Affero General Public License version 3 text.

Every dependency, transitive dependency and vendored third-party file must be
compatible with that license and must be on the allow list below. Anything that
is not AGPL-3.0-compatible is **denied**, not reviewed case by case: proprietary
or source-available licenses, non-commercial licenses, `UNLICENSED`, missing or
unknown licenses, and copyleft licenses known to be AGPL-incompatible. A license
that is compatible but absent from the allow list is also denied by default
until it is reviewed and added to the list in a documented pull request. There
are no per-package exceptions.

## Allow list

The list below is exactly the `allow-licenses` value in
`.github/workflows/dependency-review.yml`. Every current SPDX token in both
lockfiles appears here; nothing else does.

```text
allow-licenses: 0BSD, Apache-2.0, BSD-2-Clause, BSD-3-Clause, BlueOak-1.0.0, CC0-1.0, ISC, MIT, MIT-0, MPL-2.0, Python-2.0, Unlicense, WTFPL
```

| SPDX ID | Why it is allowed | Obligations to keep | Root lockfile | Electron lockfile |
|---|---|---|---|---|
| `0BSD` | Permissive, no attribution condition; AGPL-compatible. | None beyond the license text. | 3 (2 runtime, 1 dev) | 1 (dev) |
| `Apache-2.0` | Permissive with an explicit patent grant; compatible with GPLv3/AGPLv3 (FSF license list). | Keep `LICENSE`/`NOTICE`, state modified files. | 65 (49 runtime, 16 dev) | 6 (dev) |
| `BSD-2-Clause` | Permissive; AGPL-compatible. | Keep copyright and license text. | 11 (2 runtime, 9 dev) | 6 (dev) |
| `BSD-3-Clause` | Permissive with no-endorsement clause; AGPL-compatible. | Keep copyright, license text and no-endorsement clause. | 19 (16 runtime, 3 dev) | 9 (dev) |
| `BlueOak-1.0.0` | OSI-approved permissive model license; AGPL-compatible. | Keep copyright and license text. | 13 (1 runtime, 12 dev) | 8 (dev) |
| `CC0-1.0` | Public-domain dedication with a lax fallback license; FSF lists it as GPL-compatible. No patent grant (FSF caveat). | None for the dedication; retain notice if shipped. | 1 (dev) | 0 |
| `ISC` | Permissive; AGPL-compatible. | Keep copyright and permission notice. | 48 (17 runtime, 31 dev) | 36 (dev) |
| `MIT` | Permissive; AGPL-compatible. | Keep copyright and permission notice. | 460 declared (263 runtime, 197 dev) + 4 metadata gaps below | 212 (dev) |
| `MIT-0` | MIT without the attribution requirement; AGPL-compatible. | Keep license text. | 3 (1 runtime, 2 dev) | 0 |
| `MPL-2.0` | Weak, file-level copyleft. Allowed only because the FSF license list treats MPL-2.0 as compatible with GNU AGPLv3 through section 3.3, **unless** the work carries the section 1.5 "Incompatible With Secondary Licenses" notice (Exhibit B). The two packages here (`@jaames/iro@5.5.2`, `@irojs/iro-core@1.2.1`) declare `MPL-2.0`; their source/dist headers say "Licensed under MPL 2.0" and carry no Exhibit B opt-out (the verbatim `LICENSE.txt` includes the standard Exhibit B template, as does Mozilla's published text). | Keep the MPL files' source available and their notices intact; modifications to MPL-covered files must stay under MPL-2.0; never add the Exhibit B opt-out. Recheck this condition on every update. | 2 (runtime) | 0 |
| `Python-2.0` | OSI-approved Python License 2.0 text. The SPDX text and `argparse`'s `LICENSE` are the PSF License Version 2 composite (with historical Python agreements); FSF lists the PSF License for Python 2.0.1+ as GPL-compatible and warns that the separate old Python 1.6b1–2.0/2.1 license is not. Used only by `argparse@2.0.1` in Electron tooling. | Keep the composite `LICENSE`; if legal review concludes the composite is the old Python 2.0 license, replace/remove `argparse` instead of widening this policy. | 0 | 1 (dev) |
| `Unlicense` | Public-domain dedication plus a lax fallback license; FSF lists it as GPL-compatible. | None beyond keeping the notice. | 2 (dev) | 0 |
| `WTFPL` | Lax permissive, GPL-compatible per the FSF list (which does not recommend it). | Keep the license text; do not choose it for new dependencies when a standard permissive license is available. | 0 (present in one root OR expression) | 1 (dev), plus two electron OR expressions |

Counts are lockfile entries, not unique package names; nested `node_modules`
copies count separately. `electron-client/package-lock.json` marks all 283
entries `dev` (Electron build/test tooling), but because the Electron app and
its build output are distributed, the same license compatibility rule applies
to that tree. Root counts are split using each entry's `dev` flag.

### OR expressions

The lockfiles contain five SPDX OR expressions:
`(BSD-2-Clause OR MIT OR Apache-2.0)`, `(MIT OR WTFPL)`, `(MIT OR CC0-1.0)`,
`(WTFPL OR MIT)` and `WTFPL OR ISC`. Every branch of each expression is on the
allow list. A future expression is accepted only if every available branch is
allowed or the chosen branch is recorded and reviewed; a disjunction must not
be used to smuggle an unlisted license.

## Derived inventory (2026-12-20)

Derivation command (Node 22; reads both lockfiles, installed metadata and the
workflow allow list): see the evidence file
`/home/arman/kossher/ci-evidence/license-derivation-2026-12-20.txt`. The SPDX
token union across both lockfiles plus the installed fallback is exactly the 13
IDs in the allow list; there are no missing SPDX tokens and no extra entries.
The only non-SPDX strings are `SEE LICENSE` and four absent `license` fields:

| Package(s) | Version(s) | Where | Raw lockfile value | Installed evidence | Handling |
|---|---|---|---|---|---|
| `busboy`, `limiter`, `streamsearch`, `xmlhttprequest-ssl` | 1.6.0, 1.1.5, 1.1.0, 2.1.2 | Root runtime transitive (through `multer`, `firebase-admin`, `socket.io-client`) | No `license` field | Installed `package.json` uses legacy `licenses: [{type: "MIT"}]`; `LICENSE`/`LICENSE.txt` is MIT text | Known metadata gap, inspected as MIT. Not an allow-list exception and not an SPDX token. Review again on every update; if a new version still lacks metadata, manual license review is required. |
| `@trapezedev/gradle-parse`, `@trapezedev/project` | 7.1.10, 7.1.10 | Root dev only (through `@capacitor/assets@3.0.5`) | `SEE LICENSE` | Installed `LICENSE` begins `MIT License`, Copyright 2015-present Drifty Co. | Known metadata defect, inspected as MIT, dev-only and not shipped. `SEE LICENSE` is not SPDX and cannot be put in `allow-licenses`; if either moves to runtime or a new non-SPDX value appears, block and replace rather than allow-list the raw string. |

`@capacitor/synapse@1.0.4` declares `ISC` in its package metadata while its
shipped `LICENSE.md` is MIT text. Both IDs are allowed; `THIRD_PARTY_NOTICES.md`
already records the discrepancy.

## How Dependency Review enforces this

`.github/workflows/dependency-review.yml` runs on every pull request to `main`
with only `contents: read`. Its inputs are:

- `fail-on-severity: high` — a high or critical vulnerability in a reviewed
  scope fails the check; lower severities are reported but not gated;
- `fail-on-scopes: runtime, development` — both root dependency scopes are
  gated; the action's `unknown` scope is **not** gated (documented limitation:
  read the job summary and Dependabot alerts for it);
- `allow-licenses` — the 13 IDs above;
- `comment-summary-in-pr: never` — results stay in the job summary so the
  workflow does not need `pull-requests: write`.

Behavior of `actions/dependency-review-action@v5.0.1` (verified against its
README and `src/licenses.ts` source):

- A dependency whose license is a recognized SPDX expression fully satisfied by
  the allow list passes. A recognized license outside the list is `forbidden`
  and fails the job.
- `SEE LICENSE`, `UNLICENSED`, and other invalid/unrecognized license strings
  are `unresolved` and fail the job. They cannot be allow-listed: v5.0.1 keeps
  only simple SPDX IDs in `allow-licenses`. A future valid SPDX license absent
  from the list fails as `forbidden`.
- A package with a **missing/null** license is classified `unlicensed`: the
  action logs "We could not detect a license" and **does not fail**. This is
  the reason the four root metadata-gap packages are tracked above and why a
  green Dependency Review result is not proof for a dependency with no license
  metadata. Maintainers must read the job summary and the lockfile; policy
  still treats unknown/missing as denied.
- `OTHER` resolves to `LicenseRef-clearlydefined-OTHER`; it is not in the allow
  list and fails.
- The action reviews dependencies **changed by the pull request**, not the
  whole existing lockfile. The full-tree inventory above is maintained by the
  derivation check; it is not a substitute for review of new dependencies.

Other gates and gaps:

- The `fast` job in `.github/workflows/ci.yml` blocks high/critical findings in
  the **production** tree (`npm audit --omit=dev --audit-level=high`) and prints
  the full audit (including dev findings) in a non-blocking, always-visible
  step. That is vulnerability gating, not license gating.
- `npm audit` does not check licenses, and Dependency Review does not replace
  the full-tree inventory. A new license that is AGPL-incompatible is denied
  even if a vulnerability check is green.
- No `allow-dependencies-licenses`, `allow-ghsas`, `ignore`, exclude-patterns,
  or path filters are configured. Do not add one to make a check pass; fix,
  replace, or block the dependency.

## `overrides.ws` interaction

`package.json` no longer pins `ws`. The temporary `"overrides": {"ws": "8.23.1"}`
was deliberate short-term remediation recorded in
`docs/DEPENDENCY_AUDIT_2026-12.md`; it prevented Dependabot version updates for
`ws` while it was in place. It was removed on 2026-12-24 in a separate cleanup
PR after 2026-12-23, when `8.23.2` passed the 14-day gate, and `npm audit fix`
was re-run (production-scoped; see the audit record). The lockfile still
resolves `ws@8.23.1` within the parents' `^8.23.0` range, so Dependabot is no
longer blocked from moving `ws`.

## Adding or changing a dependency

1. Prefer a package whose license is already on the allow list. Read both the
   package's declared `license` and its actual `LICENSE` file; do not rely on
   the registry summary alone.
2. Check the exact SPDX ID against the [FSF license list](https://www.gnu.org/licenses/license-list.html)
   and, for MPL-2.0, whether the Exhibit B "Incompatible With Secondary
   Licenses" notice is applied. An AGPL-incompatible license is denied; do not
   add it to the allow list or use `allow-dependencies-licenses`.
3. If a compatible license is missing from the allow list, add it to both the
   workflow and the table above with its reason in the same reviewed change,
   and add/update the corresponding `docs/facts.json` entry. Never add a
   per-package exception.
4. A new non-SPDX string, a missing license field, or a `LicenseRef-*`/`OTHER`
   value is denied until reviewed; replace the package or have its metadata
   corrected. Do not add it to `allow-licenses`.
5. Run the Dependency Review check, the derive-license inventory, `npm run
   test:docs`, and the `fast` job. New entries in the allow list must match the
   exact 13-token line checked by `tests/docs-facts.test.mjs`.

## Third-party notices reconciliation

Checked 2026-12-20 against `THIRD_PARTY_NOTICES.md`, `package-lock.json` and
the seven files in `public/js/vendor/`:

- All seven vendor files are accounted for in `THIRD_PARTY_NOTICES.md`
  (`bidi-js.js`, `capacitor-app.js`, `capacitor.entry.js`, `capacitor.js`,
  `emoji-data.js`, `emoji-mart-data.js`, `socket.io-client.js`). The document
  identifies `capacitor.entry.js` and `emoji-data.js` as Wire's own code.
- All 12 listed third-party packages exist in the root lockfile and their
  declared license fields match the notice, except the already-disclosed
  `@capacitor/synapse` ISC-declared/MIT-text mismatch (both licenses allowed).
- One version drift: `engine.io-client` is recorded as 6.6.6 in
  `THIRD_PARTY_NOTICES.md` and the checked-in browser bundle remains 6.6.6,
  while the root lockfile now resolves 6.6.9 after the dependency audit. The
  license is MIT in both versions. The notice's statement that versions are
  those pinned in `package-lock.json` is therefore stale for this package.
  No file under `public/js/vendor/` or `THIRD_PARTY_NOTICES.md` was edited by
  14.2; update the notice when the bundle is next re-vendored.

## Review record

- 2026-12-20 — initial allow list derived from both lockfiles; 13 SPDX entries
  with reasons; no per-dependency exceptions; MPL-2.0 compatibility condition
  and Python-2.0 composite reviewed; metadata gaps and the notices drift
  recorded. Owner: maintainer; engineering policy, not legal advice.
