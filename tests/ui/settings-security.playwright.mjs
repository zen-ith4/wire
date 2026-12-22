// tests/ui/settings-security.playwright.mjs
//
// Settings → Security → Email 2FA, end to end, plus the 2FA login screen.
// This is the one file that needs a live SMTP server: with EMAIL_ENABLED
// the app actually sends mail, so a minimal in-test SMTP catcher captures
// the verification codes. The nodemailer transport is created when the app
// modules are required, so SMTP_HOST/SMTP_PORT must be set BEFORE
// startRealApp(). Registration itself needs email verification when email
// is enabled, so this file registers + verifies via the API, then signs in
// through the UI.
//
//   register-verify — email-enabled registration returns
//                     requiresEmailVerification, the verification email
//                     arrives, verify-email confirms the account
//   enable          — toggle opens the setup panel, empty-password error,
//                     send-code delivers mail, wrong-code error, resend
//                     cooldown (429), correct code → enabled + API check
//   login-2fa       — fresh login lands on the 2FA screen, wrong code
//                     error, Back returns to login, correct code → app
//   login-cooldown-500 — login inside the 60s resend cooldown should be a
//                     429; currently returns 500 (kept failing, FINDINGS.md)
//   disable         — toggle opens the disable panel, empty/wrong password
//                     errors, correct password → disabled + API check
//   login-plain     — after disable, a fresh login goes straight to the app
//   csp             — zero CSP violations, no CSP console errors
//
//   CHROMIUM_DIR=/usr/lib/node_modules/playwright PW_USE_BUNDLED=1 \
//     node --env-file=tests/test.env tests/ui/settings-security.playwright.mjs

import '../groups/_env.mjs';
import net from 'node:net';
import assert from 'node:assert/strict';

// _helpers (and with it services/email.service.js, which builds its
// nodemailer transporter at module load) must be imported only AFTER
// the SMTP env below is set, so import it dynamically further down.
let startRealApp, launch, signIn, newPage, openSettingsTab, openSettingsCategory,
    waitForAppShell, shot, step, failures, log, assertNoCsp, cspProblems, SHOTS, PASSWORD, tokenFromPage;

const USERNAME = 'twofa';
const EMAIL = `${USERNAME}@example.com`;

// ------------------------------------------------------------------ SMTP
// Minimal SMTP receiver: greets, accepts MAIL/RCPT, collects DATA until
// the dot terminator and keeps every message. Enough for nodemailer's
// plain delivery (no AUTH advertised, no TLS needed).
class SmtpCatcher {
    constructor() {
        this.messages = [];
        this.sockets = new Set();
        this.server = net.createServer((sock) => this.#handle(sock));
    }

    start() {
        return new Promise((resolve, reject) => {
            this.server.once('error', reject);
            this.server.listen(0, '127.0.0.1', () => {
                this.server.removeListener('error', reject);
                this.port = this.server.address().port;
                resolve(this.port);
            });
        });
    }

    close() {
        for (const s of this.sockets) s.destroy();
        this.server.close();
    }

    // Latest message whose subject contains `subjectIncludes`, with the
    // 6-digit code extracted. Throws if none arrives in time.
    async waitForCode(subjectIncludes, timeoutMs = 15000) {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
            for (let i = this.messages.length - 1; i >= 0; i--) {
                const m = this.messages[i];
                if (m.subject && m.subject.includes(subjectIncludes)) {
                    const match = m.body.join('\n')
                        .match(/verification code is:\s*(\d{6})/);
                    if (match) return { code: match[1], message: m };
                }
            }
            if (Date.now() > deadline) {
                throw new Error(`no email matching "${subjectIncludes}" arrived`);
            }
            await new Promise((r) => setTimeout(r, 50));
        }
    }

    #handle(sock) {
        this.sockets.add(sock);
        sock.on('close', () => this.sockets.delete(sock));
        sock.on('error', () => this.sockets.delete(sock));

        let buf = '';
        let inData = false;
        let headersDone = false;
        let rcpt = null;
        let msg = null;

