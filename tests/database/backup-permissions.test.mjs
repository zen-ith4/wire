// tests/database/backup-permissions.test.mjs
//
// database/backup.js writes unencrypted VACUUM INTO copies of the whole
// database. They must not be world-readable: after creation each backup
// is chmodded 0600 on POSIX (best effort, skipped on Windows).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Database, FIXTURE_DB } from '../credentials/_fixture.mjs';
import { backupBeforeCredentialMigration, backupBeforeDmMinVersionDrop } from '../../database/backup.js';

function tmpScratch() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'wire-backup-perm-'));
}

function modeOf(p) {
    return fs.statSync(p).mode & 0o777;
}

test('F12 pre-migration backup is created with mode 0600', (t) => {
    if (process.platform === 'win32') return t.skip('POSIX-only permission bits');
    const dir = tmpScratch();
    try {
        const dbPath = path.join(dir, 'legacy.db');
        fs.copyFileSync(FIXTURE_DB, dbPath);
        const db = new Database(dbPath, { readonly: false });
        const target = backupBeforeCredentialMigration(db, dbPath);
        db.close();
        assert.ok(target && fs.existsSync(target), 'backup was written');
        assert.equal(modeOf(target), 0o600, `backup mode must be 0600, got 0o${modeOf(target).toString(8)}`);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

function prevDb(dir) {
    const dbPath = path.join(dir, 'prev.db');
    const db = new Database(dbPath, { readonly: false });
    db.exec(`
        CREATE TABLE users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL UNIQUE,
            password_hash TEXT NOT NULL,
            dm_e2ee_min_version INTEGER NOT NULL DEFAULT 1
        );
        INSERT INTO users (username, password_hash, dm_e2ee_min_version) VALUES ('keeper', 'hash', 2);
    `);
    return { db, dbPath };
}

test('pre-dm-min-version-drop backup is 0600', (t) => {
    if (process.platform === 'win32') return t.skip('POSIX-only permission bits');
    const dir = tmpScratch();
    try {
        const { db, dbPath } = prevDb(dir);
        const target = backupBeforeDmMinVersionDrop(db, dbPath);
        db.close();
        assert.ok(target && fs.existsSync(target), 'pre-drop backup was written');
        assert.equal(modeOf(target), 0o600, `backup mode must be 0600, got 0o${modeOf(target).toString(8)}`);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('backup file is never wider than 0600, even with the chmod fallback disabled', (t) => {
    if (process.platform === 'win32') return t.skip('POSIX-only permission bits');
    const dir = tmpScratch();
    const realChmodSync = fs.chmodSync;
    try {
        // Disable the after-the-fact chmod: the 0600 must then come from
        // the temporary umask(077) around VACUUM INTO alone, i.e. the
        // file never exists with a wider mode.
        fs.chmodSync = () => {};
        const { db, dbPath } = prevDb(dir);
        const target = backupBeforeDmMinVersionDrop(db, dbPath);
        db.close();
        assert.ok(target && fs.existsSync(target), 'backup was written');
        assert.equal(modeOf(target), 0o600, `with chmod stubbed the mode must still be 0600, got 0o${modeOf(target).toString(8)}`);
    } finally {
        fs.chmodSync = realChmodSync;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
