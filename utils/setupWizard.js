const readline = require('readline');
const path = require('path');
const { Writable } = require('stream');

const {
    isValidIPv4,
    isValidEmail: emailLooksValid,
    isValidDomain,
    validateUsername,
    validateEmail,
    validatePort,
    validatePassword,
    configureTls,
    applyEnvConfig,
    openSetupDatabase,
    findExistingAdmin,
    createAdminUser,
    removeAdminUser
} = require('./setupFlow');
const constants = require('../config/constants');

const {
    createAndSendVerificationCode,
    verifyEmailCode
} = require('../services/emailVerification.service');

const {
    isEmailEnabled
} = require('../services/email.service');

const envPath = path.join(__dirname, '..', '.env');


class SetupWizard {
    constructor() {
        this.mutableStdout = new Writable({
            write: function (chunk, encoding, callback) {
                if (!this.muted) {
                    process.stdout.write(chunk, encoding);
                }

                callback();
            }
        });

        this.rl = readline.createInterface({
            input: process.stdin,
            output: this.mutableStdout,
            terminal: true
        });
    }

    async ask(question, hidden = false) {
        return new Promise((resolve) => {
            if (hidden) {
                process.stdout.write(question);

                this.mutableStdout.muted = true;

                this.rl.question('', (answer) => {
                    this.mutableStdout.muted = false;

                    console.log();

                    resolve(answer.trim());
                });
            } else {
                this.rl.question(question, (answer) => {
                    resolve(answer.trim());
                });
            }
        });
    }

    updateEnvFile(config, filePath = envPath) {
        // Shared with the TUI Setup screen; see utils/setupFlow.js.
        return applyEnvConfig(config, { filePath });
    }

    isValidIP(ip) {
        return isValidIPv4(ip);
    }

    isValidEmail(email) {
        return emailLooksValid(email);
    }

    /**
     * Ask for the verification code and verify it using
     * the same email verification service used by normal users.
     */
    async verifyAdminEmail(user) {
        console.log('\n--------------------------------------');
        console.log('        Email Verification');
        console.log('--------------------------------------\n');

        console.log(
            `A verification code has been sent to ${user.email}.`
        );

        console.log(
            'The code is valid for 10 minutes.'
        );

        console.log(
            'You have up to 5 attempts.\n'
        );

        while (true) {
            const code = await this.ask(
                'Verification code: '
            );

            if (!/^\d{6}$/.test(code)) {
                console.log(
                    'Error: Verification code must be exactly 6 digits.\n'
                );

                continue;
            }

            const result = await verifyEmailCode(
                user.id,
                code
            );

            if (result.success) {
                console.log(
                    '\nEmail verified successfully.\n'
                );

                return true;
            }

            switch (result.reason) {
                case 'EXPIRED':
                    console.log(
                        '\nError: Verification code expired.'
                    );

                    return false;

                case 'TOO_MANY_ATTEMPTS':
                    console.log(
                        '\nError: Too many verification attempts.'
                    );

                    return false;

                case 'INVALID_CODE':
                default:
                    console.log(
                        'Error: Invalid verification code.\n'
                    );

                    break;
            }
        }
    }

