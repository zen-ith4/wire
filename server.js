// Native bcrypt's async hash/compare (utils/password.js) runs on
// libuv's threadpool rather than the main JS thread — that's the
// whole point of the CRITICAL fix in this codebase (see
// utils/password.js). Node's threadpool defaults to only 4 threads,
// which on a multi-core production host means at most 4 password
// hashes/compares can genuinely run in parallel; on a single-core
// box it doesn't add real parallelism (all threads still contend
// for the one core) but it costs nothing there either. This must
// be set before any module touches the threadpool (the first async
// fs/crypto/bcrypt call), so it has to be the very first thing in
// the entry file, before any `require`. 8 is a modest bump from the
// default 4 — enough headroom for concurrent auth traffic on a
// real multi-core deployment without over-subscribing a small host.
process.env.UV_THREADPOOL_SIZE = process.env.UV_THREADPOOL_SIZE || '8';

// The TUI is a separate entry point: `node server.js --tui` renders the
// terminal UI (which itself supervises this file as a child process) instead
// of booting the server. The ink import is dynamic and only on this branch,
// so a plain `node server.js` — systemd, tests — never loads the TUI.
if (process.argv.includes('--tui')) {
  import('./scripts/tui/main.mjs').then(() => {}, (error) => {
    console.error('Failed to start the TUI:', error);
    process.exit(1);
  });
  return;
}

require('dotenv').config();

// First-run pre-flight: a copied .env.example (or empty/quoted/placeholder
// values) must be replaced BEFORE config/constants.js validates secrets,
// otherwise the process exits before the setup wizard can run. On a
// completed setup this is a no-op and the fatal checks below stay in force.
const { prepareFirstRunSecrets, completeFirstRunSetup } = require('./utils/envSecrets');
prepareFirstRunSecrets();

// ROADMAP 13.2c: validate the Secret Key kill switch before config/constants.js
// runs its fatal secret checks, so a misspelled variable name or an invalid
// boolean value fails with its own message rather than being masked by (or
// silently surviving) the checks below. config/constants.js re-reads and
// validates the same value for direct requires.
const { readSecretKeyUpgradeEnabled } = require('./utils/envFlags');
readSecretKeyUpgradeEnabled();

const express = require('express');
const cors = require('cors');
const http = require('http');
const path = require('path');

const constants = require('./config/constants');
const { initDatabase } = require('./config/database');
const { setupSocketIO } = require('./config/socket');
const ensureDirectories = require('./utils/ensureDirectories');
const runSetupWizard = require('./utils/setupWizard');

const { corsMiddleware } = require('./middleware/cors');
const { ipRestrict, trustProxySetting } = require('./middleware/ipRestrict');
const { csp } = require('./middleware/csp');
const { logger } = require('./middleware/logger');
const { errorHandler } = require('./middleware/errorHandler');
const { apiLimiter } = require('./middleware/rateLimiter');

const app = express();

