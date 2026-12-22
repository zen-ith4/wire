// Migration of the DM attachment columns on a fresh DB.
//
// Roadmap 13.2a clean break: a database created by the pre-scheme-3 base code
// is refused by the startup guard before any migration runs, so there is no
// supported upgrade path from that tree to test here.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// Runs `script` in a clean child process rooted at `tree` against `dbPath`.
function run(tree, dbPath, script) {
  return execFileSync(process.execPath, ['-e', script], {
    cwd: tree,
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'test',
      JWT_SECRET: 'migration-test-secret-not-for-prod',
      KDF_FAKE_SALT_SECRET: 'migration-test-fake-salt-secret-not-for-prod',
      TOTP_ENC_KEY: 'migration-test-totp-enc-secret-not-for-prod',
      DB_PATH: dbPath,
      USER_DATA_ROOT: path.dirname(dbPath),
      GROUPS_ENABLED: 'false',
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

const INIT = "const {initDatabase,getDb}=require('./config/database');initDatabase();";
const COLUMNS = INIT + "console.log(JSON.stringify(getDb().prepare('PRAGMA table_info(direct_messages)').all().map(c=>c.name)))";

test('fresh DB: columns exist from the start and the migration is a no-op', () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-fresh-'));
  const dbPath = path.join(work, 'wire.db');
  const a = JSON.parse(run(ROOT, dbPath, COLUMNS).trim().split('\n').pop());
  const b = JSON.parse(run(ROOT, dbPath, COLUMNS).trim().split('\n').pop());
  assert.ok(a.includes('attachment_meta') && a.includes('attachment_iv'));
  assert.deepEqual(a, b);
  fs.rmSync(work, { recursive: true, force: true });
});
