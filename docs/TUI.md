# Wire TUI

One full-screen terminal UI for operating the same Wire server the ordinary
entry point starts: it supervises the server as a child, shows its log, and
exposes the admin operations that `npm run admin` already provides. The plain
server stays the deployment target; the TUI is additive.

## Running it

```bash
node server.js --tui      # same UI, through the server entry point
npm run tui               # same UI, directly
```

`node server.js` and `npm start` are unchanged and never load the TUI
(`tests/tui/entrypoint.test.mjs` — test `server.js reaches the TUI only through
--tui and never statically imports ink`, and test `package.json keeps start on
the plain server and adds an explicit tui script`).

The TUI does not serve HTTP in-process. It runs `server.js` as a supervised
child, reports its state/uptime/exit code, and passes its output to the Logs
screen (`tests/tui/supervisor.test.mjs` — test `child output is handed out as
data events`, test `a nonzero exit is reported as crashed`, test `stop()
terminates a long-running child cleanly`, test `restart() stops and starts
again`).

On a first run (`SETUP_COMPLETED` is not `true`) the child is not started: its
readline wizard would compete for stdin. The Setup tab drives the shared setup
flow and starts the server after the last successful step
(`tests/tui/setup-screen.test.mjs` — test `WireGuard flow: defaults, no HTTPS,
password masked, onComplete after .env`).

## Screens and keys

| Screen | Purpose | Keys |
| --- | --- | --- |
| Overview | server state, address, database, clock, recent errors | `s` start/stop, `R` restart |
| Logs | captured child output with request columns | `/` search, `f` filter, `p` pause, `j`/`k`/PgUp/PgDn/`g`/`G` scroll, `e` export |
| Setup | first-run wizard (reach mode → address → port → HTTPS → admin → summary) | `1`/`2` choose, Enter next, `y` apply, Esc restart |
| Users | accounts and admin role | `j`/`k` select, `c` create, `a` set admin, `d` delete, `r` refresh |
| Folders | shared folder roots | `j`/`k` select, `a` add |
| Clock | server clock model and reset | `r` reset (only while the server is stopped) |
| Config | `.env` vs the effective environment, secret flags | `r` refresh, `j`/`k` scroll, `g`/`G` top/bottom |
| Audit | admin audit log | `j`/`k` select, `m` details, `r` refresh |
| Checks | read-only smoke checks and PROD_CHECKS queries | `r` smoke, `p` prod queries, `s` stop, `c` clear |
| Tests | run the repository suites | `a` all, `g` groups, `c` crypto, `d` docs, `s` stop, `r` repeat |
| Reports | the reports queue (roadmap R4.2, D4) | `j`/`k` select, `d` dismiss (confirmed), `r` refresh |

Global keys: `1`–`9` jump to the first nine screens, `0` to the tenth (Tests),
Tab and the arrow keys cycle, `?` opens help, `q` quits. Reports is the
eleventh screen and has no digit key — reach it with Tab/arrows. The global
`? help · q quit` hint sits in the header, above the tab bar, so it stays
readable
(`tests/tui/shell-render.test.mjs` — test `a number key jumps straight to that
tab`, test `0 jumps to the tenth tab (Tests)`, test `Tab and arrow keys cycle
tabs`, test `the help overlay toggles with ?`, test `an eleventh tab renders
without a digit prefix and is reachable by Tab`, test `the global help/quit
hint sits in the header, above the tab bar`).

Both overlays are drawn over an opaque full-screen backdrop, so the screen
content beneath is fully masked and the panel stays readable
(`tests/tui/shell-render.test.mjs` — test `the help overlay masks the screen
behind it`).

`q` asks for confirmation when the server child is running
(`tests/tui/shell-render.test.mjs` — test `q with a running server asks for
confirmation first`). Screens that own a text field temporarily take digits and
Tab away from the shell; choice screens take only digits/Tab, so `q` and `?`
still work (`tests/tui/shell-render.test.mjs` — test `captureTabs keeps digits
on the screen while q and ? still reach the shell`; `tests/tui/screens-render.test.mjs`
— test `typing in the Logs search box does not switch tabs`).

## Trust model

### Mutations and audit

The admin screens change state only through `scripts/tui/lib/admin-ops.mjs`,
which writes an `admin_audit_log` row with `details.source = "tui"` for every
change: create user, transfer the single admin role, delete user, add a shared
folder, reset the clock
(`tests/tui/admin-ops.test.mjs` — test `createUser creates a non-admin and
audits it with source tui`, test `setAdmin transfers the single admin role and
audits both sides`, test `deleteUser removes a normal user and audits it`, test
`addFolder validates the path and audits the share`, test `resetLastSeen moves
the clock backwards and audits it`).

