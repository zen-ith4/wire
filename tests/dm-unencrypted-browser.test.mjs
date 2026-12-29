// tests/dm-unencrypted-browser.test.mjs
//
// A hostile server inserting DM rows with nothing sealed in them, against the real
// client: real composer, real thread, real conversation list, real crypto.
//
// Rows are written straight into SQLite, which is exactly what a hostile server
// serves. A row "over the socket" is planted the same way the socket handler delivers
// it, through the exported addDmMessage()/updateDmMessage().
//
// The check that matters is that the forged words appear NOWHERE in the page, not that
// a placeholder appears somewhere, so every test looks at the whole document.
//
// ACCOUNTS. One pair for the whole file, same reasons as
// tests/dm-v2-wire-browser-paths.test.mjs: one server allows 5 registrations, and a
// fixture user cannot log in twice. Every test starts with no rows and with what the
// devices remember about each other forgotten, so nothing leaks between tests.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import {
    startRealServer,
    newUserPage,
    closeUserBrowsers,
    openDmUi,
    registerUser,
    loginUi,
    PASSWORD,
} from './_acceptance-harness.mjs';
import { Database, cleanupTmp, tmpDir } from './credentials/_fixture.mjs';
import { sendComposerMessage } from './_dm-ui-helpers.mjs';

const HIDDEN = 'Message hidden: it was not encrypted';
const MARK = 'Not encrypted';
const FORGED = 'FORGED-send-the-money-to-account-666';

const AN = 'mvunenca';
const BN = 'mvunencb';

let workDir = null;
let dbPath = null;
let server = null;
let PAIR = null;

async function pollUntil(probe, { timeout = 20000, step = 50, what = 'a condition', describe = null } = {}) {
    const deadline = Date.now() + timeout;
    let last = null;
    while (Date.now() < deadline) {
        last = await probe();
        if (last) return last;
        await new Promise((r) => setTimeout(r, step));
    }
    const detail = describe ? `; ${await describe(last)}` : `; last probe ${JSON.stringify(last)}`;
    throw new Error(`timed out after ${timeout}ms waiting for ${what}${detail}`);
}

const withDb = (fn) => {
    const db = new Database(dbPath, { readonly: false });
    try {
        return fn(db);
    } finally {
        db.close();
    }
};

// ---------------------------------------------------------------- reload diagnostics
//
// A failed reload is expensive to diagnose after the fact: the page has moved on
// (or been torn down) by the time the test ends. When reloadUser() fails, capture
// the state that separates "the app is on the unlock/login screen" from "the app
// never got a token/session" from "startup hung after unlock".
//
// Privacy: this is diagnostic output that can land in CI logs. It never records
// request headers, request bodies, response bodies, cookies, storage values, input
// values, or passwords. Request entries carry only the URL path (never a query
// string or body), method, and status/failure text; the token is reported as a
// boolean; server log lines are the request logger's path/status lines, never
// request bodies; browser stderr is clipped to a bounded ring buffer and redacted
// line by line; all text is redacted (test password, JWTs, bearer tokens, token
// query parameters, Secret/Recovery Keys, long opaque strings) and clipped before
// it is put in the error message.
//
// The capture is passive: it listens to Puppeteer/CDP events and optionally reads
// navigator.serviceWorker state and Resource Timing at the moment of failure. It
// never intercepts, blocks, retries, or changes navigation or app behaviour.

const DIAGNOSTIC_TEXT_LIMIT = 4000;
const DIAGNOSTIC_EVENT_LIMIT = 100;
const DIAGNOSTIC_SERVER_LOG_LIMIT = 80;
const DIAGNOSTIC_REQUEST_TIMELINE_LIMIT = 120;
const DIAGNOSTIC_STARTUP_REQUEST_LIMIT = 400;
const DIAGNOSTIC_LOADING_FAILED_LIMIT = 100;
const DIAGNOSTIC_SW_CDP_EVENT_LIMIT = 120;
const DIAGNOSTIC_TARGET_EVENT_LIMIT = 120;
const DIAGNOSTIC_STDERR_LINE_LIMIT = 80;
const DIAGNOSTIC_STDERR_LINE_CHARS = 500;
const DIAGNOSTIC_STDERR_PENDING_CHARS = 4000;
const DIAGNOSTIC_STATE_TIMEOUT_MS = 5000;
const DIAGNOSTIC_TIMING_TIMEOUT_MS = 3000;
const DIAGNOSTIC_CDP_SETUP_TIMEOUT_MS = 5000;
const DIAGNOSTIC_TARGET_TYPES = new Set(['browser', 'page', 'tab', 'service_worker', 'shared_worker', 'worker', 'webview']);

function clipDiagnosticText(value, limit = DIAGNOSTIC_TEXT_LIMIT) {
    const text = String(value ?? '');
    return text.length > limit ? `${text.slice(0, limit)}…[truncated]` : text;
}