        const send = (line) => sock.write(`${line}\r\n`);

        const handleLine = (line) => {
            const up = line.toUpperCase();
            if (inData) {
                if (line === '.') {
                    inData = false;
                    this.messages.push(msg);
                    send('250 2.0.0 Queued');
                } else if (!headersDone) {
                    if (line === '') headersDone = true;
                    else if (/^to:/i.test(line)) msg.to = line.slice(3).trim().replace(/^<|>$/g, '');
                    else if (/^subject:/i.test(line)) msg.subject = line.slice(8).trim();
                } else {
                    msg.body.push(line);
                }
                return;
            }
            if (up.startsWith('EHLO') || up.startsWith('HELO')) {
                // Multi-line replies must continue with "250-" on every
                // line but the last, or the client's response parser treats
                // each line as its own reply and desyncs the command queue.
                send('250-wire\r\n250-SIZE 10485760\r\n250 HELP');
            } else if (up.startsWith('MAIL FROM:')) {
                send('250 2.1.0 OK');
            } else if (up.startsWith('RCPT TO:')) {
                rcpt = line.replace(/^RCPT TO:\s*/i, '').replace(/^<|>$/g, '');
                send('250 2.1.0 OK');
            } else if (up === 'DATA') {
                inData = true;
                headersDone = false;
                msg = { to: rcpt, subject: null, body: [] };
                send('354 End data with <CR><LF>.<CR><LF>');
            } else if (up === 'QUIT') {
                send('221 2.0.0 Bye');
                sock.end();
            } else {
                send('250 2.0.0 OK');
            }
        };

        sock.write('220 wire-test ESMTP\r\n');
        sock.on('data', (chunk) => {
            buf += chunk.toString('utf8');
            let i;
            while ((i = buf.indexOf('\r\n')) !== -1) {
                const line = buf.slice(0, i);
                buf = buf.slice(i + 2);
                handleLine(line);
            }
        });
    }
}

const catcher = new SmtpCatcher();
const smtpPort = await catcher.start();

// The mail transport is built when the app modules load, so the catcher's
// address must be known before the server starts. Both mail services read
// their HMAC secret per call, but setting them up-front is the safe order.
process.env.EMAIL_ENABLED = 'true';
process.env.SMTP_HOST = '127.0.0.1';
process.env.SMTP_PORT = String(smtpPort);
process.env.EMAIL_2FA_SECRET = process.env.EMAIL_2FA_SECRET
    || 'test-only-2fa-secret-for-the-playwright-suite-32chars';
process.env.EMAIL_VERIFICATION_SECRET = process.env.EMAIL_VERIFICATION_SECRET
    || 'test-only-verification-secret-for-playwright-32chars';
process.env.SMTP_FROM = 'Wire <noreply@wire.local>';

// Now that the SMTP env is set, load _helpers (which pulls in the app
// modules, including the module-load-time mail transporter).
({
    startRealApp, launch, signIn, newPage,
    openSettingsTab, openSettingsCategory, waitForAppShell,
    shot, step,
    failures, log, assertNoCsp, cspProblems, SHOTS, PASSWORD,
    tokenFromPage,
} = await import('./_helpers.mjs'));

let browser = null;
let server = null;
let io = null;
let origin = '';
let page = null;

/** Register via the API and verify the account through its verification email. */
async function registerAndVerify() {
    // Scheme 3: derive the authKey client-side; raw passwords are refused.
    const { createRequire } = await import('node:module');
    const credentials = createRequire(import.meta.url)('../../utils/credentials');
    const kdfSalt = credentials.newKdfSalt();
    const { authKey } = credentials.deriveCredentialsNode(PASSWORD, kdfSalt, credentials.KDF_ITERATIONS);
    const r = await fetch(`${origin}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            username: USERNAME,
            email: EMAIL,
            auth_key: authKey,
            kdf_salt: kdfSalt,
            kdf_iterations: credentials.KDF_ITERATIONS,
        }),
    });
    const body = await r.json();
    assert.equal(r.status, 201, `register: ${r.status}`);
    assert.equal(body.requiresEmailVerification, true,
        'email-enabled registration requires verification');

    const { code } = await catcher.waitForCode('Verify your Wire email');
    const vr = await fetch(`${origin}/api/auth/verify-email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: body.id, code }),
    });
    const vrBody = await vr.json();
    assert.equal(vr.status, 200, `verify-email: ${vr.status} ${JSON.stringify(vrBody)}`);
    assert.equal(vrBody.email_verified, true);
}

