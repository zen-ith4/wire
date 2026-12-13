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

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

require('dotenv').config({ path: path.join(ROOT, '.env') });

const { prepareFirstRunSecrets } = require(path.join(ROOT, 'utils', 'envSecrets.js'));
prepareFirstRunSecrets();

const setupPending = process.env.SETUP_COMPLETED !== 'true';

const logStream = new LogStream({
  filePath: path.join(ROOT, 'logs', 'server.log'),
  capacity: DEFAULT_RING_CAPACITY,
  maxBytes: DEFAULT_MAX_FILE_BYTES,
});

const supervisor = new ServerSupervisor({ cwd: ROOT });
supervisor.on('data', ({ text }) => logStream.pushChunk(text));

if (!setupPending) supervisor.start();

const screens = [
  {
    key: 'overview',
    label: 'Overview',
    hints: 'live server state · clock · counts',
    render: () => html`<Text dimColor>Overview arrives in phase 2.</Text>`,
  },
  {
    key: 'logs',
    label: 'Logs',
    hints: '/ search · f filter · p pause · e export',
    render: () => html`<Text dimColor>Logs arrive in phase 2.</Text>`,
  },
  {
    key: 'setup',
    label: 'Setup',
    hints: setupPending ? 'first-run wizard' : 'setup already completed',
    render: () => html`<Text dimColor>${setupPending ? 'Setup arrives in phase 4.' : 'Setup already completed.'}</Text>`,
  },
  {
    key: 'users',
    label: 'Users',
    hints: 'list · create · set-admin · delete',
    render: () => html`<Text dimColor>Users arrive in phase 3.</Text>`,
  },
  {
    key: 'folders',
    label: 'Folders',
    hints: 'list · add shared folder',
    render: () => html`<Text dimColor>Folders arrive in phase 3.</Text>`,
  },
  {
    key: 'clock',
    label: 'Clock',
    hints: 'status · reset last seen',
    render: () => html`<Text dimColor>Clock arrives in phase 3.</Text>`,
  },
  {
    key: 'config',
    label: 'Config',
    hints: '.env diff · secret flags',
    render: () => html`<Text dimColor>Config arrives in phase 3.</Text>`,
  },
  {
    key: 'audit',
    label: 'Audit',
    hints: 'admin_audit_log · filters',
    render: () => html`<Text dimColor>Audit arrives in phase 3.</Text>`,
  },
  {
    key: 'checks',
    label: 'Checks',
    hints: 'smoke test · prod checks',
    render: () => html`<Text dimColor>Checks arrive in phase 5.</Text>`,
  },
  {
    key: 'tests',
    label: 'Tests',
    hints: 'npm test · groups · crypto · docs',
    render: () => html`<Text dimColor>Tests arrive in phase 5.</Text>`,
  },
];

export function launch() {
  const app = render(
    html`<${App}
      supervisor=${supervisor}
      setupPending=${setupPending}
      screens=${screens}
      onQuit=${() => {
        supervisor.destroy();
        logStream.stop();
        process.exit(0);
      }}
    />`
  );
  return app;
}

// Importing this module starts the TUI (that is the point of both entry
// points: `node scripts/tui/main.mjs` and `node server.js --tui`).
launch();