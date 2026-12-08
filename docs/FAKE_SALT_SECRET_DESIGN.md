# KDF fake-salt secret: investigation and proposed design

**Status: investigation only. Nothing in this document is implemented on this
branch.** The code change is estimated and listed in §8; it needs an explicit
GO before anyone writes it.

## 1. What a "fake salt" is for

`GET /api/auth/kdf-params` is public and rate limited. For a real scheme-2
account it returns that account's stored `kdf_salt`; for an unknown *or
inactive* username it returns a deterministic value computed by
`utils/credentials.js` — symbol `fakeKdfSalt`. The goal is that "username does
not exist" and "username exists" have the same response shape: the caller
cannot tell them apart from one response.

The endpoint is reachable before login and is a known username-enumeration
surface. The fake salt does not hide the existence of a *real* account whose
salt happens to be public anyway; it hides the absence of one.

## 2. Where it is used and how it is derived today

- Served by `controllers/auth.controller.js` — symbol `getKdfParams`, on the
  `unknown / inactive` branch.
- Derived by `utils/credentials.js` — symbol `fakeKdfSalt`:
  `key = SHA-256("wire-fake-kdf-salt|" + constants.JWT_SECRET)`, then
  `HMAC-SHA256(key, lowercase(username))`, first 16 bytes, standard base64.
- Pinned by two tests, both comparing against the in-process helper rather than
  a hardcoded digest:
  - `tests/credentials/f12-usernames.test.mjs` — test `kdf-params resolves mixed-case accounts case-insensitively and still hides unknown ones`
    (asserts `cred.fakeKdfSalt('nobody-here')`).
  - `tests/credentials/f12-server-legacy.test.mjs` — test `kdf-params: legacy -> {scheme:1}; unknown/inactive -> deterministic fake scheme-2 salt`
    (asserts `cred.fakeKdfSalt('erin')`).
  - `tests/credentials/_server.mjs` starts the child server with the **same**
    `JWT_SECRET` as the test process, precisely so the HMAC matches.

No other code calls `fakeKdfSalt`. No database column stores it. It is not part
of any envelope, AAD, key schedule or on-disk format.

## 3. Current secret flow (all of it)

The two existing application secrets are `JWT_SECRET` and
`EMAIL_VERIFICATION_SECRET`.

1. `server.js` calls `prepareFirstRunSecrets()` from `utils/envSecrets.js`
   **before** `config/constants.js` is required. On a first run it rewrites
   `.env` lines that are missing, empty, quoted-empty, `CHANGE_ME`, shorter than
   32 characters, or equal to an example secret from `.env.example`.
2. `utils/envSecrets.js` owns the shared list (`SECRET_KEYS`), the
   placeholder/example/short checks (`isPlaceholderSecret`, `secretProblem`,
   `isUsableSecret`, `MIN_SECRET_LENGTH`), the dotenv-compatible parser and
   `ensureSecretEnvLines`, which keeps one usable line per key and generates a
   fresh 32-byte hex value otherwise.
3. `config/constants.js` then validates `JWT_SECRET` and
   `EMAIL_VERIFICATION_SECRET` fatally: `getJwtSecret` rejects the same
   placeholder/example/short values; in production a missing value exits.
4. `utils/setupWizard.js` repeats the two-key list in two places (fallbacks and
   applying generated values to `process.env`) and calls
   `ensureSecretEnvLines`.
5. `.env.example` ships `JWT_SECRET=CHANGE_ME` and
   `EMAIL_VERIFICATION_SECRET=CHANGE_ME`.
6. `tests/test.env` sets only `JWT_SECRET` today; the test runner loads it with
   `--env-file=tests/test.env`. Tests that spawn a child with an explicit
   environment build their own `JWT_SECRET` value.

There is **no documented rotation command** for `JWT_SECRET` in this tree. The
only statement is in `docs/archive/SECURITY_CLAIMS.md`, which says rotating a
leaked secret limits future use but does not un-leak the past. Operationally,
rotating `JWT_SECRET` invalidates every issued session token (they fail
signature verification). Rotating `EMAIL_VERIFICATION_SECRET` invalidates
pending email OTPs. Neither operation has a script or runbook step here.

