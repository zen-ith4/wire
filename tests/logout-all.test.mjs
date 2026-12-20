// tests/logout-all.test.mjs
//
// Roadmap R7.1: "Sign out of all devices" — bumpTokenVersion revokes
// every session token minted before it and records a security event
// in the same transaction.

import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-logout-all-'));
process.env.NODE_ENV = 'development';
process.env.HOST = '127.0.0.1';
process.env.DB_PATH = path.join(tmp, 'logout-all.db');
process.env.JWT_SECRET = 'f'.repeat(48);
process.env.USER_DATA_ROOT = path.join(tmp, 'user-data');
process.env.CHAT_UPLOAD_DIR = path.join(tmp, 'chat');
process.env.DM_UPLOAD_DIR = path.join(tmp, 'dm');
process.env.GROUP_UPLOAD_DIR = path.join(tmp, 'group');
process.env.AVATAR_DIR = path.join(tmp, 'avatars');
process.env.BANNER_DIR = path.join(tmp, 'banners');

const { initDatabase, getDb } = require(path.join(ROOT, 'config/database.js'));
const users = require(path.join(ROOT, 'services/user.service.js'));
const { listSecurityEvents } = require(path.join(ROOT, 'services/securityEvents.service.js'));

before(() => initDatabase());

beforeEach(() => {
    getDb().prepare('DELETE FROM users').run();
    getDb().prepare('DELETE FROM user_security_events').run();
});

after(() => {
    getDb().close();
    fs.rmSync(tmp, { recursive: true, force: true });
});

function user(id) {
    getDb()
        .prepare('INSERT INTO users (id, username, password_hash) VALUES (?, ?, ?)')
        .run(id, `u${id}`, 'x');
    return id;
}

test('bumpTokenVersion increments token_version and records logout_all', () => {
    user(1);
    assert.equal(users.bumpTokenVersion(1), 1);
    assert.equal(
        getDb().prepare('SELECT token_version FROM users WHERE id = 1').get().token_version,
        1
    );
    const events = listSecurityEvents(1);
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'logout_all');
});

test('bumpTokenVersion is repeatable — each call revokes again', () => {
    user(2);
    assert.equal(users.bumpTokenVersion(2), 1);
    assert.equal(users.bumpTokenVersion(2), 2);
});

test('bumpTokenVersion returns null for an unknown user', () => {
    assert.equal(users.bumpTokenVersion(999), null);
});
