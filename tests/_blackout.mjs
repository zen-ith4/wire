// tests/_blackout.mjs  (helper, not a test)
//
// When BLACKOUT=1, launchBrowser() adds Chromium's host-resolver rule that
// makes every name except loopback resolve to NOTFOUND. The test run's own
// origins are 127.0.0.1/localhost, so they keep working.
//
// Measurement lives in the same file after the blocking hook: a blocked
// request fails quietly in the browser, so the test must also assert that
// nothing tried to leave loopback.

export const BLACKOUT = process.env.BLACKOUT === '1';

/** The one Chromium argument the blackout run adds. */
export const BLACKOUT_CHROMIUM_ARG =
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost';

export function blackoutChromiumArgs() {
    return BLACKOUT ? [BLACKOUT_CHROMIUM_ARG] : [];
}