## 4. The problem with keying a fake salt from `JWT_SECRET`

Two different purposes share one secret:

- **Rotation becomes observable.** A real account's `kdf_salt` is a stored
  column and does not change when `JWT_SECRET` rotates. A fake salt does. An
  observer who records `GET /api/auth/kdf-params?username=X` before and after a
  rotation can classify `X` by whether the salt changed: changed = unknown or
  inactive, unchanged = real active account. The same oracle exists for any
  event that rotates the JWT secret, including an emergency rotation after a
  leak. The fake salt is supposed to make unknown users indistinguishable; tying
  it to a rotatable secret reintroduces a distinguisher at exactly the moment
  the deployment is already under pressure.
- **Ad-hoc domain separation.** `SHA-256("label|secret")` as an HMAC key is not
  wrong cryptographically, but it is a bespoke construction. The rest of this
  codebase already standardises on HMAC with an explicit domain label over
  length-prefixed fields (`encodeFields`) or on labeled HKDF info strings. A
  separate secret plus a labeled HMAC is easier to review and cannot silently
  collide with another use of the JWT secret.
- **A missing independent value is invisible.** Today, if someone replaces
  `JWT_SECRET` with a value that is also used elsewhere, nothing checks that the
  fake-salt key differs from it. There is no way to say "this secret must not be
  the JWT secret".

None of this affects password confidentiality, stored real salts, the KDF
parameters sent for real accounts, or any ciphertext. It is a
username-enumeration/linkability issue around one public endpoint.

## 5. Proposed design

Add a third application secret, `KDF_FAKE_SALT_SECRET`, independent of
`JWT_SECRET`:

1. **Generation.** It is added to `SECRET_KEYS` in `utils/envSecrets.js`, so the
   same first-run/wizard path generates a fresh 32-byte hex value once. It is
   added to `.env.example` as `CHANGE_ME`, and to `tests/test.env` with a fixed
   test value.
2. **No fallback.** `config/constants.js` must not derive it from
   `JWT_SECRET`, must not use a random per-process value, and must not accept
   the JWT value. Missing, empty, `CHANGE_ME`, shorter than 32 characters, an
   `.env.example` example value, or a value equal to `JWT_SECRET` is a fatal
   startup error (with the existing first-run allowance so the wizard can still
   generate it). A per-process random value would make fake salts change on
   every restart, which is the same observability bug as rotation.
3. **Derivation.** `fakeKdfSalt(username)` becomes a direct
   HMAC-SHA256 under the new secret with a versioned label:
   `HMAC-SHA256(KDF_FAKE_SALT_SECRET, "wire-fake-kdf-salt-v1|" + lowercase(username))`,
   first 16 bytes, standard base64. This is a one-time change of the fake salt
   value for every unknown/inactive username; it is not a change to any stored
   salt or any client format.
4. **Wizard.** `utils/setupWizard.js` stops hardcoding the two-key list and
   iterates `SECRET_KEYS` so a future secret cannot be generated by the
   pre-flight but forgotten by the wizard.
5. **Validation placement.** The equality check (`KDF_FAKE_SALT_SECRET !==
   JWT_SECRET`) belongs in `config/constants.js` after both are read, not in the
   generic `isUsableSecret` helper: that helper answers "is this value usable as
   a secret", not "are these two secrets distinct".

### Rotation semantics

`KDF_FAKE_SALT_SECRET` **must not be rotated**. There is no data encrypted under
it and no stored value derived from it; rotating it only changes the public fake
salts for unknown/inactive usernames. That change is itself the problem: it
re-creates the "changed salt = fake account" oracle described in §4, and it can
do so in the middle of an incident. Treat it as a long-lived, per-deployment
constant.

