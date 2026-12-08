// tests/_blackout.mjs  (helper, not a test)
//
// "Works offline" as a measured fact, not a claim.
//
// When BLACKOUT=1:
//   - launchBrowser() adds Chromium's host-resolver rule that makes every name
//     except loopback resolve to NOTFOUND;
//   - every page created by the harness gets a recorder for external requests
//     (page events plus the CDP Network domain, which also sees requests that
//     a worker makes);
//   - a file-level `after` hook fails the test file with the host list and the
//     page URL if anything tried to leave loopback.
//
// The rule is not an allowlist of external hosts: ANY non-loopback http(s)/ws(s)
// request fails. data:, blob: and about: are not network requests.
//
// Service workers and dedicated workers use the same browser-wide network
// service, so the resolver rule applies to them too. Their requests do not
// appear as page requests, which is why attachBlackoutBrowser() also attaches
// the Network domain to worker targets.

import { after } from 'node:test';
import assert from 'node:assert/strict';

export const BLACKOUT = process.env.BLACKOUT === '1';

/** The one Chromium argument the blackout run adds. */
export const BLACKOUT_CHROMIUM_ARG =
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const NON_NETWORK = new Set(['data:', 'blob:', 'about:']);
const NETWORK = new Set(['http:', 'https:', 'ws:', 'wss:']);

/** Every external attempt seen in this test-file process. */
const external = [];
const seen = new Set();

export function blackoutChromiumArgs() {
    return BLACKOUT ? [BLACKOUT_CHROMIUM_ARG] : [];
}

/**
 * Record one URL if it is a network request to a non-loopback host.
 * @param {string} rawUrl
 * @param {string} pageUrl
 * @param {string} source
 */
export function recordBlackoutUrl(rawUrl, pageUrl, source) {
    if (!BLACKOUT || !rawUrl) return;
    let parsed;
    try {
        parsed = new URL(rawUrl);
    } catch {
        return;
    }
    if (NON_NETWORK.has(parsed.protocol) || !NETWORK.has(parsed.protocol)) return;
    if (LOOPBACK.has(parsed.hostname)) return;

    const key = `${parsed.hostname}\0${rawUrl}\0${pageUrl || ''}\0${source}`;
    if (seen.has(key)) return;
    seen.add(key);
    external.push({
        host: parsed.hostname,
        url: rawUrl,
        page: pageUrl || '(unknown)',
        source,
    });
}

/**
 * Attach the recorder to a page. Pass `cdp` when the caller already has a
 * CDP session with Network enabled (tests/_two-origin-env.mjs does).
 *
 * @param {object} page puppeteer Page
 * @param {{cdp?: object|null}} [options]
 */
export async function attachBlackout(page, { cdp = null } = {}) {
    if (!BLACKOUT) return null;

    const pageUrl = () => {
        try { return page.url(); } catch { return '(closed)'; }
    };

    page.on('request', (req) => recordBlackoutUrl(req.url(), pageUrl(), 'page.request'));
    page.on('requestfailed', (req) => recordBlackoutUrl(req.url(), pageUrl(), 'page.requestfailed'));

    let session = cdp;
    try {
        if (!session) session = await page.createCDPSession();
        await session.send('Network.enable');
    } catch {
        return null;
    }
    session.on('Network.requestWillBeSent', (event) => {
        recordBlackoutUrl(event?.request?.url, pageUrl(), 'cdp.Network.requestWillBeSent');
    });
    return session;
}

/**
 * Attach the Network domain to workers/service workers created by a browser.
 * A page session does not report their requests.
 *
 * @param {object} browser puppeteer Browser
 */
export function attachBlackoutBrowser(browser) {
    if (!BLACKOUT || !browser) return;

    const attach = (target) => {
        const type = target.type();
        if (type !== 'service_worker' && type !== 'shared_worker' && type !== 'worker') return;
        target.createCDPSession()
            .then(async (session) => {
                await session.send('Network.enable');
                session.on('Network.requestWillBeSent', (event) => {
                    recordBlackoutUrl(event?.request?.url, target.url(), `cdp.${type}`);
                });
            })
            .catch(() => { /* target may already be gone */ });
    };

    for (const target of browser.targets()) attach(target);
    browser.on('targetcreated', attach);
}

/** Hosts seen so far, for a diagnostic line before the hook runs. */
export function blackoutHosts() {
    return [...new Set(external.map((e) => e.host))].sort();
}

if (BLACKOUT) {
    after(() => {
        const lines = external.map((e) =>
            `  ${e.host}  ${e.url}  (page ${e.page}, ${e.source})`);
        const hosts = blackoutHosts();
        assert.deepEqual(
            external.map((e) => `${e.host} ${e.url} (page ${e.page}, ${e.source})`),
            [],
            `blackout: ${external.length} external request attempt(s) to ${hosts.join(', ')}:\n${lines.join('\n')}`,
        );
    });
}
