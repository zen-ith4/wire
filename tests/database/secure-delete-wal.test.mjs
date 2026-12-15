// tests/database/secure-delete-wal.test.mjs
//
// Empirical check of what `PRAGMA secure_delete = ON` actually buys this app,
// and what it does NOT. Two halves:
//
//   1. The app's own connection (config/database.js) reports secure_delete = 1,
//      read back from the running connection rather than from the source text.
//   2. A temporary WAL database is filled with one row carrying a unique
//      48-character marker plus 8 KiB of padding, then the row is deleted and
//      the marker is searched for in file copies at three points:
//
//        after DELETE, connection still open   (the .db file plus -wal)
//        after wal_checkpoint(TRUNCATE)        (TRUNCATE in both modes)
//        after the connection is closed
//
//      The same sequence runs twice, once with secure_delete = ON and once with
//      OFF, and each run asserts the pragma read back to the mode it set. The
//      OFF run is the control: it must FIND the marker at at least one point, or
//      the whole test is inconclusive and fails. No VACUUM is used anywhere.
//
// What this proves: with secure_delete = ON, a committed DELETE is scrubbed
// from the main database file by the TRUNCATE checkpoint and stays scrubbed
// after close. What it does not prove: whole-disk erasure. See the "Data at
// rest" section of docs/PROD_CHECKS.md for WAL/backup/journal/SSD caveats.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const SIDECARS = ['', '-wal', '-shm'];
const PADDING = 'P'.repeat(8 * 1024);
const POINTS = ['after-delete', 'after-checkpoint', 'after-close'];

function makeWorkdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wire-secure-delete-'));
}

// Copies the live db + sidecars to a fresh path and returns, per file, whether
// the marker bytes appear. Reading copies (not the live files) means the search
// never depends on the connection's own view or on files being quiescent.
function scanCopies(dbPath, marker, tag, snapshots) {
  const found = {};
  for (const ext of SIDECARS) {
    const src = dbPath + ext;
    found[ext || '.db'] = false;
    if (!fs.existsSync(src)) continue;
    const dst = path.join(snapshots, `${tag}${ext || '.db'}`);
    fs.copyFileSync(src, dst);
    found[ext || '.db'] = fs.readFileSync(dst).includes(marker);
  }
  return found;
}

function anyFound(scan) {
  return SIDECARS.some((ext) => scan[ext || '.db'] === true);
}

function runMode(mode) {
  const dir = makeWorkdir();
  const snapshots = path.join(dir, 'snapshots');
  fs.mkdirSync(snapshots);
  const dbPath = path.join(dir, 'probe.db');
  const markerText = `MARKER-${randomBytes(24).toString('hex')}`;
  const marker = Buffer.from(markerText);

  const db = new Database(dbPath);
  const observations = [];
  try {
    db.pragma('journal_mode = WAL');
    db.pragma(`secure_delete = ${mode}`);

    const readBack = db.pragma('secure_delete', { simple: true });
    assert.equal(readBack, mode === 'ON' ? 1 : 0,
      `secure_delete read back as ${readBack} after requesting ${mode}`);
    assert.equal(db.pragma('journal_mode', { simple: true }), 'wal');

    db.exec('CREATE TABLE probe (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
    db.prepare('INSERT INTO probe (id, body) VALUES (1, ?)').run(markerText + PADDING);
    // Start the three observations from a checkpointed main file: the marker is
    // committed, and the delete below writes to the WAL.
    db.pragma('wal_checkpoint(TRUNCATE)');

    db.prepare('DELETE FROM probe WHERE id = 1').run();
    const afterDelete = scanCopies(dbPath, marker, `${mode}-after-delete`, snapshots);
    observations.push({ point: 'after-delete', ...afterDelete });

    // TRUNCATE checkpoint in both modes, so a WAL that still holds the old page
    // cannot mask a difference between secure_delete ON and OFF.
    db.pragma('wal_checkpoint(TRUNCATE)');
    const afterCheckpoint = scanCopies(dbPath, marker, `${mode}-after-checkpoint`, snapshots);
    observations.push({ point: 'after-checkpoint', ...afterCheckpoint });
  } finally {
    db.close();
  }

  const afterClose = scanCopies(dbPath, marker, `${mode}-after-close`, snapshots);
  observations.push({ point: 'after-close', ...afterClose });

  fs.rmSync(dir, { recursive: true, force: true });
  return { mode, observations };
}

// Human-readable table: one row per (observation point, mode), listing which
// file carried the marker. Printed unconditionally so the run log is the record.
function printTable(results) {
  for (const { mode, observations } of results) {
    for (const obs of observations) {
      const where = Object.entries(obs)
        .filter(([key, value]) => key !== 'point' && value)
        .map(([key]) => key);
      console.log(`# secure_delete ${mode} @ ${obs.point}: ` +
        `${where.length ? `marker FOUND in ${where.join(', ')}` : 'marker NOT FOUND'}`);
    }
  }
}

test('config: config/database.js opens connections with secure_delete = ON', () => {
  const dir = makeWorkdir();
  try {
    const dbPath = path.join(dir, 'app.db');
    const out = execFileSync(process.execPath, ['-e', `
      const { initDatabase, getDb } = require('./config/database');
      initDatabase();
      const db = getDb();
      console.log(JSON.stringify({
        secure_delete: db.pragma('secure_delete', { simple: true }),
        journal_mode: db.pragma('journal_mode', { simple: true })
      }));
    `], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH,
        NODE_ENV: 'test',
        JWT_SECRET: 'secure-delete-test-secret-not-for-prod',
        KDF_FAKE_SALT_SECRET: 'secure-delete-test-fake-salt-secret',
        TOTP_ENC_KEY: 'secure-delete-test-totp-enc-secret',
        DB_PATH: dbPath,
        USER_DATA_ROOT: dir,
        GROUPS_ENABLED: 'false'
      },
      encoding: 'utf8'
    });
    const state = JSON.parse(out.trim().split('\n').pop());
    assert.equal(state.secure_delete, 1, 'initDatabase() must turn secure_delete ON');
    assert.equal(state.journal_mode, 'wal');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('secure_delete ON scrubs the deleted row after checkpoint; the OFF control still finds it', () => {
  const results = [runMode('ON'), runMode('OFF')];
  printTable(results);

  const byMode = Object.fromEntries(results.map((r) => [r.mode, r.observations]));
  const at = (mode, point) => byMode[mode].find((obs) => obs.point === point);

  // The control must observe the marker somewhere, otherwise the probe did not
  // write/read what it thinks it did and the comparison proves nothing.
  const offFound = POINTS.some((point) => anyFound(at('OFF', point)));
  assert.ok(offFound,
    'INCONCLUSIVE: secure_delete OFF never exposed the marker at any observation point; ' +
    'the probe is invalid, not the feature');

  // secure_delete ON: after the TRUNCATE checkpoint and after close the marker
  // must be gone from every file. (Before the checkpoint the main .db file can
  // still hold the pre-delete page - that observation is printed above and is
  // exactly why the checkpoint step exists.)
  assert.equal(anyFound(at('ON', 'after-checkpoint')), false,
    'secure_delete ON still leaves the marker after wal_checkpoint(TRUNCATE)');
  assert.equal(anyFound(at('ON', 'after-close')), false,
    'secure_delete ON still leaves the marker after the connection is closed');
});