    async run() {
        if (process.env.SETUP_COMPLETED === 'true') {
            return;
        }

        console.log('\n======================================');
        console.log('       Wire First-Run Setup');
        console.log('======================================\n');

        // --------------------------------------------------------
        // 1. How will people reach this server?
        // --------------------------------------------------------
        //
        // Asked first because it decides everything downstream: what
        // we even ask next (a domain vs. a WireGuard IP), whether we
        // touch TLS at all, and - importantly - what address Express
        // itself binds to. When Caddy is fronting the app (either
        // mode below), Express must listen on 127.0.0.1 only, since
        // that's what Caddy's reverse_proxy in the generated
        // Caddyfile connects to; Caddy is the one holding the
        // public-facing IP/domain and the TLS certificate. Express
        // binding to the WireGuard IP directly was last setup's bug -
        // Caddy couldn't reach it. Fixed by keeping that distinction
        // explicit here as `host` (what the *outside world* uses) vs.
        // `expressHost` (what Express itself binds to).

        console.log('--- How will people reach this server? ---\n');
        console.log(
            '  1) I have a domain name and can get real SSL for it'
        );
        console.log(
            '     (automatic HTTPS via Caddy + Let\'s Encrypt - no manual cert handling)'
        );
        console.log(
            '  2) Just WireGuard - no domain'
        );
        console.log(
            '     (private network only; a WireGuard IP like 10.10.0.7)\n'
        );

        let reachMode = '';

        while (!['1', '2'].includes(reachMode)) {
            reachMode = await this.ask(
                'Choice [1/2]: '
            );
        }

        console.log();

        let host = '';        // what the outside world types/connects to
        let expressHost = ''; // what Express itself binds to
        let domain = null;
        let httpsMode = '';   // 'domain' | 'self-signed' | 'none' - stored in .env
        let tlsFingerprint = null;

        if (reachMode === '1') {

            // ----------------------------------------------------
            // 1a. Domain
            // ----------------------------------------------------

            while (!domain) {
                domain = await this.ask(
                    'Domain (e.g. chat.example.com): '
                );

                domain = domain.trim().toLowerCase();

                if (!isValidDomain(domain)) {
                    console.log(
                        'Error: That doesn\'t look like a valid domain.\n'
                    );

                    domain = '';
                }
            }

            host = domain;
            expressHost = '127.0.0.1'; // Caddy fronts on 443, proxies here
            httpsMode = 'domain';

        } else {

            // ----------------------------------------------------
            // 1b. WireGuard IP
            // ----------------------------------------------------

            while (!this.isValidIP(host)) {
                const defaultHost =
                    process.env.HOST || '10.10.0.7';

                host = await this.ask(
                    `WireGuard IP Address [${defaultHost}]: `
                );

                host = host || defaultHost;

                if (!this.isValidIP(host)) {
                    console.log(
                        'Error: Invalid IPv4 address.\n'
                    );
                }
            }
        }

        // --------------------------------------------------------
        // 2. Ask for Port
        // --------------------------------------------------------

        let port = '';

        while (true) {
            const defaultPort =
                process.env.PORT || '3000';

            port = await this.ask(
                `Port [${defaultPort}]: `
            );

            port = port || defaultPort;

            const checkedPort = validatePort(port, defaultPort);

            if (!checkedPort.ok) {
                console.log(
                    'Error: Invalid port number.\n'
                );

                continue;
            }

            port = checkedPort.value;

            break;
        }

        console.log();

        // --------------------------------------------------------
        // 2.5. HTTPS for WireGuard-only deployments
        // --------------------------------------------------------
        //
        // Domain mode (1a above) always gets HTTPS via Caddy/Let's
        // Encrypt - there's no reason to ever skip it. WireGuard-only
        // deployments have no CA that will issue a cert for a private
        // IP, so this is the one place a self-signed cert - or
        // skipping HTTPS entirely - is actually a choice.
        //
        // Web Crypto (crypto.subtle - what E2EE and the voice
        // features depend on) only works in a "secure context":
        // https://, or http://localhost / http://127.0.0.1. A plain
        // WireGuard IP like 10.10.0.7 over http:// does NOT qualify -
        // crypto.subtle is simply undefined there, in every browser
        // and in this project's own Electron client (no webSecurity
        // bypass is configured).

        if (reachMode === '2') {

            console.log('--- HTTPS ---\n');
            console.log(
                'Enable HTTPS with a self-signed certificate for'
            );
            console.log(
                `${host}? Needed for E2EE and voice to work for anyone`
            );
            console.log(
                'other than localhost connections. (Recommended.)\n'
            );

            const enableHttps = await this.ask(
                'Enable HTTPS? [Y/n]: '
            );

            if (enableHttps.trim().toLowerCase() !== 'n') {

                console.log(
                    `\nGenerating a self-signed certificate for ${host} ...`
                );

                // Roadmap 10.1: the private key is generated once and reused
                // forever. Re-running setup (or renewing an expired
                // certificate for a new IP) re-issues the certificate for the
                // SAME key, so the SPKI pin below never changes by itself.
                // A broken/mismatched key is a loud failure inside
                // generateSelfSignedCert and no file is touched; the error
                // message explains how to recover.
                const tlsResult =
                    await configureTls({
                        mode: 'self-signed',
                        host,
                        port
                    });

                tlsFingerprint = tlsResult.tlsFingerprint;
                httpsMode = tlsResult.httpsMode;
                expressHost = '127.0.0.1'; // Caddy fronts on the WireGuard IP, proxies here

                console.log(
                    tlsResult.certReused
                        ? '\nExisting certificate is current - reusing it untouched.'
                        : tlsResult.keyReused
                            ? '\nCertificate issued for the existing private key (key unchanged).'
                            : '\nGenerated a new private key and certificate.'
                );

                if (tlsResult.warnings.length) {
                    for (const warning of tlsResult.warnings) {
                        console.log(`  warning: ${warning}`);
                    }
                }

                console.log('\nTwo fingerprints - they identify different things:\n');

                console.log('SPKI pin (SHA-256 of the public key). This is the server\'s');
                console.log('stable identity: it does NOT change when the certificate is');
                console.log('renewed. Roadmap 10.2 will pin this in the desktop app:');
                console.log(`  ${tlsResult.spki.base64}`);
                console.log(`  ${tlsResult.spki.hex}\n`);

                console.log('Certificate SHA-256. This is what a browser certificate');
                console.log('dialog shows and changes on every renewal, even when the');
                console.log('key (and the SPKI pin) is unchanged:');
                console.log(`  ${tlsResult.fingerprint}\n`);

                console.log(
                    'The fingerprints are printed for the operator\'s reference.'
                );

                console.log(
                    'A self-signed certificate is not supported by the desktop'
                );

                console.log(
                    'app yet (pin support is roadmap 10.2, see GUIDE.md).'
                );

                console.log(
                    'Browser users just click through the one-time "not private"'
                );

                console.log(
                    'warning - that alone is enough for crypto.subtle to work.\n'
                );

            } else {

                httpsMode = 'none';
                expressHost = host; // no Caddy - Express is reached directly

                console.log(
                    '\nSkipped. Remember: E2EE and voice will not work over'
                );

                console.log(
                    'plain HTTP for anyone except localhost connections.\n'
                );
            }

        } else {

            console.log(
                `Wrote Caddyfile for automatic HTTPS on ${domain}.`
            );

            console.log(
                'Caddy will request and renew the certificate itself - nothing else to do.\n'
            );

            const tlsResult = await configureTls({
                mode: 'domain',
                domain,
                port
            });

            httpsMode = tlsResult.httpsMode;
            expressHost = tlsResult.expressHost;
        }

        // --------------------------------------------------------
        // 3. Ask for Admin Username
        // --------------------------------------------------------

        let username = '';

        while (!username) {
            username = await this.ask(
                'Admin username: '
            );

            const checked = validateUsername(username);

            if (!checked.ok) {
                console.log(
                    'Error: Username must be at least 3 characters.'
                );

                username = '';
            } else {
                username = checked.value;
            }
        }

        // --------------------------------------------------------
        // 4. Ask for Admin Email
        // --------------------------------------------------------

        let email = '';

        while (!email) {
            email = await this.ask(
                'Admin email: '
            );

            const checked = validateEmail(email);

            if (!checked.ok) {
                console.log(
                    'Error: Invalid email address.\n'
                );

                email = '';
            } else {
                email = checked.value;
            }
        }

        // --------------------------------------------------------
        // 5. Ask for Admin Password
        // --------------------------------------------------------

        let password = '';

        while (true) {
            password = await this.ask(
                'Admin password: ',
                true
            );

            const confirmPassword =
                await this.ask(
                    'Confirm admin password: ',
                    true
                );

            const checked = validatePassword(
                password,
                confirmPassword
            );

            if (!checked.ok) {
                console.log(
                    `Error: ${checked.error}\n`
                );

                continue;
            }

            break;
        }

        // --------------------------------------------------------
        // 6. Configuration Summary
        // --------------------------------------------------------

        const emailEnabled = isEmailEnabled();

        console.log('\n--- Configuration Summary ---');
        console.log(`Public address: ${host}:${httpsMode === 'none' ? port : 443}`);

        console.log(
            `HTTPS: ${
                httpsMode === 'domain'
                    ? `domain (${domain}, Let's Encrypt via Caddy)`
                    : httpsMode === 'self-signed'
                        ? 'self-signed (SPKI pin + certificate fingerprint above, via Caddy)'
                        : 'none (plain HTTP)'
            }`
        );

        if (httpsMode !== 'none') {
            console.log(
                `Express itself listens on: ${expressHost}:${port} (Caddy fronts it - see Caddyfile)`
            );
        }

        console.log(`Admin Username: ${username}`);
        console.log(`Admin Email: ${email}`);

        console.log(
            `Email Verification: ${
                emailEnabled ? 'Enabled' : 'Disabled'
            }`
        );

        const confirm = await this.ask(
            '\nApply configuration and continue? [y/N]: '
        );

        if (confirm.toLowerCase() !== 'y') {
            console.log(
                'Setup aborted. Restart the server to try again.'
            );

            process.exit(0);
        }

        let db;

        try {
            // ----------------------------------------------------
            // 7. Open Database
            // ----------------------------------------------------

            const dbPath =
                process.env.DB_PATH ||
                constants.DB_PATH ||
                './data.db';

            db = openSetupDatabase(dbPath);

            // ----------------------------------------------------
            // 8. Create Admin User
            // ----------------------------------------------------

            // The site has exactly one admin. The wizard only creates the
            // first one; never a second (the unique index would refuse it).
            const existingAdmin = findExistingAdmin(db);

            if (existingAdmin) {
                console.log(
                    '\nAn admin account already exists. The setup wizard will not create another one.'
                );
                console.log(
                    'To change the admin, run: npm run admin -- set-admin <username>'
                );

                db.close();
                db = null;

                process.exit(1);
            }

            // Store exactly what a browser would derive (scheme 3, zero
            // Secret Key slot, fresh salt) so the admin logs in like any
            // other account. If email verification is enabled the account
            // starts unverified; otherwise it is immediately verified.
            const user = await createAdminUser(db, {
                username,
                email,
                password,
                emailEnabled
            });

            // Remove plaintext password reference
            password = null;

            const userId = user.id;

            // ----------------------------------------------------
            // 9. Email Verification
            // ----------------------------------------------------

            if (emailEnabled) {
                // Send OTP
                try {
                    await createAndSendVerificationCode(user);
                } catch (error) {
                    // Do not leave an unusable unverified admin
                    // account behind if email delivery fails.
                    removeAdminUser(db, userId);

                    throw error;
                }

                // Ask for the OTP directly inside the setup wizard.
                const verified =
                    await this.verifyAdminEmail(user);

                if (!verified) {
                    console.log(
                        '\nAdmin email verification failed.'
                    );

                    console.log(
                        'Setup was not completed.'
                    );

                    // Remove the incomplete admin account and its
                    // verification record.
                    removeAdminUser(db, userId);

                    db.close();
                    db = null;

                    process.exit(1);
                }
            }

            // ----------------------------------------------------
            // 10. Close Database
            // ----------------------------------------------------

            db.close();
            db = null;

            // ----------------------------------------------------
            // 11. Mark Setup as Completed
            // ----------------------------------------------------

            // IMPORTANT:
            // This happens only after successful verification.
            this.updateEnvFile({
                expressHost,
                publicHost: host,
                port,
                httpsMode,
                domain,
                tlsFingerprint
            });

            console.log(
                'Wire setup completed successfully.'
            );

            console.log(
                'Server is ready.\n'
            );

        } catch (error) {
            console.error(
                '\nFatal error during setup:',
                error
            );

            if (db) {
                try {
                    db.close();
                } catch {
                    // Ignore database close errors
                }
            }

            process.exit(1);

        } finally {
            this.rl.close();
        }
    }
}

module.exports = async function runSetupWizard() {
    // Normal case on every restart after the first setup.
    // Do not construct readline when the wizard is not needed.
    if (process.env.SETUP_COMPLETED === 'true') {
        return;
    }

    const wizard = new SetupWizard();

    await wizard.run();
};

// Exposed for tests: updateEnvFile(config, filePath) can be driven against a
// temp .env without constructing the readline interface.
module.exports.SetupWizard = SetupWizard;