/** Fill the login form and submit; resolve when `selector` appears. */
async function loginUntil(p, selector, timeout = 20000) {
    await p.fill('#auth-username', USERNAME);
    await p.fill('#auth-password', PASSWORD);
    await p.click('#auth-form button[type="submit"]');
    await p.waitForSelector(selector, { timeout });
}

async function main() {
    browser = await launch();
    ({ origin, server, io } = await startRealApp());

    // Email-enabled registration returns no token until the verification
    // email is confirmed; catch it out of the SMTP catcher.
    await registerAndVerify();
    page = (await signIn(origin, USERNAME)).page;

    // ---------------------------------------------------------------- 1
    await step('enable', async () => {
        await openSettingsTab(page);
        await openSettingsCategory(page, 'security');

        const toggle = page.locator('#email-2fa-toggle');
        await page.waitForSelector('#email-2fa-toggle');
        assert.equal(await toggle.getAttribute('aria-checked'), 'false',
            '2FA toggle starts off');

        // Toggle opens the setup panel.
        await toggle.click();
        await page.waitForSelector('#email-2fa-setup', { state: 'visible' });

        // Empty password → inline error, no request sent.
        await page.click('#email-2fa-send-code');
        assert.equal(await page.textContent('#email-2fa-error'),
            'Current password is required');

        // Send code → verification email → code section appears.
        await page.fill('#email-2fa-current-password', PASSWORD);
        await page.click('#email-2fa-send-code');
        const { code } = await catcher.waitForCode('sign-in verification code');
        await page.waitForSelector('#email-2fa-code-section', { state: 'visible' });
        assert.match(await page.textContent('#email-2fa-code-message'),
            new RegExp(EMAIL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
            'code was sent to the account email');
        assert.ok(await page.locator('#email-2fa-send-code').isHidden(),
            'send-code button hides after sending');

        // Wrong code → inline error, challenge stays alive.
        await page.fill('#email-2fa-code', '000000');
        await page.click('#email-2fa-verify');
        await page.waitForFunction(
            () => document.getElementById('email-2fa-error')?.textContent
                ?.includes('Incorrect verification code'),
            null, { timeout: 10000 });
        assert.ok(await page.locator('#email-2fa-code-section').isVisible(),
            'wrong code keeps the code section open');

        // Resend cooldown: a second enable within 60s of the first challenge
        // is rejected server-side. The UI hides the send button after a
        // successful send, so this exercises the server rule directly, using
        // the app's own key derivation.
        const cooldown = await page.evaluate(async ({ pw, tok }) => {
            const mod = await import('/js/crypto/account-kdf.js');
            const authKey = await mod.deriveOwnAuthKey(pw);
            const r = await fetch('/api/settings/2fa/email/enable', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${tok}`,
                },
                body: JSON.stringify({ current_auth_key: authKey }),
            });
            return { status: r.status, body: await r.json() };
        }, { pw: PASSWORD, tok: await tokenFromPage(page) });
        assert.equal(cooldown.status, 429, 'second enable within cooldown is 429');
        assert.match(cooldown.body.error, /wait before requesting another code/i);

        // Correct code → enabled (the challenge is still live: one failed
        // attempt out of five).
        await page.fill('#email-2fa-code', code);
        await page.click('#email-2fa-verify');
        await page.waitForFunction(
            () => [...document.querySelectorAll('.toast')]
                .some((t) => t.textContent.includes('Email 2FA enabled')),
            null, { timeout: 10000 });
        await page.waitForFunction(
            () => document.getElementById('email-2fa-toggle')
                ?.getAttribute('aria-checked') === 'true',
            null, { timeout: 10000 });
        await shot(page, '2fa-enabled');
    });

    // ---------------------------------------------------------------- 2
    // Login with 2FA. Every login that hits a 2FA account creates a fresh
    // challenge, and the server enforces a 60s per-user resend cooldown, so
    // each login must consume its own challenge. Context 1 does the whole
    // flow (wrong code, then the correct code → app shell); context 2 covers
    // the Back button and closes without completing, leaving its challenge
    // unconsumed — harmless, because 2FA is disabled in the next step before
    // any further login happens.
    await step('login-2fa', async () => {
        const ctx = await newPage(origin, { label: '2fa-login' });
        try {
            await loginUntil(ctx.page, '#two-factor-form');
            assert.ok(await ctx.page.locator('#two-factor-code').isVisible(),
                '2FA screen shows the code input');
            assert.match(await ctx.page.locator('#login-wrap').textContent(),
                new RegExp(EMAIL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
                '2FA screen names the account email');

            // Wrong code → inline error, still on the 2FA screen. The
            // challenge survives a wrong code (attempts are counted, the
            // challenge is not consumed), so the correct code still works
            // on the next attempt below.
            await ctx.page.fill('#two-factor-code', '000000');
            await ctx.page.click('#two-factor-form button[type="submit"]');
            await ctx.page.waitForFunction(
                () => document.getElementById('two-factor-error')?.textContent
                    ?.includes('Invalid verification code'),
                null, { timeout: 10000 });
            assert.ok(await ctx.page.locator('#two-factor-form').isVisible(),
                'wrong code stays on the 2FA screen');

            // Correct code from the fresh challenge email → app shell. This
            // consumes the challenge, so the next login won't hit the
            // 60s resend cooldown. showApp() hides #login-wrap (the 2FA form
            // stays in the DOM but hidden), so assert hidden, not removed.
            const { code } = await catcher.waitForCode('sign-in verification code');
            await ctx.page.fill('#two-factor-code', code);
            await ctx.page.click('#two-factor-form button[type="submit"]');
            await waitForAppShell(ctx.page);
            assert.ok(await ctx.page.locator('#login-wrap').isHidden(),
                'login wrap is hidden after successful 2FA login');
            assert.ok(await ctx.page.locator('#two-factor-form').isHidden(),
                'no 2FA screen after successful verification');
            await shot(ctx.page, '2fa-logged-in');
        } finally {
            await ctx.ctx.close();
        }

        // Back button: a fresh login (no cooldown — the previous challenge
        // was consumed) lands on the 2FA screen; Back returns to the login
        // form. The challenge is left unconsumed on purpose — the disable
        // step below turns 2FA off before any further login happens.
        const ctx2 = await newPage(origin, { label: '2fa-back' });
        try {
            await loginUntil(ctx2.page, '#two-factor-form');
            await ctx2.page.click('#two-factor-back');
            await ctx2.page.waitForSelector('#auth-form', { state: 'visible' });
            assert.equal(await ctx2.page.locator('#two-factor-form').count(), 0,
                'back removes the 2FA screen');
        } finally {
            await ctx2.ctx.close();
        }
    });

    // ---------------------------------------------------------------- 3
    // Login inside the 60s resend cooldown. The two logins above left one
    // challenge unconsumed, so a third login within the cooldown window hits
    // RESEND_COOLDOWN. Correct behaviour: a 429 with the friendly message the
    // resend endpoint already returns ('Please wait before requesting
    // another code'). Actual: controllers/auth.controller.js login() has no
    // catch for RESEND_COOLDOWN, so the global error handler turns it into a
    // 500 "Internal server error" — a user-visible server error for an
    // expected rate limit (e.g. double-clicking login, or retrying right
    // after the 2FA screen appeared).
    // KEPT FAILING ON PURPOSE — see FINDINGS.md [AUTH-1].
    await step('login-cooldown-500', async () => {
        // deriveOwnAuthKey needs an authenticated session (it fetches the
        // account's KDF params), so run from the logged-in main page; the
        // login POST itself is unauthenticated.
        const r = await page.evaluate(async ({ pw, username }) => {
            const mod = await import('/js/crypto/account-kdf.js');
            const authKey = await mod.deriveOwnAuthKey(pw);
            const res = await fetch('/api/auth/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username, auth_key: authKey }),
            });
            const body = await res.json().catch(() => ({}));
            return { status: res.status, body };
        }, { pw: PASSWORD, username: USERNAME });
        assert.equal(r.status, 429,
            `login inside the resend cooldown should be a 429 rate-limit, ` +
            `got ${r.status} ${JSON.stringify(r.body)} ` +
            `(login() has no RESEND_COOLDOWN catch — see FINDINGS.md [AUTH-1])`);
        assert.match(r.body.error || '', /wait before requesting another code/i);
    });

    // ---------------------------------------------------------------- 4
    await step('disable', async () => {
        await openSettingsCategory(page, 'security');
        const toggle = page.locator('#email-2fa-toggle');
        await page.waitForFunction(
            () => document.getElementById('email-2fa-toggle')
                ?.getAttribute('aria-checked') === 'true',
            null, { timeout: 10000 });

        // Toggle opens the disable panel.
        await toggle.click();
        await page.waitForSelector('#email-2fa-disable', { state: 'visible' });

        // Empty password → inline error.
        await page.click('#email-2fa-confirm-disable');
        assert.equal(await page.textContent('#email-2fa-error'),
            'Current password is required');

        // Wrong password → server 401, panel stays open.
        await page.fill('#email-2fa-disable-password', 'wrong-password');
        await page.click('#email-2fa-confirm-disable');
        await page.waitForFunction(
            () => document.getElementById('email-2fa-error')?.textContent
                ?.includes('Current password or Secret Key is incorrect'),
            null, { timeout: 10000 });
        assert.ok(await page.locator('#email-2fa-disable').isVisible(),
            'panel stays open after a wrong password');

        // Correct password → disabled.
        await page.fill('#email-2fa-disable-password', PASSWORD);
        await page.click('#email-2fa-confirm-disable');
        await page.waitForFunction(
            () => [...document.querySelectorAll('.toast')]
                .some((t) => t.textContent.includes('Email 2FA disabled')),
            null, { timeout: 10000 });
        await page.waitForFunction(
            () => document.getElementById('email-2fa-toggle')
                ?.getAttribute('aria-checked') === 'false',
            null, { timeout: 10000 });

        const security = await page.evaluate(async (tok) => {
            const r = await fetch('/api/settings/security', {
                headers: { Authorization: `Bearer ${tok}` },
            });
            return r.json();
        }, await tokenFromPage(page));
        assert.equal(security.email_2fa_enabled, false,
            'server persisted email_2fa_enabled=false');
    });

    // ---------------------------------------------------------------- 5
    await step('login-plain', async () => {
        const ctx = await newPage(origin, { label: 'plain-login' });
        try {
            await loginUntil(ctx.page, '.nav-link, .bottom-nav-item');
            assert.equal(await ctx.page.locator('#two-factor-form').count(), 0,
                'no 2FA challenge after disable');
            await shot(ctx.page, 'plain-login');
        } finally {
            await ctx.ctx.close();
        }
    });

    // ---------------------------------------------------------------- 6
    await step('csp', async () => {
        await assertNoCsp(page, 'security page');
        assert.equal(cspProblems.length, 0,
            `console CSP problems: ${cspProblems.slice(0, 5).join(' | ')}`);
    });
}

try {
    await main();
} catch (e) {
    failures.push(`fatal: ${e.stack || e.message}`);
} finally {
    await browser?.close().catch(() => {});
    catcher.close();
    if (io) await new Promise((r) => io.close(() => r()));
    if (server?.listening) await new Promise((r) => server.close(r));
}

if (failures.length) {
    console.error('\nFAILED:\n - ' + failures.join('\n - '));
    process.exit(1);
}
log('ALL PASSED. Screenshots in', SHOTS);
process.exit(0);