async function startServer() {
  try {
    // 1. Ensure required directories & initialise database FIRST
    // The database tables must exist before the setup wizard can insert the admin user.
    ensureDirectories();
    initDatabase();
    require('./services/usernameAudit.service').logUsernameAuditWarning(require('./config/database').getDb());
    require('./services/groupKdm.service').startDevicePruner();
    // R4.2 / decision D4: the age-based retention sweep — a report
    // disappears REPORT_RETENTION_DAYS after filing (boot sweep +
    // daily repeat, unref'd; see services/report.service.js).
    require('./services/report.service').startReportSweeper();
    // R6.3: disappearing messages — delete message rows whose
    // expires_at has passed (files, reactions, rows) and emit the
    // existing deletion events (boot sweep + 60s repeat, unref'd;
    // see services/expirySweeper.js).
    require('./services/expirySweeper').startExpirySweeper();

    // 2. Run setup wizard (only if SETUP_COMPLETED is not 'true')
    await runSetupWizard();

    // The pre-flight's temporary allowance ends here; from now on only the
    // real SETUP_COMPLETED value counts.
    completeFirstRunSetup();

    // The wizard writes SETUP_COMPLETED=true. If a production first run
    // somehow returns without completing it, keep the existing refusal.
    if (
      constants.NODE_ENV === 'production' &&
      process.env.SETUP_COMPLETED !== 'true'
    ) {
      console.error(
        '❌ FATAL: SETUP_COMPLETED=true is required in production.'
      );
      process.exit(1);
    }

    // 3. Create HTTP server and attach WebSocket support
    const server = http.createServer(app);
    setupSocketIO(server);

    // 4. Express configuration
    // Only when bound to 127.0.0.1 (behind Caddy) is X-Forwarded-For trusted.
    // See middleware/ipRestrict.js.
    app.set('trust proxy', trustProxySetting());

    // IP restriction runs first and applies to *every* request,
    // static assets and body parsing included.
    app.use(ipRestrict);

    // HTTP CORS for browser-based clients, Electron, and Capacitor.
    // Auth is header-based (Authorization: Bearer) and Socket.IO handshake
    // tokens — no cookies are used anywhere — so credentials are dropped and
    // the requesting Origin is reflected instead of maintaining a fixed
    // allowlist. Reflecting also supports Capacitor's https://localhost
    // origin and Electron's origin without special cases (Electron loads the
    // page from whatever server the user chose, so its Origin can be any host).
    app.use(corsMiddleware);

    app.use(express.json());

    // Content-Security-Policy on every response, static assets included,
    // so it must run before express.static. Enforced unless
    // CSP_ENFORCE=false (see middleware/csp.js).
    app.use(csp);

    // Static assets are served right after the IP gate.
    app.use(express.static(path.join(__dirname, 'public')));
    app.use(logger);

    // General-purpose API rate limiting.
    app.use('/api', apiLimiter);

    // 5. API routes
    app.use('/api/auth', require('./routes/auth.routes'));
    app.use('/api/me', require('./routes/me.routes'));
    app.use(
      '/api/settings',
      require('./routes/settings.routes')
    );
    app.use('/api/files', require('./routes/files.routes'));
    app.use('/api/dm', require('./routes/dm.routes'));
    // R4.1: block management (the block LIST itself — enforcement
    // lives in the DM send paths, the socket guard and the directory;
    // see controllers/blocks.controller.js).
    app.use('/api/blocks', require('./routes/blocks.routes'));
    // R4.2: report filing (POST /api/reports — any signed-in user);
    // listing/resolving are admin-only inside routes/admin.routes.js.
    app.use('/api/reports', require('./routes/reports.routes'));
    // R6.6: link-preview fetch proxy (allowlisted hosts only).
    app.use('/api/previews', require('./routes/preview.routes'));
    app.use('/api/groups', require('./routes/groups.routes'));
    app.use('/api/share', require('./routes/share.routes'));
    app.use('/api/admin', require('./routes/admin.routes'));
    app.use('/api/admin/wireguard', require('./routes/wireguard.routes'));
    app.use('/api/version', require('./routes/version.routes'));
    app.use('/api/apk', require('./routes/apk.routes'));
    
    // 6. 404 handler
    app.use((req, res) => {
      res.status(404).json({ error: 'Not found' });
    });

    // 7. Global error handler
    app.use(errorHandler);

    // 8. Start listening on the WireGuard IP (strict binding)
    const PORT = process.env.PORT || constants.PORT || 3000;
    const HOST = constants.HOST;

    server.listen(PORT, HOST, () => {
      console.log(`
=================================================
      wire started successfully

Address : http://${HOST}:${PORT}
Subnet  : ${constants.ALLOWED_SUBNET}
WG IF   : ${constants.WG_INTERFACE}
Mode    : ${process.env.NODE_ENV}
=================================================
`);
    });

  } catch (error) {
    console.error('Failed to start server:', error);
    process.exit(1);
  }
}

// Process-level error handling
process.on('unhandledRejection', (err) => {
  console.error('Unhandled Rejection:', err);
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err);
  process.exit(1);
});

// Launch the server
startServer();
