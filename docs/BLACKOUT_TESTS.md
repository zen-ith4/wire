# Blackout tests (`npm run test:blackout`)

## What it proves

- With `BLACKOUT=1` both shared browser harnesses add
  `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost`,
  so Chromium can resolve only the app's own loopback origins.
- The fixed set loads the real app (login/unlock, Settings, DM, a group) and
  the Electron connect screen. A file-level check in `tests/_blackout.mjs`
  records every page `request` / `requestfailed` and CDP
  `Network.requestWillBeSent` whose host is not `127.0.0.1` or `localhost`.
  Any such attempt fails the file with the host list and the page URL. There is
  no allowlist of external hosts; `data:`, `blob:` and `about:` are not
  network requests.

## What it does not prove

- No real phone, DNS server, NTP or OS firewall. Packets sent by the Node
  server itself, the Electron main process, or any non-Chromium process are
  not measured.
- The host-resolver rule applies to service workers: a service-worker
  `fetch('https://example.com/...')` rejects with `Failed to fetch` under
  `BLACKOUT=1`. The recorder also attaches to worker targets, but a service
  worker's very first request can race that CDP attach; the request is still
  blocked, but it may not appear in the failure list. The web flows in this set
  run in remote mode, which registers no service worker.
- It does not cover IPv6 link-local, proxy autoconfig, or a captive portal.
- A network namespace with no default route would be stricter. It is untested
  in this environment and is not added.

## How to run

```bash
CHROMIUM_DIR=/path/to/browser-check npm run test:blackout
```

`CHROMIUM_DIR` must point at a directory outside the repo with
`@sparticuz/chromium` and `puppeteer-core` (see
`docs/ci/RUN_ON_LINUX.md`, "Browser harness setup"). No CI is used. The run is
deliberately not part of `npm test`.

## The set (`tests/BLACKOUT_SET.json`)

- `tests/remote-two-origin-session-dm.test.mjs` — login/register through the
  real form, reload and unlock, Settings/sign-out, live DM text.
- `tests/remote-two-origin-groups-drive.test.mjs`, only the
  `group: created through the UI` test — creates a group through the real
  New-group dialog and delivers text live.
- `tests/dm-v2-wire-browser.test.mjs` — the DM happy path (v3 sender) on the
  acceptance harness, so both `launchBrowser()` paths are measured.
- `tests/_blackout-electron-connect.mjs` — the Electron connect screen. It is
  blackout-only (its name does not end in `.test.mjs`, so `npm test` does not
  pick it up).

## Expected result on this tree

The run is **GREEN**: the fixed set makes zero external requests. The three
real-server web flows serve fonts from `/fonts/`, and
`electron-client/renderer/connect.html` now uses the platform UI font stack
instead of linking Google Fonts.

Without `BLACKOUT=1` the harness adds no argument and records nothing, so
normal runs are unchanged.
