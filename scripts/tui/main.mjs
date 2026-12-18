// scripts/tui/main.mjs
//
// Entry point for the TUI (`node scripts/tui/main.mjs`, also `npm run tui`).
// Also reachable as `node server.js --tui`: server.js dynamic-imports this
// file and returns, so the plain server never loads ink.
//
// Bootstrap order matters and mirrors server.js:
//   1. dotenv loads .env
//   2. prepareFirstRunSecrets() replaces placeholder secrets BEFORE anything
//      validates them (it is idempotent and a no-op on a completed setup)
//   3. only then are the supervisor/log stream built
//
// On a first run (SETUP_COMPLETED is not "true") the child server is NOT
// spawned: its readline wizard would fight the TUI for stdin. The Setup tab
// drives the shared wizard flow instead and starts the server when done.

import React from 'react';
import { render } from 'ink';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import App from './components/App.mjs';
import { html } from './lib/html.mjs';
import { ServerSupervisor } from './lib/supervisor.mjs';
import { LogStream, DEFAULT_RING_CAPACITY, DEFAULT_MAX_FILE_BYTES } from './lib/logstream.mjs';
import { createOverviewProvider } from './lib/overview.mjs';
import { createAdminOps, unavailableOps } from './lib/admin-ops.mjs';
import OverviewScreen from './screens/Overview.mjs';
import LogsScreen from './screens/Logs.mjs';
import UsersScreen from './screens/Users.mjs';
import FoldersScreen from './screens/Folders.mjs';
import ClockScreen from './screens/Clock.mjs';
import AuditScreen from './screens/Audit.mjs';
import SetupScreen from './screens/Setup.mjs';
import ChecksScreen from './screens/Checks.mjs';
import TestsScreen from './screens/Tests.mjs';
import ConfigScreen from './screens/Config.mjs';
import ReportsScreen from './screens/Reports.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

require('dotenv').config({ path: path.join(ROOT, '.env') });

const { prepareFirstRunSecrets } = require(path.join(ROOT, 'utils', 'envSecrets.js'));
prepareFirstRunSecrets();

const setup = { pending: process.env.SETUP_COMPLETED !== 'true' };

const logStream = new LogStream({
  filePath: path.join(ROOT, 'logs', 'server.log'),
  capacity: DEFAULT_RING_CAPACITY,
  maxBytes: DEFAULT_MAX_FILE_BYTES,
});

const supervisor = new ServerSupervisor({ cwd: ROOT });
supervisor.on('data', ({ text }) => logStream.pushChunk(text));

// The Overview reads counts and the clock model straight from the same
// service functions the CLI uses. Opening the database here is what
// scripts/admin-cli.mjs does as well; when the file cannot be opened the
// counts simply render as "unavailable".
const LOGS_DIR = path.join(ROOT, 'logs');

const { initDatabase } = require(path.join(ROOT, 'config', 'database.js'));
const constants = require(path.join(ROOT, 'config', 'constants.js'));
const { clockStatus } = require(path.join(ROOT, 'utils', 'clock.js'));
const setupFlow = require(path.join(ROOT, 'utils', 'setupFlow.js'));
const ensureDirectories = require(path.join(ROOT, 'utils', 'ensureDirectories.js'));
const { completeFirstRunSetup } = require(path.join(ROOT, 'utils', 'envSecrets.js'));
const { isEmailEnabled } = require(path.join(ROOT, 'services', 'email.service.js'));
const {
  createAndSendVerificationCode,
  verifyEmailCode,
} = require(path.join(ROOT, 'services', 'emailVerification.service.js'));

let tuiDb = null;
let services = {};
let ops = null;
try {
  ensureDirectories();
  initDatabase();
  tuiDb = require(path.join(ROOT, 'config', 'database.js')).getDb();
  services = {
    userService: require(path.join(ROOT, 'services', 'user.service.js')),
    fileService: require(path.join(ROOT, 'services', 'file.service.js')),
    reports: require(path.join(ROOT, 'services', 'report.service.js')),
  };
  ops = createAdminOps({
    db: tuiDb,
    userService: services.userService,
    fileService: services.fileService,
    audit: require(path.join(ROOT, 'services', 'adminAudit.service.js')),
    clock: require(path.join(ROOT, 'utils', 'clock.js')),
    folderPolicy: require(path.join(ROOT, 'utils', 'folderPolicy.js')),
    credentials: require(path.join(ROOT, 'utils', 'credentials.js')),
    reports: services.reports,
  });
} catch {
  // Setup has not completed yet (no schema): the admin screens say why.
  services = {};
  ops = null;
  tuiDb = null;
}

if (!ops) ops = unavailableOps();

