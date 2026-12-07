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
- `tests/dm-v2-wire-browser.test.mjs` — the v2 DM happy path on the
  acceptance harness, so both `launchBrowser()` paths are measured.
- `tests/_blackout-electron-connect.mjs` — the Electron connect screen, the
  one product page in this tree that still links Google Fonts. It is
  blackout-only (its name does not end in `.test.mjs`, so `npm test` does not
  pick it up).

## Expected result on this tree

The run is **RED** until step 04 removes the external font links:

```
blackout: 3 external request attempt(s) to fonts.googleapis.com:
  fonts.googleapis.com  https://fonts.googleapis.com/css2?family=Inter:...  (page .../connect.html, ...)
```

The three real-server web flows are green because the web app serves local
fonts. `electron-client/renderer/connect.html` is the one page that still
requests Google Fonts. It also names `fonts.gstatic.com`, but the stylesheet
request to `fonts.googleapis.com` is blocked first, so the failure list shows
only that host.

Without `BLACKOUT=1` the harness adds no argument and records nothing, so
normal runs are unchanged.