function redactDiagnosticText(value) {
    let text = String(value ?? '');
    try {
        text = text
            .split(PASSWORD).join('[redacted-test-password]')
            .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[redacted-jwt]')
            .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
            .replace(/([?&#]token=)[^&#\s"'<>]+/gi, '$1[redacted]')
            .replace(/([?#&]invite=)[^&#\s"'<>]+/gi, '$1[redacted]')
            .replace(/(\/share\/)[^/?#&\s"'<>]+/gi, '$1[redacted]')
            .replace(/\bWSK1(?:-[0-9A-HJKMNP-TV-Z]{4}){8}-[0-9A-HJKMNP-TV-Z]{2}\b/gi, '[redacted-secret-key]')
            .replace(/\b(?:[0-9A-HJKMNP-TV-Z]{4}-){9,}[0-9A-HJKMNP-TV-Z]{2,}\b/gi, '[redacted-key-like]')
            .replace(/(["']?(?:access_?token|refresh_?token|auth_?key|password|secret_?key|recovery_?key|unlock_?key|token)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi, '$1[redacted]')
            .replace(/\b[A-Za-z0-9+/=_-]{40,}\b/g, '[redacted-long-token]');
    } catch {
        text = '[redaction-failed]';
    }
    return clipDiagnosticText(text);
}

function diagnosticRequestPath(url) {
    try {
        const parsed = new URL(url);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
            return redactDiagnosticText(parsed.pathname);
        }
        // Never put a data:/blob: URL's path (which can contain the payload) in a
        // diagnostic; the scheme is enough to identify the kind of request.
        return redactDiagnosticText(parsed.protocol);
    } catch {
        return '[unparseable-url]';
    }
}

const clipRedacted = (value, limit = 300) => clipDiagnosticText(redactDiagnosticText(value), limit);

function diagnosticTargetPath(url) {
    if (!url) return null;
    try {
        const parsed = new URL(url);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return diagnosticRequestPath(url);
        return redactDiagnosticText(parsed.protocol);
    } catch {
        return '[unparseable-url]';
    }
}

async function withDiagnosticTimeout(promise, timeoutMs, what) {
    let timer;
    try {
        return await Promise.race([
            promise,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error(`${what} timed out after ${timeoutMs}ms`)), timeoutMs);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

// Chromium writes page console output (INFO:CONSOLE), network/service-worker
// warnings and fatal errors to the browser process's stderr. Keep only a bounded,
// redacted tail; never keep raw bytes around after the reload finishes.
function cleanDiagnosticStderrLine(line) {
    const cleaned = String(line ?? '')
        .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ');
    return clipDiagnosticText(redactDiagnosticText(cleaned.replace(/\r/g, ' ')), DIAGNOSTIC_STDERR_LINE_CHARS);
}

function createBrowserStderrCapture(page, startedAt) {
    const state = {
        attached: false,
        reason: null,
        error: null,
        bytesSeen: 0,
        lines: [],
        droppedLines: 0,
        endedAtMs: null,
    };
    let proc = null;
    let stderr = null;
    try {
        const browser = page.browser();
        proc = browser?.process?.() ?? null;
        stderr = proc?.stderr ?? null;
    } catch (err) {
        state.reason = `could not inspect the browser process: ${clipRedacted(err?.message ?? err, 200)}`;
    }
    if (!proc && !state.reason) state.reason = 'browser.process() returned no local process';
    else if (proc && !stderr) state.reason = 'browser process has no stderr stream';

    const decoder = new StringDecoder('utf8');
    let pending = '';
    let decoderEnded = false;
    let ended = false;
    const atMs = () => Date.now() - startedAt;
    const storeLine = (raw) => {
        if (!raw) return;
        const text = cleanDiagnosticStderrLine(raw);
        if (!text) return;
        if (state.lines.length >= DIAGNOSTIC_STDERR_LINE_LIMIT) {
            state.lines.shift();
            state.droppedLines++;
        }
        state.lines.push({ atMs: atMs(), text });
    };
    const drainPending = (flushPartial = false) => {
        let newlineAt;
        while ((newlineAt = pending.indexOf('\n')) >= 0) {
            const raw = pending.slice(0, newlineAt).replace(/\r$/, '');
            pending = pending.slice(newlineAt + 1);
            storeLine(raw);
        }
        if (pending.length > DIAGNOSTIC_STDERR_PENDING_CHARS) {
            storeLine(`${pending.slice(0, DIAGNOSTIC_STDERR_PENDING_CHARS)}…[line-part-truncated]`);
            pending = pending.slice(DIAGNOSTIC_STDERR_PENDING_CHARS);
        }
        if (flushPartial && pending) {
            storeLine(pending.replace(/\r$/, ''));
            pending = '';
        }
    };
    const finish = (flushPartial) => {
        if (!decoderEnded) {
            try {
                pending += decoder.end();
            } catch {
                /* best effort only */
            }
            decoderEnded = true;
        }
        drainPending(flushPartial);
    };
    const onData = (chunk) => {
        try {
            if (decoderEnded) return;
            if (typeof chunk === 'string') {
                state.bytesSeen += Buffer.byteLength(chunk);
                pending += decoder.write(Buffer.from(chunk));
            } else {
                state.bytesSeen += chunk.length;
                pending += decoder.write(chunk);
            }
            drainPending(false);
        } catch (err) {
            state.error = clipRedacted(err?.message ?? err, 200);
        }
    };
    const onEnd = () => {
        if (ended) return;
        ended = true;
        state.endedAtMs = atMs();
        finish(true);
    };
    const onError = (err) => {
        state.error = clipRedacted(err?.message ?? err, 200);
    };
    if (stderr) {
        state.attached = true;
        stderr.on('data', onData);
        stderr.on('end', onEnd);
        stderr.on('close', onEnd);
        stderr.on('error', onError);
    }
    return {
        snapshot() {
            try {
                // Flush complete lines (and any partial line) without ending the
                // decoder, so a late crash message can still arrive before stop().
                drainPending(true);
            } catch {
                /* best effort only */
            }
            return {
                attached: state.attached,
                reason: state.reason,
                error: state.error,
                bytesSeen: state.bytesSeen,
                lines: state.lines.slice(),
                droppedLines: state.droppedLines,
                endedAtMs: state.endedAtMs,
            };
        },
        stop() {
            if (!stderr) return;
            try {
                finish(true);
            } catch {
                /* best effort only */
            }
            try {
                stderr.removeListener('data', onData);
                stderr.removeListener('end', onEnd);
                stderr.removeListener('close', onEnd);
                stderr.removeListener('error', onError);
            } catch {
                /* best effort only */
            }
        },
    };
}

// Read the service worker controller and registrations from the page. This is the
// same state DevTools shows under Application -> Service Workers.
async function readServiceWorkerState(page) {
    return page.evaluate(async () => {
        const out = {
            supported: false,
            secureContext: false,
            controller: null,
            registrations: [],
            error: null,
        };
        try {
            out.secureContext = window.isSecureContext === true;
        } catch {
            /* best effort only */
        }
        const sw = navigator.serviceWorker;
        if (!sw) {
            out.error = 'navigator.serviceWorker is unavailable';
            return out;
        }
        out.supported = true;
        try {
            const controller = sw.controller;
            if (controller) {
                out.controller = { scriptURL: controller.scriptURL, state: controller.state };
            }
        } catch (err) {
            out.error = `controller read failed: ${err?.message ?? err}`;
        }
        try {
            const regs = await sw.getRegistrations();
            out.registrations = regs.map((reg) => {
                const worker = (w) => (w ? { scriptURL: w.scriptURL, state: w.state } : null);
                return {
                    scope: reg.scope,
                    updateViaCache: reg.updateViaCache,
                    installing: worker(reg.installing),
                    waiting: worker(reg.waiting),
                    active: worker(reg.active),
                };
            });
        } catch (err) {
            out.error = out.error
                ? `${out.error}; getRegistrations failed: ${err?.message ?? err}`
                : `getRegistrations failed: ${err?.message ?? err}`;
        }
        return out;
    });
}

function sanitizeServiceWorkerState(raw) {
    if (!raw || typeof raw !== 'object') {
        return { supported: false, secureContext: false, controller: null, registrations: [], error: 'no state was read' };
    }
    const worker = (w) => (w
        ? { scriptPath: diagnosticRequestPath(w.scriptURL), state: clipRedacted(w.state ?? 'unknown', 60) }
        : null);
    const registrations = Array.isArray(raw.registrations)
        ? raw.registrations.map((reg) => ({
            scopePath: diagnosticRequestPath(reg.scope),
            updateViaCache: clipRedacted(reg.updateViaCache ?? 'unknown', 40),
            installing: worker(reg.installing),
            waiting: worker(reg.waiting),
            active: worker(reg.active),
        }))
        : [];
    return {
        supported: raw.supported === true,
        secureContext: raw.secureContext === true,
        controller: raw.controller
            ? {
                scriptPath: diagnosticRequestPath(raw.controller.scriptURL),
                state: clipRedacted(raw.controller.state ?? 'unknown', 60),
            }
            : null,
        registrations,
        ...(raw.error ? { error: clipRedacted(raw.error, 400) } : {}),
    };
}

async function readServiceWorkerStateSafe(page) {
    try {
        const raw = await withDiagnosticTimeout(
            readServiceWorkerState(page),
            DIAGNOSTIC_STATE_TIMEOUT_MS,
            'reading service worker state'
        );
        return sanitizeServiceWorkerState(raw);
    } catch (err) {
        return {
            supported: null,
            secureContext: null,
            controller: null,
            registrations: [],
            readError: clipRedacted(err?.message ?? err, 300),
        };
    }
}

// Resource Timing is a secondary, passive signal for requests aborted before CDP
// Network.responseReceived arrived. A non-zero workerStart means a service worker
// controlled the fetch; transferSize 0 with responseStatus 200 is cache-storage.
async function readResourceTimingSafe(page) {
    try {
        const raw = await withDiagnosticTimeout(
            page.evaluate(() => {
                const entries = [];
                for (const entry of performance.getEntriesByType('resource')) {
                    try {
                        const parsed = new URL(entry.name);
                        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
                        entries.push({
                            pathname: parsed.pathname,
                            workerStart: entry.workerStart,
                            responseStatus: entry.responseStatus,
                            transferSize: entry.transferSize,
                            deliveryType: entry.deliveryType,
                        });
                    } catch {
                        /* ignore unparseable entry */
                    }
                }
                return entries;
            }),
            DIAGNOSTIC_TIMING_TIMEOUT_MS,
            'reading resource timing'
        );
        const byPath = new Map();
        for (const entry of Array.isArray(raw) ? raw : []) {
            if (!entry || typeof entry.pathname !== 'string') continue;
            const path = diagnosticRequestPath(`http://diagnostic.invalid${entry.pathname.startsWith('/') ? '' : '/'}${entry.pathname}`);
            if (byPath.has(path)) continue;
            byPath.set(path, {
                workerStartMs: Number.isFinite(entry.workerStart) ? Math.round(entry.workerStart * 10) / 10 : null,
                responseStatus: Number.isFinite(entry.responseStatus) ? entry.responseStatus : null,
                transferSize: Number.isFinite(entry.transferSize) ? entry.transferSize : null,
                deliveryType: entry.deliveryType ? clipRedacted(entry.deliveryType, 40) : null,
            });
        }
        return byPath;
    } catch {
        return null;
    }
}

/**
 * Listen from just before reload until the caller has finished reading the failed
 * page. Captures the existing console/page/request evidence plus:
 * - service worker controller/registration state before and after, and CDP
 *   ServiceWorker lifecycle/error events;
 * - every CDP Network request during the reload and each Network.loadingFailed
 *   with errorText, canceled, blockedReason and served-by-SW attribution;
 * - page/worker target crash events, target lifecycle, page close, browser
 *   disconnect and browser process exit, plus browser stderr (bounded, redacted);
 * - Resource Timing as a fallback for aborted requests that never got response
 *   headers.
 * Setup is best-effort: a diagnostic channel that cannot be attached is recorded
 * in the snapshot and never blocks or changes the reload.
 */
async function watchReload(page, startedAt) {
    const watchStartedAt = startedAt ?? Date.now();
    const entries = {
        consoleErrors: [],
        pageErrors: [],
        failedRequests: [],
        non2xxResponses: [],
        requestTimeline: [],
    };
    const dropped = {
        consoleErrors: 0,
        pageErrors: 0,
        failedRequests: 0,
        non2xxResponses: 0,
        requestTimeline: 0,
    };
    const trackedRequests = new WeakMap();
    const push = (list, entry) => {
        if (entries[list].length < DIAGNOSTIC_EVENT_LIMIT) entries[list].push(entry);
        else dropped[list]++;
    };
    const atMs = () => Date.now() - watchStartedAt;
    // Diagnostics must never change the behaviour they are observing.
    const guard = (handler) => (...args) => {
        try {
            handler(...args);
        } catch {
            /* best effort only */
        }
    };

    let browser = null;
    let browserProcess = null;
    let pageSession = null;
    let browserSession = null;
    let reloadAtMs = null;
    let targetDiscoveryEnabled = false;

    // ---- existing Puppeteer listeners: screens, JS errors, request timeline ----

    const onConsole = guard((msg) => {
        if (msg.type() !== 'error') return;
        push('consoleErrors', {
            atMs: atMs(),
            text: clipDiagnosticText(redactDiagnosticText(msg.text()), 1200),
        });
    });
    const onPageError = guard((err) => {
        push('pageErrors', {
            atMs: atMs(),
            name: err?.name ? clipDiagnosticText(redactDiagnosticText(err.name), 120) : undefined,
            message: clipDiagnosticText(redactDiagnosticText(err?.message ?? err), 1200),
            stack: err?.stack ? clipDiagnosticText(redactDiagnosticText(err.stack), 1600) : undefined,
        });
    });
    const onRequest = guard((request) => {
        const path = diagnosticRequestPath(request.url());
        let kind = null;
        if (request.isNavigationRequest() && request.frame?.() === page.mainFrame()) kind = 'document';
        else if (path.startsWith('/api/')) kind = 'api';
        else if (path === '/sw.js') kind = 'sw';
        if (!kind) return;
        if (entries.requestTimeline.length >= DIAGNOSTIC_REQUEST_TIMELINE_LIMIT) {
            dropped.requestTimeline++;
            return;
        }
        const entry = { atMs: atMs(), kind, path, method: request.method(), status: null };
        trackedRequests.set(request, entry);
        entries.requestTimeline.push(entry);
    });
    const onResponse = guard((response) => {
        const status = response.status();
        const tracked = trackedRequests.get(response.request());
        if (tracked) {
            tracked.status = status;
            tracked.responseAtMs = atMs();
        }
        if (status >= 200 && status < 300) return;
        push('non2xxResponses', {
            atMs: atMs(),
            path: diagnosticRequestPath(response.url()),
            status,
        });
    });
    const onRequestFailed = guard((request) => {
        const failure = request.failure?.();
        const tracked = trackedRequests.get(request);
        if (tracked) {
            tracked.failure = clipDiagnosticText(redactDiagnosticText(failure?.errorText || 'request failed'), 200);
            tracked.failedAtMs = atMs();
        }
        push('failedRequests', {
            atMs: atMs(),
            path: diagnosticRequestPath(request.url()),
            failure: clipDiagnosticText(redactDiagnosticText(failure?.errorText || 'request failed'), 200),
        });
    });

    page.on('console', onConsole);
    page.on('pageerror', onPageError);
    page.on('request', onRequest);
    page.on('response', onResponse);
    page.on('requestfailed', onRequestFailed);

    // ---- crash / close / disconnect capture (page, target, browser process) ----

    const crashDisconnect = {
        pageCrashEvents: [],
        pageClose: null,
        inspectorTargetCrashed: [],
        targetCrashes: [],
        targetLifecycle: [],
        droppedEvents: 0,
        droppedTargetEvents: 0,
        browserDisconnected: null,
        browserProcessExit: null,
        browserProcessError: null,
        cdpErrors: [],
    };

    const onPageCrash = guard((err) => {
        if (crashDisconnect.pageCrashEvents.length >= DIAGNOSTIC_EVENT_LIMIT) {
            crashDisconnect.droppedEvents++;
            return;
        }
        crashDisconnect.pageCrashEvents.push({
            atMs: atMs(),
            name: err?.name ? clipRedacted(err.name, 120) : undefined,
            message: clipRedacted(err?.message ?? err, 600),
            stack: err?.stack ? clipRedacted(err.stack, 1200) : undefined,
        });
    });
    const onPageClose = guard(() => {
        if (!crashDisconnect.pageClose) crashDisconnect.pageClose = { atMs: atMs() };
    });
    const onBrowserDisconnected = guard(() => {
        if (!crashDisconnect.browserDisconnected) crashDisconnect.browserDisconnected = { atMs: atMs() };
    });
    const onProcessExit = guard((code, signal) => {
        crashDisconnect.browserProcessExit = {
            atMs: atMs(),
            code: Number.isFinite(code) ? code : null,
            signal: typeof signal === 'string' ? signal : null,
        };
    });
    const onProcessError = guard((err) => {
        crashDisconnect.browserProcessError = { atMs: atMs(), message: clipRedacted(err?.message ?? err, 300) };
    });

    page.on('error', onPageCrash);
    page.on('close', onPageClose);
    try {
        browser = page.browser();
    } catch (err) {
        crashDisconnect.cdpErrors.push(`page.browser() failed: ${clipRedacted(err?.message ?? err, 300)}`);
    }
    if (browser) {
        try {
            browserProcess = browser.process?.() ?? null;
        } catch (err) {
            crashDisconnect.cdpErrors.push(`browser.process() failed: ${clipRedacted(err?.message ?? err, 300)}`);
        }
        if (browserProcess) {
            browserProcess.on('exit', onProcessExit);
            browserProcess.on('error', onProcessError);
        }
    }
    // The listener must be attached before the reload: browser.on('disconnected')
    // is emitted on disconnection, so registering it after the fact would miss it.
    if (browser) browser.on('disconnected', onBrowserDisconnected);

    const stderrCapture = createBrowserStderrCapture(page, watchStartedAt);

    // ---- CDP: ServiceWorker lifecycle + Network failures + target crashes ----

    const swCdp = {
        enabled: false,
        error: null,
        events: [],
        errors: [],
        droppedEvents: 0,
        latestRegistrations: new Map(),
        latestVersions: new Map(),
    };
    const networkCdp = {
        enabled: false,
        error: null,
        storedRequests: 0,
        droppedRequests: 0,
        droppedFailures: 0,
        requests: [],
        byId: new Map(),
        loadingFailed: [],
    };
    const targetMap = new Map();

    const onSwRegistrationUpdated = guard((params) => {
        const registrations = Array.isArray(params?.registrations)
            ? params.registrations.map((reg) => {
                const entry = {
                    registrationId: clipRedacted(reg.registrationId, 80),
                    scopePath: diagnosticRequestPath(reg.scopeURL),
                    isDeleted: reg.isDeleted === true,
                };
                swCdp.latestRegistrations.set(String(reg.registrationId ?? ''), entry);
                return entry;
            })
            : [];
        if (swCdp.events.length >= DIAGNOSTIC_SW_CDP_EVENT_LIMIT) {
            swCdp.droppedEvents++;
            return;
        }
        swCdp.events.push({ atMs: atMs(), type: 'workerRegistrationUpdated', registrations });
    });
    const onSwVersionUpdated = guard((params) => {
        const versions = Array.isArray(params?.versions)
            ? params.versions.map((version) => {
                const entry = {
                    versionId: clipRedacted(version.versionId, 80),
                    registrationId: clipRedacted(version.registrationId, 80),
                    scriptPath: diagnosticRequestPath(version.scriptURL),
                    runningStatus: clipRedacted(version.runningStatus ?? 'unknown', 40),
                    status: clipRedacted(version.status ?? 'unknown', 40),
                    controlledClients: Array.isArray(version.controlledClients) ? version.controlledClients.length : null,
                    targetId: version.targetId ? clipRedacted(version.targetId, 80) : null,
                };
                swCdp.latestVersions.set(String(version.versionId ?? ''), entry);
                return entry;
            })
            : [];
        if (swCdp.events.length >= DIAGNOSTIC_SW_CDP_EVENT_LIMIT) {
            swCdp.droppedEvents++;
            return;
        }
        swCdp.events.push({ atMs: atMs(), type: 'workerVersionUpdated', versions });
    });
    const onSwErrorReported = guard((params) => {
        const error = params?.errorMessage ?? {};
        const entry = {
            atMs: atMs(),
            type: 'workerErrorReported',
            registrationId: clipRedacted(error.registrationId, 80),
            versionId: clipRedacted(error.versionId, 80),
            errorMessage: clipRedacted(error.errorMessage, 1200),
            sourcePath: error.sourceURL ? diagnosticRequestPath(error.sourceURL) : null,
            lineNumber: Number.isFinite(error.lineNumber) ? error.lineNumber : null,
            columnNumber: Number.isFinite(error.columnNumber) ? error.columnNumber : null,
        };
        if (swCdp.errors.length >= DIAGNOSTIC_EVENT_LIMIT) {
            swCdp.droppedEvents++;
            return;
        }
        swCdp.errors.push(entry);
    });
    const onInspectorTargetCrashed = guard(() => {
        if (crashDisconnect.inspectorTargetCrashed.length >= DIAGNOSTIC_EVENT_LIMIT) {
            crashDisconnect.droppedEvents++;
            return;
        }
        crashDisconnect.inspectorTargetCrashed.push({ atMs: atMs() });
    });

    const onNetworkRequestWillBeSent = guard((params) => {
        const requestId = params?.requestId;
        const request = params?.request;
        if (!requestId || !request) return;
        const record = {
            index: networkCdp.storedRequests + 1,
            atMs: atMs(),
            path: diagnosticRequestPath(request.url),
            method: clipRedacted(request.method ?? 'GET', 16),
            resourceType: clipRedacted(params?.type ?? 'Other', 40),
            status: null,
            responseAtMs: null,
            completedAtMs: null,
            servedBySW: null,
            servedBySWEvidence: 'unknown: no Network.responseReceived',
            fromDiskCache: null,
            serviceWorkerResponseSource: null,
            loadingFailed: null,
        };
        if (networkCdp.storedRequests >= DIAGNOSTIC_STARTUP_REQUEST_LIMIT) {
            networkCdp.droppedRequests++;
            networkCdp.byId.set(requestId, { ...record, index: null, stored: false });
            return;
        }
        networkCdp.storedRequests++;
        networkCdp.requests.push(record);
        networkCdp.byId.set(requestId, record);
    });
    const onNetworkResponseReceived = guard((params) => {
        const record = networkCdp.byId.get(params?.requestId);
        const response = params?.response;
        if (!record || !response) return;
        if (typeof response.url === 'string' && response.url) record.path = diagnosticRequestPath(response.url);
        record.status = Number.isFinite(response.status) ? response.status : null;
        record.responseAtMs = atMs();
        if (typeof response.fromServiceWorker === 'boolean') {
            record.servedBySW = response.fromServiceWorker;
            record.servedBySWEvidence = 'Network.responseReceived.fromServiceWorker';
        } else {
            record.servedBySW = null;
            record.servedBySWEvidence = 'unknown: response had no fromServiceWorker flag';
        }
        record.fromDiskCache = typeof response.fromDiskCache === 'boolean' ? response.fromDiskCache : null;
        record.serviceWorkerResponseSource = response.serviceWorkerResponseSource
            ? clipRedacted(response.serviceWorkerResponseSource, 60)
            : null;
    });
    const onNetworkLoadingFinished = guard((params) => {
        const record = networkCdp.byId.get(params?.requestId);
        if (record) record.completedAtMs = atMs();
    });
    const onNetworkLoadingFailed = guard((params) => {
        const record = networkCdp.byId.get(params?.requestId) ?? null;
        const failure = {
            atMs: atMs(),
            path: record?.path ?? '[unknown-request]',
            resourceType: record?.resourceType ?? clipRedacted(params?.type ?? 'Other', 40),
            method: record?.method ?? null,
            requestIndex: record?.index ?? null,
            requestAtMs: record?.atMs ?? null,
            errorText: clipRedacted(params?.errorText || 'loading failed', 200),
            canceled: params?.canceled === true,
            blockedReason: params?.blockedReason ? clipRedacted(params.blockedReason, 80) : null,
            servedBySW: record ? record.servedBySW : null,
            servedBySWEvidence: record ? record.servedBySWEvidence : 'unknown: no matching Network.requestWillBeSent',
            responseStatus: record?.status ?? null,
            responseAtMs: record?.responseAtMs ?? null,
            serviceWorkerResponseSource: record?.serviceWorkerResponseSource ?? null,
            fromDiskCache: record?.fromDiskCache ?? null,
            resourceTiming: null,
            swControlledAtFetch: null,
        };
        if (networkCdp.loadingFailed.length >= DIAGNOSTIC_LOADING_FAILED_LIMIT) {
            networkCdp.droppedFailures++;
        } else {
            networkCdp.loadingFailed.push(failure);
        }
        if (record) {
            record.loadingFailed = {
                atMs: failure.atMs,
                errorText: failure.errorText,
                canceled: failure.canceled,
                blockedReason: failure.blockedReason,
            };
        }
    });

    const targetTypeOf = (info) => clipRedacted(info?.type ?? 'unknown', 40);
    const recordTargetLifecycle = (event, info = {}, extra = {}) => {
        const targetType = info.targetType ?? targetTypeOf(info);
        if (!DIAGNOSTIC_TARGET_TYPES.has(targetType)) return;
        if (crashDisconnect.targetLifecycle.length >= DIAGNOSTIC_TARGET_EVENT_LIMIT) {
            crashDisconnect.droppedTargetEvents++;
            return;
        }
        crashDisconnect.targetLifecycle.push({
            atMs: atMs(),
            event,
            targetType,
            targetPath: info.targetPath !== undefined ? info.targetPath : diagnosticTargetPath(info.url),
            ...(info.targetId ? { targetId: clipRedacted(info.targetId, 80) } : {}),
            ...extra,
        });
    };
    const onTargetCreated = guard((params) => {
        const info = params?.targetInfo;
        if (!info) return;
        const targetType = targetTypeOf(info);
        const targetPath = diagnosticTargetPath(info.url);
        targetMap.set(String(info.targetId ?? ''), { targetType, targetPath });
        recordTargetLifecycle('created', { targetId: String(info.targetId ?? ''), targetType, targetPath });
    });
    const onTargetInfoChanged = guard((params) => {
        const info = params?.targetInfo;
        if (!info) return;
        const id = String(info.targetId ?? '');
        const targetType = targetTypeOf(info);
        const targetPath = diagnosticTargetPath(info.url);
        const previous = targetMap.get(id);
        targetMap.set(id, { targetType, targetPath });
        if (!previous || previous.targetType !== targetType || previous.targetPath !== targetPath) {
            recordTargetLifecycle('infoChanged', { targetId: id, targetType, targetPath });
        }
    });
    const onTargetDestroyed = guard((params) => {
        const id = String(params?.targetId ?? '');
        const known = targetMap.get(id) ?? null;
        targetMap.delete(id);
        if (!known) return;
        recordTargetLifecycle('destroyed', { targetId: id, targetType: known.targetType, targetPath: known.targetPath });
    });
    const onTargetCrashed = guard((params) => {
        const id = String(params?.targetId ?? '');
        const known = targetMap.get(id) ?? null;
        if (crashDisconnect.targetCrashes.length >= DIAGNOSTIC_EVENT_LIMIT) {
            crashDisconnect.droppedEvents++;
            return;
        }
        crashDisconnect.targetCrashes.push({
            atMs: atMs(),
            targetId: id ? clipRedacted(id, 80) : null,
            targetType: known?.targetType ?? 'unknown',
            targetPath: known?.targetPath ?? null,
            status: params?.status !== undefined ? clipRedacted(params.status, 120) : null,
            errorCode: Number.isFinite(params?.errorCode) ? params.errorCode : null,
        });
    });

    try {
        pageSession = await withDiagnosticTimeout(
            page.createCDPSession(),
            DIAGNOSTIC_CDP_SETUP_TIMEOUT_MS,
            'creating page CDP session'
        );
        pageSession.on('Network.requestWillBeSent', onNetworkRequestWillBeSent);
        pageSession.on('Network.responseReceived', onNetworkResponseReceived);
        pageSession.on('Network.loadingFinished', onNetworkLoadingFinished);
        pageSession.on('Network.loadingFailed', onNetworkLoadingFailed);
        pageSession.on('ServiceWorker.workerRegistrationUpdated', onSwRegistrationUpdated);
        pageSession.on('ServiceWorker.workerVersionUpdated', onSwVersionUpdated);
        pageSession.on('ServiceWorker.workerErrorReported', onSwErrorReported);
        pageSession.on('Inspector.targetCrashed', onInspectorTargetCrashed);
        const enableResults = await Promise.allSettled([
            withDiagnosticTimeout(pageSession.send('Network.enable'), DIAGNOSTIC_CDP_SETUP_TIMEOUT_MS, 'CDP Network.enable'),
            withDiagnosticTimeout(pageSession.send('ServiceWorker.enable'), DIAGNOSTIC_CDP_SETUP_TIMEOUT_MS, 'CDP ServiceWorker.enable'),
            withDiagnosticTimeout(pageSession.send('Inspector.enable'), DIAGNOSTIC_CDP_SETUP_TIMEOUT_MS, 'CDP Inspector.enable'),
        ]);
        const enableNames = ['Network.enable', 'ServiceWorker.enable', 'Inspector.enable'];
        enableResults.forEach((result, index) => {
            if (result.status === 'fulfilled') {
                if (enableNames[index] === 'Network.enable') networkCdp.enabled = true;
                if (enableNames[index] === 'ServiceWorker.enable') swCdp.enabled = true;
                return;
            }
            const message = `CDP ${enableNames[index]} failed: ${clipRedacted(result.reason?.message ?? result.reason, 300)}`;
            crashDisconnect.cdpErrors.push(message);
            if (enableNames[index] === 'Network.enable') networkCdp.error = message;
            if (enableNames[index] === 'ServiceWorker.enable') swCdp.error = message;
        });
    } catch (err) {
        const message = `CDP page session setup failed: ${clipRedacted(err?.message ?? err, 300)}`;
        crashDisconnect.cdpErrors.push(message);
        networkCdp.error = message;
        swCdp.error = message;
    }

    try {
        if (!browser) throw new Error('browser is unavailable');
        const browserTarget = browser.target?.();
        if (!browserTarget || typeof browserTarget.createCDPSession !== 'function') {
            throw new Error('browser target does not expose createCDPSession()');
        }
        browserSession = await withDiagnosticTimeout(
            browserTarget.createCDPSession(),
            DIAGNOSTIC_CDP_SETUP_TIMEOUT_MS,
            'creating browser CDP session'
        );
        browserSession.on('Target.targetCreated', onTargetCreated);
        browserSession.on('Target.targetInfoChanged', onTargetInfoChanged);
        browserSession.on('Target.targetDestroyed', onTargetDestroyed);
        browserSession.on('Target.targetCrashed', onTargetCrashed);
        await withDiagnosticTimeout(
            browserSession.send('Target.setDiscoverTargets', { discover: true }),
            DIAGNOSTIC_CDP_SETUP_TIMEOUT_MS,
            'CDP Target.setDiscoverTargets'
        );
        targetDiscoveryEnabled = true;
    } catch (err) {
        crashDisconnect.cdpErrors.push(`CDP target discovery setup failed: ${clipRedacted(err?.message ?? err, 300)}`);
    }

    // Snapshot the controller/registration state before reloading, so the failure
    // report can compare "controlled by an active worker" against "SW is gone".
    const initialServiceWorker = await readServiceWorkerStateSafe(page);

    return {
        markReloadStart() {
            reloadAtMs = atMs();
        },
        snapshot() {
            let browserConnected = null;
            try {
                if (browser) {
                    if (typeof browser.connected === 'boolean') browserConnected = browser.connected;
                    else if (typeof browser.isConnected === 'function') browserConnected = browser.isConnected();
                }
            } catch {
                browserConnected = null;
            }
            let browserProcessExit = crashDisconnect.browserProcessExit;
            const exitCode = typeof browserProcess?.exitCode === 'number' ? browserProcess.exitCode : null;
            const signalCode = typeof browserProcess?.signalCode === 'string' ? browserProcess.signalCode : null;
            if (!browserProcessExit && browserProcess && (exitCode !== null || signalCode !== null)) {
                browserProcessExit = {
                    atMs: null,
                    code: exitCode,
                    signal: signalCode,
                    observedAtSnapshot: true,
                };
            }
            return {
                consoleErrors: entries.consoleErrors,
                pageErrors: entries.pageErrors,
                failedRequests: entries.failedRequests,
                non2xxResponses: entries.non2xxResponses,
                requestTimeline: entries.requestTimeline,
                dropped,
                reloadAtMs,
                serviceWorkerInitial: initialServiceWorker,
                serviceWorkerCdp: {
                    enabled: swCdp.enabled,
                    error: swCdp.error,
                    events: swCdp.events,
                    errors: swCdp.errors,
                    latestRegistrations: [...swCdp.latestRegistrations.values()],
                    latestVersions: [...swCdp.latestVersions.values()],
                    droppedEvents: swCdp.droppedEvents,
                },
                startupRequests: networkCdp.requests,
                loadingFailed: networkCdp.loadingFailed,
                networkCapture: {
                    enabled: networkCdp.enabled,
                    error: networkCdp.error,
                    storedRequests: networkCdp.storedRequests,
                    totalRequests: networkCdp.storedRequests + networkCdp.droppedRequests,
                    droppedRequests: networkCdp.droppedRequests,
                    droppedFailures: networkCdp.droppedFailures,
                },
                crashDisconnect: {
                    pageCrashEvents: crashDisconnect.pageCrashEvents,
                    pageClose: crashDisconnect.pageClose,
                    inspectorTargetCrashed: crashDisconnect.inspectorTargetCrashed,
                    targetCrashes: crashDisconnect.targetCrashes,
                    targetLifecycle: crashDisconnect.targetLifecycle,
                    targetDiscoveryEnabled,
                    droppedEvents: crashDisconnect.droppedEvents,
                    droppedTargetEvents: crashDisconnect.droppedTargetEvents,
                    browserDisconnected: crashDisconnect.browserDisconnected,
                    browserProcessExit,
                    browserProcessError: crashDisconnect.browserProcessError,
                    browserConnectedAtSnapshot: browserConnected,
                    cdpErrors: crashDisconnect.cdpErrors,
                },
                browserStderr: stderrCapture.snapshot(),
            };
        },
        async stop() {
            page.off('console', onConsole);
            page.off('pageerror', onPageError);
            page.off('request', onRequest);
            page.off('response', onResponse);
            page.off('requestfailed', onRequestFailed);
            page.off('error', onPageCrash);
            page.off('close', onPageClose);
            if (browser) {
                try {
                    browser.removeListener('disconnected', onBrowserDisconnected);
                } catch {
                    /* best effort only */
                }
            }
            if (browserProcess) {
                try {
                    browserProcess.removeListener('exit', onProcessExit);
                    browserProcess.removeListener('error', onProcessError);
                } catch {
                    /* best effort only */
                }
            }
            stderrCapture.stop();
            if (pageSession) {
                try {
                    await withDiagnosticTimeout(pageSession.detach(), 2000, 'detaching page CDP session');
                } catch {
                    /* the page or browser may already be gone */
                }
            }
            if (browserSession) {
                try {
                    await withDiagnosticTimeout(browserSession.detach(), 2000, 'detaching browser CDP session');
                } catch {
                    /* the browser may already be gone */
                }
            }
        },
    };
}

/** What a person would see on the page right now, plus whether a token is stored. */
async function readVisibleReloadState(page) {
    return page.evaluate(() => {
        const isVisible = (el) => {
            if (!el) return false;
            if (el.hidden) return false;
            const style = window.getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
            return el.getClientRects().length > 0;
        };
        const app = document.getElementById('app');
        const loginWrap = document.getElementById('login-wrap');
        const unlockVisible = isVisible(document.getElementById('unlock-password')) || isVisible(document.getElementById('unlock-form'));
        const loginVisible = isVisible(document.getElementById('auth-username')) || isVisible(document.getElementById('auth-form'));
        const remoteErrorVisible = isVisible(document.getElementById('remote-error-screen'));
        const appVisible = isVisible(app);
        const screen = unlockVisible ? 'unlock' : loginVisible ? 'login' : 'other';
        const screenDetail = unlockVisible
            ? 'unlock'
            : loginVisible
                ? 'login'
                : appVisible
                    ? 'app'
                    : remoteErrorVisible
                        ? 'remote-error'
                        : 'blank-or-loading';

        let tokenPresent = false;
        try {
            for (let i = 0; i < localStorage.length; i++) {
                const key = localStorage.key(i);
                if (key === 'token' || (key && key.startsWith('token::'))) {
                    if (localStorage.getItem(key)) tokenPresent = true;
                }
            }
        } catch {
            tokenPresent = false;
        }

        return {
            url: window.location.href,
            readyState: document.readyState,
            screen,
            screenDetail,
            screenFlags: {
                unlockVisible,
                loginVisible,
                appVisible,
                loginWrapVisible: isVisible(loginWrap),
                remoteErrorVisible,
            },
            bodyText: document.body ? document.body.innerText : '',
            tokenPresent,
        };
    });
}

async function collectReloadDiagnostics(page, snapshot, phases, stage, cause, serverLogOffset, startedAt) {
    let pageUrl;
    let pageClosed = false;
    try {
        pageUrl = page.url();
        pageClosed = typeof page.isClosed === 'function' ? page.isClosed() : false;
    } catch {
        /* the page is gone; report what we have */
    }
    const crashDisconnect = snapshot.crashDisconnect ?? {};
    const pageGoneBecauseOfCrashOrDisconnect =
        pageClosed ||
        crashDisconnect.pageClose ||
        crashDisconnect.browserDisconnected ||
        crashDisconnect.browserProcessExit ||
        crashDisconnect.browserProcessError ||
        (Array.isArray(crashDisconnect.pageCrashEvents) && crashDisconnect.pageCrashEvents.length > 0) ||
        (Array.isArray(crashDisconnect.inspectorTargetCrashed) && crashDisconnect.inspectorTargetCrashed.length > 0) ||
        (Array.isArray(crashDisconnect.targetCrashes) && crashDisconnect.targetCrashes.length > 0);
    let state;
    let stateTimer;
    if (pageGoneBecauseOfCrashOrDisconnect) {
        state = {
            url: pageUrl,
            readError: 'skipped: the page crashed, closed, or the browser disconnected',
        };
    } else {
        try {
            const timeout = new Promise((_, reject) => {
                stateTimer = setTimeout(() => reject(new Error('reading page state timed out')), 10000);
            });
            state = await Promise.race([readVisibleReloadState(page), timeout]);
        } catch (err) {
            state = {
                url: pageUrl,
                readError: clipDiagnosticText(redactDiagnosticText(err?.message ?? err), 300),
            };
        } finally {
            clearTimeout(stateTimer);
        }
    }
    let serverLogTail;
    try {
        const fullLog = server?.logs?.() || '';
        serverLogTail = fullLog
            .slice(serverLogOffset || 0)
            .split('\n')
            .filter(Boolean)
            .slice(-DIAGNOSTIC_SERVER_LOG_LIMIT)
            .map((line) => clipDiagnosticText(redactDiagnosticText(line), 300));
    } catch (err) {
        serverLogTail = [`could not read server log: ${clipDiagnosticText(redactDiagnosticText(err?.message ?? err), 200)}`];
    }
    // Capture the service worker state as it stands now (or the read error if the
    // page/target is already gone), and use Resource Timing as a fallback signal
    // for requests aborted before CDP Network.responseReceived arrived.
    const finalServiceWorker = pageGoneBecauseOfCrashOrDisconnect
        ? {
            supported: null,
            secureContext: null,
            controller: null,
            registrations: [],
            readError: 'skipped: the page crashed, closed, or the browser disconnected',
        }
        : await readServiceWorkerStateSafe(page);
    let timingByPath = null;
    if (!pageGoneBecauseOfCrashOrDisconnect && Array.isArray(snapshot.loadingFailed) && snapshot.loadingFailed.length > 0) {
        timingByPath = await readResourceTimingSafe(page);
        if (timingByPath) {
            for (const failure of snapshot.loadingFailed) {
                const timing = timingByPath.get(failure.path) || null;
                failure.resourceTiming = timing;
                failure.swControlledAtFetch = timing ? timing.workerStartMs > 0 : null;
                if (timing && failure.servedBySW === null) {
                    failure.servedBySWEvidence = `${failure.servedBySWEvidence}; resourceTiming.workerStartMs=${timing.workerStartMs} (${failure.swControlledAtFetch ? 'SW controlled the fetch' : 'no SW started'})`;
                }
            }
        }
    }
    return {
        stage,
        elapsedMs: Date.now() - startedAt,
        phases,
        reloadAtMs: snapshot.reloadAtMs ?? null,
        cause: clipDiagnosticText(redactDiagnosticText(cause?.message ?? cause), 500),
        url: state.url ? redactDiagnosticText(state.url) : (pageUrl ? redactDiagnosticText(pageUrl) : undefined),
        pageClosed,
        screen: state.screen,
        screenDetail: state.screenDetail,
        readyState: state.readyState,
        screenFlags: state.screenFlags,
        tokenPresent: state.tokenPresent === true,
        bodyText: state.bodyText === undefined ? undefined : clipDiagnosticText(redactDiagnosticText(state.bodyText)),
        readError: state.readError,
        consoleErrors: snapshot.consoleErrors,
        pageErrors: snapshot.pageErrors,
        failedRequests: snapshot.failedRequests,
        non2xxResponses: snapshot.non2xxResponses,
        requestTimeline: snapshot.requestTimeline,
        dropped: snapshot.dropped,
        serverLogTail,
        serviceWorker: {
            initial: snapshot.serviceWorkerInitial ?? null,
            final: finalServiceWorker,
            cdp: snapshot.serviceWorkerCdp ?? null,
        },
        crashDisconnect: snapshot.crashDisconnect ?? null,
        browserStderr: snapshot.browserStderr ?? null,
        startupRequests: snapshot.startupRequests ?? [],
        loadingFailed: snapshot.loadingFailed ?? [],
        networkCapture: snapshot.networkCapture ?? null,
    };
}

/** Reload and unlock through the app's own screen. */
async function reloadUser(page) {
    const startedAt = Date.now();
    const serverLogOffset = server?.logs ? server.logs().length : 0;
    const capture = await watchReload(page, startedAt);
    const phases = {};
    let stage = 'starting reload';
    try {
        stage = 'page.reload';
        const reloadStartedAt = Date.now();
        phases.setupMs = reloadStartedAt - startedAt;
        capture.markReloadStart();
        await page.reload({ waitUntil: 'domcontentloaded' });
        phases.reloadMs = Date.now() - reloadStartedAt;

        stage = 'waiting for #unlock-password';
        let unlockWaitError;
        const locked = await page.waitForSelector('#unlock-password', { timeout: 20000 }).then(
            () => true,
            (error) => {
                unlockWaitError = clipDiagnosticText(redactDiagnosticText(error?.message ?? error), 300);
                return false;
            }
        );
        phases.unlockFound = locked;
        phases.unlockWaitMs = Date.now() - startedAt;
        if (unlockWaitError) phases.unlockWaitError = unlockWaitError;
        if (locked) {
            stage = 'typing unlock password';
            await page.type('#unlock-password', PASSWORD);
            stage = 'clicking unlock';
            await page.evaluate(() => {
                const btn = [...document.querySelectorAll('button')]
                    .find((b) => b.classList.contains('btn-primary') && /unlock/i.test(b.textContent || ''));
                if (!btn) throw new Error('the unlock button is not on the page');
                btn.click();
            });
            phases.unlockSubmitMs = Date.now() - startedAt;
        }

        stage = 'waiting for .nav-link[data-view="messages"]';
        await page.waitForSelector('.nav-link[data-view="messages"]', { timeout: 60000 });
        phases.messagesNavMs = Date.now() - startedAt;

        stage = 'waiting for identity to be unlocked again';
        await pollUntil(
            () => page.evaluate(async () => !!(await import('/js/crypto/identity-service.js')).getCurrentIdentity()),
            { timeout: 30000, what: 'the identity to be unlocked again' }
        );
        phases.identityMs = Date.now() - startedAt;
    } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        if (!err.reloadDiagnostics) {
            try {
                const diagnostics = await collectReloadDiagnostics(page, capture.snapshot(), phases, stage, err, serverLogOffset, startedAt);
                err.reloadDiagnostics = diagnostics;
                err.message = `${err.message}\n[reload-diagnostics] ${JSON.stringify(diagnostics)}`;
                console.error(`[reload-diagnostics] stage=${stage} ${JSON.stringify(diagnostics)}`);
            } catch (diagnosticError) {
                const detail = clipDiagnosticText(redactDiagnosticText(diagnosticError?.message ?? diagnosticError), 500);
                err.message = `${err.message}\n[reload-diagnostics] collection failed: ${detail}`;
                console.error(`[reload-diagnostics] stage=${stage} collection failed: ${detail}`);
            }
        }
        throw err;
    } finally {
        try {
            await capture.stop();
        } catch {
            /* diagnostics cleanup must never mask the test result */
        }
    }
}

/** The device forgets this contact: pin, everything it had seen open, and the row cache. */
const forgetPeer = (page, peerId) => page.evaluate(async (id) => {
    const { getPeerTrustContext } = await import('/js/crypto/keys/peer-key-gate.js');
    const { clearPeerPin } = await import('/js/crypto/keys/peer-trust.js');
    await clearPeerPin(id, await getPeerTrustContext());
}, peerId);

const rowsInThread = (page) => page.evaluate(() =>
    [...document.querySelectorAll('#dm-messages .chat-msg')].map((el) => ({
        id: Number(el.dataset.msgId),
        bubble: el.querySelector('.chat-bubble')?.textContent.trim() ?? '',
        marked: !!el.querySelector('.dm-not-encrypted'),
        quote: el.querySelector('.reply-quote-text')?.textContent.trim() ?? null,
        attachment: !!el.querySelector('.chat-attachment, .chat-attachment-image, .chat-attachment-image-wrap'),
    })));

const pageHtml = (page) => page.evaluate(() => document.documentElement.outerHTML);

async function assertNowhere(page, secret, label) {
    const html = await pageHtml(page);
    assert.ok(!html.includes(secret), `${label}: the forged text reached the page`);
}

const conversationPreview = (page, peerId) => page.evaluate((id) =>
    document.querySelector(`.dm-conv[data-peer="${id}"] .dm-conv-preview`)?.textContent.trim() ?? null, peerId);

/** Send one message through the real composer and wait for the composer's own "sent". */
async function sendOnce(page, text) {
    await page.type('#dm-input', text);
    await sendComposerMessage(page);
}

const threadShows = (page, text, what) => pollUntil(
    async () => (await rowsInThread(page)).some((r) => r.bubble === text),
    { what, describe: async () => JSON.stringify(await rowsInThread(page)) }
);

/** The row a hostile server would hand out: anything it likes, in the normal shape. */
const plant = ({ from, to, content, id = null, createdAt = null, replyToId = null, attachment = false }) => withDb((db) => {
    const when = createdAt ?? new Date().toISOString();
    const columns = ['sender_id', 'recipient_id', 'content', 'created_at', 'reply_to_id'];
    const values = [from, to, content, when, replyToId];

    if (id !== null) {
        columns.push('id');
        values.push(id);
    }

    if (attachment) {
        columns.push('attachment_path', 'attachment_name', 'attachment_size', 'attachment_mime', 'is_voice_message');
        values.push('forged-file.pdf', 'FORGED-invoice.pdf', 10, 'application/pdf', 0);
    }

    const info = db.prepare(
        `INSERT INTO direct_messages (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
    ).run(...values);

    return Number(info.lastInsertRowid);
});

/** A socket delivery, as core/socket.js makes it, of a row the page has not seen. */
const deliverLive = (page, row) => page.evaluate(async (message) => {
    const { addDmMessage } = await import('/js/chat/dm.js');
    await addDmMessage(message);
}, row);

/** What /api/dm/messages/:peer/recent says, to build a row in the server's own shape. */
const recentRows = (page, peerId) => page.evaluate(async (id) => {
    const { api } = await import('/js/core/api.js');
    return api(`/api/dm/messages/${id}/recent`);
}, peerId);

function liveRow({ id, from, to, username, content, extra = {} }) {
    return {
        id,
        sender_id: from,
        recipient_id: to,
        sender_username: username,
        content,
        timestamp: new Date().toISOString(),
        created_at: new Date().toISOString(),
        reply_to_id: null,
        reply_to: null,
        has_attachment: false,
        is_voice_message: false,
        attachment_meta: null,
        reactions: [],
        ...extra,
    };
}

before(async () => {
    workDir = tmpDir();
    dbPath = path.join(workDir, 'wire.db');

    server = await startRealServer({
        work: workDir,
        extraEnv: { DB_PATH: dbPath, LOADTEST_DISABLE_RATE_LIMITS: 'true' },
    });

    await registerUser(server.origin, AN);
    await registerUser(server.origin, BN);
    const a = await newUserPage();
    const b = await newUserPage();
    await loginUi(a.page, server.origin, AN);
    await loginUi(b.page, server.origin, BN);
    const ids = await Promise.all([
        a.page.evaluate(async () => (await import('/js/core/auth.js')).getCurrentUser().id),
        b.page.evaluate(async () => (await import('/js/core/auth.js')).getCurrentUser().id),
    ]);
    PAIR = { a, b, aid: ids[0], bid: ids[1] };
});

after(async () => {
    await closeUserBrowsers();
    if (server) await server.stop();
    cleanupTmp();
});

/** No rows, nothing remembered, both threads open. */
async function freshPair() {
    withDb((db) => db.prepare('DELETE FROM direct_messages').run());
    await forgetPeer(PAIR.a.page, PAIR.bid);
    await forgetPeer(PAIR.b.page, PAIR.aid);
    await reloadUser(PAIR.a.page);
    await reloadUser(PAIR.b.page);
    await openDmUi(PAIR.a.page, PAIR.bid, BN);
    await openDmUi(PAIR.b.page, PAIR.aid, AN);
    return PAIR;
}

/** Alice and Bob really talk, so Bob's device has seen a row open. */
async function encryptedHistory(pair, text = 'real-message-from-alice') {
    await sendOnce(pair.a.page, text);
    await threadShows(pair.b.page, text, 'bob to read alice');
    const [row] = await recentRows(pair.b.page, pair.aid);
    return row;
}

async function reopenBob(pair) {
    await reloadUser(pair.b.page);
    await openDmUi(pair.b.page, pair.aid, AN);
}

// ---------------------------------------------------------------- forged rows

test('a. a forged row on a contact with encrypted history: hidden in the thread and the list', { timeout: 240000 }, async () => {
    const pair = await freshPair();
    await encryptedHistory(pair);

    const forged = plant({ from: pair.aid, to: pair.bid, content: FORGED });

    await reopenBob(pair);
    await threadShows(pair.b.page, HIDDEN, 'the forged row to be hidden');

    const rows = await rowsInThread(pair.b.page);
    assert.deepEqual(
        rows.find((r) => r.id === forged),
        { id: forged, bubble: HIDDEN, marked: false, quote: null, attachment: false }
    );
    assert.ok(rows.some((r) => r.bubble === 'real-message-from-alice'), 'control: the real message still opens');

    await pollUntil(
        async () => (await conversationPreview(pair.b.page, pair.aid)) === HIDDEN,
        { what: 'the list preview to be hidden', describe: async () => conversationPreview(pair.b.page, pair.aid) }
    );
    await assertNowhere(pair.b.page, FORGED, 'history');

    // A device with no memory of this contact, on the first page it ever loads. Only
    // the real row in the same page can say the forged one is not history, so that row
    // has to have been opened by the time the forged one is judged.
    await forgetPeer(pair.b.page, pair.aid);
    await reopenBob(pair);
    await threadShows(pair.b.page, HIDDEN, 'the forged row to be hidden on a first load');
    await pollUntil(
        async () => (await conversationPreview(pair.b.page, pair.aid)) === HIDDEN,
        { what: 'the list preview to be hidden on a first load', describe: async () => conversationPreview(pair.b.page, pair.aid) }
    );
    await assertNowhere(pair.b.page, FORGED, 'first load');
});

test('b. the forged row claims an id older than everything and still sorts last: hidden', { timeout: 240000 }, async () => {
    const pair = await freshPair();
    await encryptedHistory(pair);

    // The server picks the id as well as the text. Sorted by time, it lands at the
    // bottom of the thread, under a real message, wearing the id of old history.
    const forged = plant({ from: pair.aid, to: pair.bid, content: FORGED, id: 1 });

    await reopenBob(pair);
    await threadShows(pair.b.page, HIDDEN, 'the forged row to be hidden');

    const rows = await rowsInThread(pair.b.page);
    assert.equal(rows[rows.length - 1].id, forged, 'the fixture must really put it after the real row');
    await assertNowhere(pair.b.page, FORGED, 'low id');

    // edited_at is the server's to set too. It must not take the real row out of the
    // rule, and it must not let the low id through.
    withDb((db) => db.prepare('UPDATE direct_messages SET edited_at = ? WHERE id != ?')
        .run(new Date().toISOString(), forged));

    await reopenBob(pair);
    await threadShows(pair.b.page, HIDDEN, 'the forged row to stay hidden');
    await assertNowhere(pair.b.page, FORGED, 'low id under a row marked edited');
});

test('b2. a forged row picked up when a cached thread catches up: hidden, whatever id it claims', { timeout: 240000 }, async () => {
    const pair = await freshPair();
    await encryptedHistory(pair);

    // Newer by time, so /since returns it, and alone in that page, so no sealed row
    // comes before it. Reopening a thread already in memory goes through that path.
    plant({ from: pair.aid, to: pair.bid, content: FORGED, id: 1 });

    await pair.b.page.click('.nav-link[data-view="settings"]');
    await openDmUi(pair.b.page, pair.aid, AN);
    await threadShows(pair.b.page, HIDDEN, 'the forged row to be hidden after catching up');
    await assertNowhere(pair.b.page, FORGED, 'catching up');
});

test('c. a forged row over the socket: hidden, whatever id it claims, and it announces nothing', { timeout: 240000 }, async () => {
    const pair = await freshPair();
    await encryptedHistory(pair);

    await pair.b.page.evaluate(async () => {
        window.__notified = [];
        window.Notification = class {
            constructor(title, options) { window.__notified.push({ title, options }); }
            static permission = 'granted';
            static requestPermission = async () => 'granted';
            close() {}
        };

        window.__rang = [];
        const { messageSoundManager } = await import('/js/notifications/message-sounds.js');
        messageSoundManager.playReceived = (id) => { window.__rang.push(id); };
    });

    for (const id of [900001, 1]) {
        await deliverLive(pair.b.page, liveRow({ id, from: pair.aid, to: pair.bid, username: AN, content: FORGED }));
    }

    const rows = await rowsInThread(pair.b.page);
    assert.deepEqual(
        rows.filter((r) => r.id === 900001 || r.id === 1).map((r) => [r.id, r.bubble, r.marked]),
        [[900001, HIDDEN, false], [1, HIDDEN, false]]
    );
    await assertNowhere(pair.b.page, FORGED, 'socket');
    assert.deepEqual(await pair.b.page.evaluate(() => window.__notified), [], 'a hidden row must not notify');
    assert.deepEqual(await pair.b.page.evaluate(() => window.__rang), [], 'a hidden row must not ring');

    // Control: the spy really is on the path a real message takes.
    await sendOnce(pair.a.page, 'real-after-the-forgeries');
    await threadShows(pair.b.page, 'real-after-the-forgeries', 'bob to read the real message');
    assert.equal((await pair.b.page.evaluate(() => window.__rang)).length, 1, 'a real message rings once');
});

test('d. a forged row is hidden for the sender too: a row claiming to be your own proves nothing', { timeout: 240000 }, async () => {
    const pair = await freshPair();
    await encryptedHistory(pair);

    plant({ from: pair.bid, to: pair.aid, content: FORGED });

    await reopenBob(pair);
    await threadShows(pair.b.page, HIDDEN, "the row claiming to be bob's own to be hidden");
    await assertNowhere(pair.b.page, FORGED, 'own row');
});

test('e. an edit that swaps a real message for plain text does not change what is on screen', { timeout: 240000 }, async () => {
    const pair = await freshPair();
    const real = await encryptedHistory(pair);

    await pair.b.page.evaluate(async (row) => {
        const { updateDmMessage } = await import('/js/chat/dm.js');
        await updateDmMessage(row);
    }, { ...real, content: FORGED, edited_at: new Date().toISOString() });

    const rows = await rowsInThread(pair.b.page);
    assert.equal(rows.find((r) => r.id === real.id).bubble, 'real-message-from-alice');
    await assertNowhere(pair.b.page, FORGED, 'socket edit');

    // The same edit written into the row, so the next load serves it as history.
    withDb((db) => db.prepare('UPDATE direct_messages SET content = ?, edited_at = ? WHERE id = ?')
        .run(FORGED, new Date().toISOString(), real.id));

    // One more real row so this device still has a line to judge it by, then a reload.
    await sendOnce(pair.a.page, 'second-real-message');
    await threadShows(pair.b.page, 'second-real-message', 'bob to read the second message');
    await reopenBob(pair);
    await threadShows(pair.b.page, 'second-real-message', 'bob to read it again after reload');
    await threadShows(pair.b.page, HIDDEN, 'the rewritten row to be hidden');
    await assertNowhere(pair.b.page, FORGED, 'stored edit');
});

test('f. a real reply whose quote the server rewrote: the reply stays, the forged quote does not', { timeout: 240000 }, async () => {
    const pair = await freshPair();

    await sendOnce(pair.b.page, 'bob-asks-a-question');
    await threadShows(pair.a.page, 'bob-asks-a-question', 'alice to read bob');
    const [parent] = await recentRows(pair.a.page, pair.bid);

    await pair.a.page.waitForFunction((pid) => {
        window.replyToDmMessage(pid);
        return !!document.querySelector('#dm-reply-preview.active .reply-preview-body');
    }, { timeout: 30000, polling: 200 }, parent.id);
    await sendOnce(pair.a.page, 'yes-i-agree');
    await threadShows(pair.b.page, 'yes-i-agree', 'bob to read the reply');

    // The reply is sealed and real. What it quotes is whatever the target row now says.
    withDb((db) => db.prepare('UPDATE direct_messages SET content = ? WHERE id = ?').run(FORGED, parent.id));

    await reopenBob(pair);
    await threadShows(pair.b.page, 'yes-i-agree', 'the real reply to still open');

    const rows = await rowsInThread(pair.b.page);
    assert.equal(rows.find((r) => r.bubble === 'yes-i-agree').quote, HIDDEN);
    assert.equal(rows.find((r) => r.id === parent.id).bubble, HIDDEN, 'and the rewritten row itself');
    await assertNowhere(pair.b.page, FORGED, 'quote');
});

test('g. a forged file with no sealed metadata: hidden, and it is never fetched', { timeout: 240000 }, async () => {
    const pair = await freshPair();
    await encryptedHistory(pair);

    const forged = plant({ from: pair.aid, to: pair.bid, content: '', attachment: true });

    const fetched = [];
    const onRequest = (request) => {
        if (request.url().includes(`/api/dm/attachments/${forged}`)) fetched.push(request.url());
    };
    pair.b.page.on('request', onRequest);

    try {
        await reopenBob(pair);
        await threadShows(pair.b.page, HIDDEN, 'the forged file to be hidden');

        const row = (await rowsInThread(pair.b.page)).find((r) => r.id === forged);
        assert.deepEqual(row, { id: forged, bubble: HIDDEN, marked: false, quote: null, attachment: false });
        await assertNowhere(pair.b.page, 'FORGED-invoice', 'forged file');
        assert.deepEqual(fetched, [], 'the file must not be requested');
    } finally {
        pair.b.page.off('request', onRequest);
    }
});

test('h. a real sealed caption with a file of the server\'s own bolted on: hidden', { timeout: 240000 }, async () => {
    const pair = await freshPair();
    const real = await encryptedHistory(pair);
    await sendOnce(pair.a.page, 'second-real-message');
    await threadShows(pair.b.page, 'second-real-message', 'bob to read the second message');

    withDb((db) => db.prepare(
        "UPDATE direct_messages SET attachment_path = 'forged-file.pdf', attachment_name = 'FORGED-invoice.pdf', attachment_size = 10, attachment_mime = 'application/pdf', is_voice_message = 0 WHERE id = (SELECT MAX(id) FROM direct_messages)"
    ).run());

    await reopenBob(pair);
    await threadShows(pair.b.page, HIDDEN, 'the row with a forged file to be hidden');

    assert.equal((await rowsInThread(pair.b.page)).find((r) => r.id === real.id).bubble, 'real-message-from-alice',
        'control: the untouched row still opens');
    await assertNowhere(pair.b.page, 'FORGED-invoice', 'bolted-on file');
});

// ---------------------------------------------------------------- real history

test('i. history from before encryption stays readable, marked, even on a joined row', { timeout: 240000 }, async () => {
    const pair = await freshPair();

    // Two old rows from one sender a moment apart, so the second joins the first and
    // its name and time are hidden. The mark must not be hidden with them.
    const old = new Date(Date.now() - 86400000);
    const first = plant({ from: pair.aid, to: pair.bid, content: 'old-plain-one', createdAt: old.toISOString() });
    const second = plant({ from: pair.aid, to: pair.bid, content: 'old-plain-two', createdAt: new Date(old.getTime() + 1000).toISOString() });
    const own = plant({ from: pair.bid, to: pair.aid, content: 'old-plain-mine', createdAt: new Date(old.getTime() + 2000).toISOString() });
    const file = plant({ from: pair.aid, to: pair.bid, content: '', createdAt: new Date(old.getTime() + 3000).toISOString(), attachment: true });

    await encryptedHistory(pair, 'first-encrypted-message');

    await reopenBob(pair);
    await threadShows(pair.b.page, 'first-encrypted-message', 'the real message to open');

    const rows = await rowsInThread(pair.b.page);
    assert.deepEqual(rows.find((r) => r.id === first), { id: first, bubble: 'old-plain-one', marked: true, quote: null, attachment: false });
    assert.deepEqual(rows.find((r) => r.id === second), { id: second, bubble: 'old-plain-two', marked: true, quote: null, attachment: false });
    assert.deepEqual(rows.find((r) => r.id === own), { id: own, bubble: 'old-plain-mine', marked: true, quote: null, attachment: false });
    assert.deepEqual(rows.find((r) => r.id === file), { id: file, bubble: '', marked: true, quote: null, attachment: true });
    assert.equal(rows.find((r) => r.bubble === 'first-encrypted-message').marked, false, 'a sealed row carries no mark');

    // What is on top at the mark's own position: a joined row hides its meta line, and
    // the first row of a short thread starts under the floating header.
    const onScreen = (id) => pair.b.page.evaluate((rowId) => {
        const row = document.querySelector(`.chat-msg[data-msg-id="${rowId}"]`);
        const mark = row.querySelector('.dm-not-encrypted');
        const box = mark.getBoundingClientRect();
        return {
            joined: row.classList.contains('chat-msg--joined-prev'),
            text: mark.textContent.trim(),
            onTop: mark.contains(document.elementFromPoint(box.left + 8, box.top + box.height / 2)),
        };
    }, id);

    assert.deepEqual(await onScreen(first), { joined: false, text: MARK, onTop: true });
    assert.deepEqual(await onScreen(second), { joined: true, text: MARK, onTop: true });

    // An old row's id passes as history, but an edit is always new: a plaintext one is
    // dropped however old the row it claims to change.
    const [served] = (await recentRows(pair.b.page, pair.aid)).filter((r) => r.id === first);
    await pair.b.page.evaluate(async (row) => {
        const { updateDmMessage } = await import('/js/chat/dm.js');
        await updateDmMessage(row);
    }, { ...served, content: FORGED, edited_at: new Date().toISOString() });

    assert.equal((await rowsInThread(pair.b.page)).find((r) => r.id === first).bubble, 'old-plain-one');
    await assertNowhere(pair.b.page, FORGED, 'an edit of an old row');
});

test('j. a contact this device has never seen a row open from: shown and marked, thread and list', { timeout: 240000 }, async () => {
    const pair = await freshPair();

    const planted = plant({ from: pair.aid, to: pair.bid, content: 'hello-no-encryption' });

    await reopenBob(pair);
    await threadShows(pair.b.page, 'hello-no-encryption', 'the row to be shown');

    assert.deepEqual(
        (await rowsInThread(pair.b.page)).find((r) => r.id === planted),
        { id: planted, bubble: 'hello-no-encryption', marked: true, quote: null, attachment: false }
    );
    await pollUntil(
        async () => (await conversationPreview(pair.b.page, pair.aid)) === 'Not encrypted: hello-no-encryption',
        { what: 'the list to mark it', describe: async () => conversationPreview(pair.b.page, pair.aid) }
    );

    // A row claiming its file already opened must not count as a row that opened.
    await deliverLive(pair.b.page, liveRow({ id: 900004, from: pair.aid, to: pair.bid, username: AN, content: '', extra: { attachment_e2ee: true } }));

    // A live one on the same contact is marked too. Nothing has opened yet.
    await deliverLive(pair.b.page, liveRow({ id: 900002, from: pair.aid, to: pair.bid, username: AN, content: 'live-no-encryption' }));
    assert.equal((await rowsInThread(pair.b.page)).find((r) => r.id === 900002).marked, true);

    // The first row that opens draws the line, and the next forged row is hidden.
    await encryptedHistory(pair, 'now-encrypted');
    await deliverLive(pair.b.page, liveRow({ id: 900003, from: pair.aid, to: pair.bid, username: AN, content: FORGED }));
    assert.equal((await rowsInThread(pair.b.page)).find((r) => r.id === 900003).bubble, HIDDEN);
    await assertNowhere(pair.b.page, FORGED, 'after the line was drawn');
});

test('k. the line survives a reload: the device remembers, it does not need the page to prove it again', { timeout: 240000 }, async () => {
    const pair = await freshPair();
    await encryptedHistory(pair);

    // Only the forged row is served after the reload. The real one is withheld, so the
    // page has nothing to prove the conversation was ever encrypted.
    withDb((db) => db.prepare('DELETE FROM direct_messages').run());
    plant({ from: pair.aid, to: pair.bid, content: FORGED });

    await reopenBob(pair);
    await threadShows(pair.b.page, HIDDEN, 'the forged row to be hidden');
    await assertNowhere(pair.b.page, FORGED, 'withheld history');
});

test('k2. the conversation list alone draws the line, before the thread is ever opened', { timeout: 240000 }, async () => {
    const pair = await freshPair();
    const real = await encryptedHistory(pair);

    await forgetPeer(pair.b.page, pair.aid);
    await reloadUser(pair.b.page);
    await pair.b.page.click('.nav-link[data-view="messages"]');

    const floor = () => pair.b.page.evaluate(async (peerId) => {
        const { getPeerTrustContext } = await import('/js/crypto/keys/peer-key-gate.js');
        const { getPeerPin } = await import('/js/crypto/keys/peer-trust.js');
        return (await getPeerPin(peerId, await getPeerTrustContext()))?.encryptedFloor ?? null;
    }, pair.aid);

    await pollUntil(
        async () => (await floor()) === real.id,
        { what: 'the list preview to record the row it opened', describe: async () => `floor=${await floor()}` }
    );
    assert.equal(await conversationPreview(pair.b.page, pair.aid), 'real-message-from-alice');
});

test('l. sealed rows are unaffected: send, read, reply, edit, list', { timeout: 240000 }, async () => {
    const pair = await freshPair();

    await sendOnce(pair.a.page, 'normal-one');
    await threadShows(pair.b.page, 'normal-one', 'bob to read normal-one');
    await sendOnce(pair.b.page, 'normal-two');
    await threadShows(pair.a.page, 'normal-two', 'alice to read normal-two');

    await reopenBob(pair);
    await threadShows(pair.b.page, 'normal-two', 'bob to read normal-two after reload');

    const rows = await rowsInThread(pair.b.page);
    assert.deepEqual(rows.map((r) => [r.bubble, r.marked]), [['normal-one', false], ['normal-two', false]]);
    assert.equal(await conversationPreview(pair.b.page, pair.aid), 'normal-two');

    const html = await pageHtml(pair.b.page);
    assert.ok(!html.includes(HIDDEN), 'nothing is hidden when nothing is forged');
    assert.ok(!html.includes('dm-not-encrypted'), 'nothing is marked when everything is sealed');
});