Destructive actions wait for explicit confirmation: set-admin, delete user,
dismiss report, clock reset, stopping/restarting the server, and quitting with
a running server (`tests/tui/admin-screens.test.mjs` — test `Users set-admin
waits for a confirmation`, test `Users delete is confirmed before it runs`,
test `Clock resets last_seen after a confirmation when stopped`;
`tests/tui/reports-screen.test.mjs` — test `d asks for confirmation and only
dismisses after y`, test `n cancels the dismissal`;
`tests/tui/shell-render.test.mjs` — test `q with a running server asks for
confirmation first`).

`deleteUser` refuses the current admin and `setAdmin` refuses an inactive
account (`tests/tui/admin-ops.test.mjs` — test `deleteUser refuses the current
admin`, test `setAdmin refuses an inactive account`).

### Reports

The Reports screen (roadmap R4.2, decision D4) shows the queue exactly as the
web admin view does — reporter, reported user, reason from the fixed list, the
reporter's optional free text — and nothing else. No message content, quoted
messages or evidence ever reaches it: the service never stores any, and
`dismissReport` records its `report_dismissed` audit row with `details = null`,
so the audit log gains no copy of reporter text
(`tests/tui/admin-ops.test.mjs` — test `dismissReport removes the report and
audits it without reporter text`).

The TUI has no session user, so the dismissal is recorded with `adminId null`
like every other TUI mutation. A report the retention sweeper already took out
(`REPORT_RETENTION_DAYS`, swept by the server) surfaces as an error instead of
a silent no-op (test `dismissReport fails for a report that no longer exists`).

### Passwords and secrets

New-user passwords are entered into a masked form and never rendered or put in
audit details (`tests/tui/admin-screens.test.mjs` — test `Users create form
masks the password and never prints it`); the minimum length is enforced before
an account is created (`tests/tui/admin-ops.test.mjs` — test `createUser
enforces the minimum password length`, constant `MIN_PASSWORD_LENGTH`).

The Setup password is masked too, and credentials are derived with the browser
parameters before the account is written (`tests/tui/setup-screen.test.mjs` —
test `WireGuard flow: defaults, no HTTPS, password masked, onComplete after
.env`; `tests/tui/setup-flow.test.mjs` — test `createAdminUser stores
browser-compatible credentials and the single admin`).

The Config screen never receives a secret value: `describeConfig` returns only
a state (`set`, `missing`, `placeholder`, `too short`, `example`) for secret
keys, from the same `utils/envSecrets.js` checks the server pre-flight uses
(`tests/tui/config.test.mjs` — test `describeConfig compares file and effective
values and masks every secret`, test `Config screen renders values, states and
never the secret itself`). The capture path for child output redacts before
storage, not at render time (`tests/tui/logstream.test.mjs` — test `lines are
redacted before they are stored, not at render time`).

### Clock reset

Clock reset is allowed only while the TUI's server child is stopped
(`tests/tui/admin-screens.test.mjs` — test `Clock refuses to reset while the
server is running`), and `resetLastSeen` reanchors the clock model through
`reanchorFromDb` (`scripts/tui/lib/admin-ops.mjs` — symbol `resetLastSeen`;
`utils/clock.js` — symbol `reanchorFromDb`) so the TUI's own flush timer cannot
write the pre-reset value back.

### Read-only surfaces

Overview, Logs, Config, Checks and Tests never change application data. The
Checks panel executes only the SELECTs copied from `docs/PROD_CHECKS.md` §1/§4
and refuses a non-SELECT statement (`tests/tui/checks.test.mjs` — test
`runProdChecks executes the §1/§4 SELECTs and returns their rows`; symbol
`assertReadOnly`). Escape, stop and quit close the child processes they own
(`tests/tui/checks.test.mjs` — test `Checks runs smoke with WIRE_URL, shows a
live checklist and stops on s`; `tests/tui/test-output.test.mjs` — test `Tests
refuses a second run while one is alive and stop kills the child`).

### First-run setup