const dbPath = path.isAbsolute(constants.DB_PATH)
  ? constants.DB_PATH
  : path.join(ROOT, constants.DB_PATH);

const overviewProvider = createOverviewProvider({
  supervisor,
  logStream,
  dbPath,
  services,
  clockStatus,
});

// The Setup screen's non-interactive steps and the e-mail bits it needs
// between creating the admin and writing SETUP_COMPLETED=true.
const setupEmail = {
  isEnabled: () => isEmailEnabled(),
  sendCode: (user) => createAndSendVerificationCode(user),
  verify: (userId, code) => verifyEmailCode(userId, code),
};

const setupDefaults = {
  host: process.env.HOST || '10.10.0.7',
  port: process.env.PORT || '3000',
};

let appHandle = null;

function quit() {
  supervisor.destroy();
  logStream.stop();
  process.exit(0);
}

// Setup wrote SETUP_COMPLETED=true and created the admin: stop presenting
// the first-run state and let the supervisor take over, without restarting
// the TUI.
function onSetupComplete() {
  setup.pending = false;

  try {
    completeFirstRunSetup();
  } catch {
    // The child reads the completed .env; this only ends the pre-flight
    // allowance in this process.
  }

  if (!supervisor.running) supervisor.start();
  appHandle?.rerender(buildTree());
}

if (!setup.pending) supervisor.start();

const screens = [
  {
    key: 'overview',
    label: 'Overview',
    hints: 's start/stop · R restart · live state · clock · counts',
    render: () => html`<${OverviewScreen} provider=${overviewProvider} supervisor=${supervisor} setupPending=${setup.pending} />`,
  },
  {
    key: 'logs',
    label: 'Logs',
    hints: '/ search · f filter · p pause · j k PgUp PgDn g G · e export',
    render: () => html`<${LogsScreen} logStream=${logStream} exportDir=${LOGS_DIR} />`,
  },
  {
    key: 'setup',
    label: 'Setup',
    hints: () => (setup.pending ? 'first-run wizard' : 'setup completed'),
    render: () => (setup.pending
      ? html`<${SetupScreen}
          flow=${setupFlow}
          db=${tuiDb}
          email=${setupEmail}
          envPath=${path.join(ROOT, '.env')}
          defaults=${setupDefaults}
          onComplete=${onSetupComplete}
        />`
      : html`<Text dimColor=${true}>Setup already completed. The server is supervised from Overview.</Text>`),
  },
  {
    key: 'users',
    label: 'Users',
    hints: 'j/k select · c create · a set-admin · d delete',
    render: () => html`<${UsersScreen} ops=${ops} />`,
  },
  {
    key: 'folders',
    label: 'Folders',
    hints: 'j/k select · a add shared folder',
    render: () => html`<${FoldersScreen} ops=${ops} />`,
  },
  {
    key: 'clock',
    label: 'Clock',
    hints: 'r reset last_seen (server stopped)',
    render: () => html`<${ClockScreen} ops=${ops} supervisor=${supervisor} />`,
  },
  {
    key: 'config',
    label: 'Config',
    hints: '.env vs effective env · secret flags · r refresh',
    render: () => html`<${ConfigScreen} filePath=${path.join(ROOT, '.env')} env=${process.env} />`,
  },
  {
    key: 'audit',
    label: 'Audit',
    hints: 'j/k select · m details · r refresh',
    render: () => html`<${AuditScreen} ops=${ops} />`,
  },
  {
    key: 'checks',
    label: 'Checks',
    hints: 'r smoke · p prod queries (read-only) · s stop · c clear',
    render: () => html`<${ChecksScreen} root=${ROOT} db=${tuiDb} env=${process.env} />`,
  },
  {
    key: 'tests',
    label: 'Tests',
    hints: 'a all · g groups · c crypto · d docs · s stop · r repeat',
    render: () => html`<${TestsScreen} root=${ROOT} env=${process.env} />`,
  },
  // The eleventh tab has no digit key (1-9 and 0 are already taken): reach
  // it with Tab/arrows. It deliberately sits last so every existing digit
  // shortcut keeps its meaning.
  {
    key: 'reports',
    label: 'Reports',
    hints: 'j/k select · d dismiss · r refresh',
    render: () => html`<${ReportsScreen} ops=${ops} />`,
  },
];

function buildTree() {
  return html`<${App}
    supervisor=${supervisor}
    setupPending=${setup.pending}
    screens=${screens}
    onQuit=${quit}
  />`;
}

export function launch() {
  appHandle = render(buildTree());
  return appHandle;
}

// Importing this module starts the TUI (that is the point of both entry
// points: `node scripts/tui/main.mjs` and `node server.js --tui`).
launch();