What if it is exposed? The value only keys outputs that the endpoint already
returns to anyone who asks, for usernames anyone can ask about. Disclosure does
not reveal a password, a real `kdf_salt`, an `authKey`, or any ciphertext. The
practical impact is low; the recommended response is **not** to rotate it,
because rotation is the observable event. If an operator decides rotation is
unavoidable, accept that fake salts change once and record the date, so a future
salt change is not mistaken for a second leak.

### No-real-users assumption

This design assumes the deployment has no production users yet (the current
project state). With no users, changing the fake-salt derivation once at upgrade
is unobservable in any meaningful way: there is no "before" population of real
accounts to compare against. If real users existed, the single upgrade change is
still safe for them (their stored salts do not move), but an observer with
pre-upgrade samples could in principle see fake salts change at the upgrade
boundary. That is a one-time deployment artefact, not a reason to keep the
shared secret; it should be noted in the release notes if users exist.

## 6. Does stored data or the wire format change?

**Expected: no.**

- No table stores a fake salt; only real accounts store `kdf_salt`, and those
  rows are untouched.
- `/api/auth/kdf-params` keeps the same JSON shape (`scheme`, `salt`,
  `iterations`), the same 16-byte/24-character base64 salt format and the same
  iteration count.
- The browser's derivation input (salt + password) is unchanged. Only the
  *value* of a fake salt changes, and a fake salt is never used to decrypt
  anything: it is served for usernames that have no account.
- No envelope, AAD, HKDF info, signature or database column changes.

So this is **not** a crypto-format change and does not need the GO reserved for
format/AAD/HKDF changes. It is still a startup-secret and environment change, so
it needs a normal implementation GO.

## 7. Would-be test and file changes (size estimate)

| File | Change | Estimate |
| --- | --- | --- |
| `utils/envSecrets.js` | add `KDF_FAKE_SALT_SECRET` to `SECRET_KEYS`; no new helper if equality check lives in constants | ~2 lines |
| `config/constants.js` | read the new secret, reuse `secretProblem`, fatal if missing/placeholder/short/example, fatal if equal to `JWT_SECRET`, allow the first-run wizard window | ~20–30 lines |
| `utils/credentials.js` | `fakeKdfSalt` uses HMAC under the new secret with the versioned label; same 16-byte base64 output | ~4–8 lines |
| `utils/setupWizard.js` | replace both hardcoded two-key arrays with `SECRET_KEYS` | ~4–6 lines |
| `.env.example` | add `KDF_FAKE_SALT_SECRET=CHANGE_ME` | 1 line |
| `tests/test.env` | add a fixed 32+ character test value | 1 line |
| tests that spawn a child with an explicit env | add the new key wherever `JWT_SECRET:` is constructed by hand (currently `dm-attachments-migration`, `delete-user-admin-cli`, `remote-mode-exit`, `secrets-config`, `socket-disconnect-order`, `_acceptance-harness`, `_two-origin-env`, and the new secure-delete test) | ~8 files, 1 line each |
| new tests | independence (new key != JWT), fatal for missing/short/placeholder/equal, wizard generates exactly one value, fake salt stays stable when `JWT_SECRET` changes, fake salt still matches the endpoint in `f12-usernames` / `f12-server-legacy` | ~120–180 lines |
| docs | a `docs/SECURITY_CLAIMS.md` entry citing the new tests; update this document's status | ~10–20 lines |

Total: roughly **170–250 lines**, mostly tests and docs, one small derivation
change. No schema migration, no client change, no new dependency.

The two existing fake-salt tests do not hardcode a digest, so they continue to
pass once the test environment supplies the new secret; they will fail with a
clear startup error if it is missing, which is the intended behaviour.

## 8. Open questions for the owner

1. Approve the name `KDF_FAKE_SALT_SECRET` (or prefer
   `FAKE_KDF_SALT_SECRET` to match the function name).
2. Approve "fatal in development too" (recommended, for deterministic fake
   salts) rather than the JWT-style random-in-development fallback.
3. Confirm the no-real-users assumption used in §5.
4. Confirm that the one-time change of fake-salt values at upgrade is acceptable
   (it is, if there are no users; note it in release notes if there are).