The Setup screen and the readline wizard share `utils/setupFlow.js` for the
non-interactive steps; the wizard keeps its interactive order and delegates
`updateEnvFile` (`tests/setup-wizard-secrets.test.mjs` — test `empty and
CHANGE_ME values are replaced with random secrets`). `.env` is written last,
after TLS and the admin account, so a failed step cannot advertise a completed
setup (`tests/tui/setup-flow.test.mjs` — test `applyEnvConfig writes
SETUP_COMPLETED, addressing keys and one secret each`). When e-mail
verification is enabled, `.env` waits for the OTP and a failed/expired
verification removes the half-created admin (`tests/tui/setup-screen.test.mjs`
— test `email verification gates .env and onComplete`, test `a failed
verification removes the half-created admin`); an existing admin is refused
rather than replaced (test `an existing admin is refused instead of creating a
second one`).

## Logs

Child output is captured into an in-memory ring of `DEFAULT_RING_CAPACITY`
(5000) lines and appended to `logs/server.log`; the file rotates to one
`server.log.old` generation when it reaches `DEFAULT_MAX_FILE_BYTES`
(`tests/tui/logstream.test.mjs` — test `the ring buffer keeps only the newest
`capacity` lines`, test `the file gets a rotating .old generation when it
crosses maxBytes`, test `export writes the captured lines to a file and returns
its path`).

## Checks and tests

Checks runs `scripts/smoke.mjs` against `WIRE_URL` (or the supervised child's
own address) and parses `PASS`/`FAIL`/`SKIP`/`WARN` into a live checklist;
`SMOKE_PASS` is inherited but never displayed (`tests/tui/checks.test.mjs` —
test `Checks runs smoke with WIRE_URL, shows a live checklist and stops on s`).
Production checks are read-only (see above).

Tests runs the same commands as `npm test` and `npm run test:docs` — the
npm-test runner for all/groups/crypto and `node --test` for the docs checks
(`tests/tui/test-output.test.mjs` — test `profileCommand runs the npm-test
runner except for docs`, test `Tests runs the selected suite, counts TAP live
and reports the exit code`, test `Tests runs the docs checks with node --test
and warns about Chromium`). When `CHROMIUM_DIR` is missing the screen says that
browser test files will fail instead of presenting those failures as
unexplained (test `chromiumWarning explains a missing CHROMIUM_DIR and stays
quiet when present`).

## Presentation

`NO_COLOR` disables the palette; `COLORTERM=truecolor`/`24bit` selects hex
values and other terminals fall back to ink's bright-16 names
(`tests/tui/presentation.test.mjs` — test `NO_COLOR disables every palette
entry`, test `truecolor advertises hex and other terminals use bright-16
names`). Column alignment and centring measure terminal cells through
`string-width` (`scripts/tui/lib/measure.mjs` — symbol `width`; test `width
measures RTL and wide glyphs in cells, not code units`). Below the minimum
terminal size the shell shows a resize message instead of rendering an
overlapping frame (`tests/tui/shell-render.test.mjs` — test `a terminal below
the minimum shows the resize message instead of the shell`; symbols
`MIN_COLUMNS`, `MIN_ROWS`).

Every `j`/`k` list row carries a cursor marker (`scripts/tui/components/
RowMarker.mjs`): the selected row shows a `›` glyph on top of the highlight
background, so "which row am I on" stays readable on terminals that ignore
background colours or run `NO_COLOR` (`tests/tui/admin-screens.test.mjs` — test
`list rows carry the cursor marker on the selected row only`;
`tests/tui/reports-screen.test.mjs` — test `j moves the cursor marker to the
next report`).

Global overlays (help, confirm) sit on an opaque screen-wide backdrop
(`scripts/tui/components/Backdrop.mjs`): ink cannot fill a `<Box>` with a
background — only `<Text>` glyphs can be coloured — so the backdrop paints
the screen with background-coloured spaces before the panel is drawn on top
(`tests/tui/shell-render.test.mjs` — test `the help overlay masks the screen
behind it`, test `q with a running server asks for confirmation first`). It is
built with `createElement` rather than the shared `html` binding, which drops
whitespace-only strings and would strip the space fill away. Under `NO_COLOR`
the colour is empty and the spaces still mask the content.

## Where the code lives

- `scripts/tui/main.mjs` — bootstrap, screen registry and supervisor wiring
- `scripts/tui/components/` — shell (`App`), status pill, confirm dialog,
  overlay backdrop, row cursor marker
- `scripts/tui/lib/` — supervisor, log capture/redaction/parsing, admin ops,
  overview, checks, test output, config comparison, theme and measurement
- `scripts/tui/screens/` — one module per screen
- `tests/tui/` — unit and render tests for all of the above
- `utils/setupFlow.js` — the non-interactive setup half shared with the wizard
