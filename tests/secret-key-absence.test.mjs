// ROADMAP 13.2a: scheme 3 is live for every account, but the Secret Key
// feature itself is 13.2b. This test pins what "no Secret Key yet" means:
//   1. every new account row has secret_key_enabled = 0 and auth_scheme = 3;
//   2. no API response inspected here carries a Secret Key field;
//   3. no Secret Key endpoint or security-event kind exists;
//   4. production code neither reads, sets nor returns secret_key_enabled
//      outside the schema/startup guard, and never mentions
//      new_secret_key_created;
//   5. the schema CHECK rejects any other secret_key_enabled value and the
//      auth_scheme CHECK rejects scheme 2.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { Database, assertFixtureUntouched, cleanupTmp, tmpDir } from './credentials/_fixture.mjs';
import { bootServer } from './credentials/_server.mjs';
import { scheme3Credentials, registerPayload, KDF_ITERATIONS } from './helpers/scheme3.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const securityEvents = require(path.join(ROOT, 'services', 'securityEvents.service.js'));

let srv, dbPath, dir, alice, bossToken, newHire;

const row = (sql, ...args) => {
    const d = new Database(dbPath, { readonly: true });
    try { return d.prepare(sql).get(...args); } finally { d.close(); }
};

before(async () => {
    dir = tmpDir();
    dbPath = path.join(dir, 'absence.db');
    srv = await bootServer(dbPath, dir, {});

    const reg = registerPayload('alice', 'alice@x.invalid', 'alice-account-password');
    alice = { ...reg, register: await srv.call('POST', '/api/auth/register', { body: reg.body }) };

    const bossReg = registerPayload('boss', 'boss@x.invalid', 'boss-account-password');
    await srv.call('POST', '/api/auth/register', { body: bossReg.body });
    const d = new Database(dbPath);
    d.prepare("UPDATE users SET is_admin = 1 WHERE username = 'boss'").run();
    d.close();
    bossToken = (await srv.call('POST', '/api/auth/login', { body: { username: 'boss', auth_key: bossReg.authKey } })).body.token;

    const hire = scheme3Credentials('temporary-password-for-hire');
    newHire = { authKey: hire.authKey, salt: hire.salt, body: {
        username: 'newhire', email: 'newhire@x.invalid',
        auth_key: hire.authKey, kdf_salt: hire.salt, kdf_iterations: KDF_ITERATIONS,
    } };
});

after(async () => {
    await srv?.stop();
    cleanupTmp();
    assertFixtureUntouched();
});

/** Every object key and raw JSON text must be free of Secret Key state. */
function assertNoSecretKeyState(body, where) {
    const text = JSON.stringify(body ?? null);
    assert.doesNotMatch(text, /secret_key_enabled|secretKeyEnabled|new_secret_key_created|secretKeyCreated|secret_key\b/, `${where} must carry no Secret Key state: ${text.slice(0, 300)}`);
    const visit = (value, at) => {
        if (Array.isArray(value)) {
            value.forEach((item, i) => visit(item, `${at}[${i}]`));
        } else if (value && typeof value === 'object') {
            for (const [key, child] of Object.entries(value)) {
                assert.doesNotMatch(key, /secret.?key/i, `${where}${at}.${key} must not be a Secret Key field`);
                visit(child, `${at}.${key}`);
            }
        }
    };
    visit(body, '');
}

test('13.2a absent Secret Key: new accounts store secret_key_enabled 0 and every API response carries no Secret Key field', async () => {
    // Register response is already captured.
    assert.equal(alice.register.status, 201);
    assertNoSecretKeyState(alice.register.body, 'POST /api/auth/register');

    // New account rows: registration, admin-create and the seeded admin (if any).
    for (const username of ['alice', 'boss']) {
        const r = row('SELECT auth_scheme, secret_key_enabled FROM users WHERE username = ?', username);
        assert.deepEqual({ ...r }, { auth_scheme: 3, secret_key_enabled: 0 }, `${username} must be a scheme-3 account with no Secret Key`);
    }
    const created = await srv.call('POST', '/api/admin/users', { token: bossToken, body: newHire.body });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assertNoSecretKeyState(created.body, 'POST /api/admin/users');
    assert.equal(row("SELECT secret_key_enabled FROM users WHERE username = 'newhire'").secret_key_enabled, 0);

    const login = await srv.call('POST', '/api/auth/login', { body: { username: 'alice', auth_key: alice.authKey } });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    assertNoSecretKeyState(login.body, 'POST /api/auth/login');
    const token = login.body.token;

    const unknownKdf = await srv.call('GET', '/api/auth/kdf-params?username=ghost');
    const calls = [
        ['GET', '/api/auth/config', undefined, undefined],
        ['GET', '/api/auth/kdf-params?username=alice', undefined, undefined],
        ['GET', '/api/auth/kdf-params?username=ghost', undefined, unknownKdf],
        ['GET', '/api/version', undefined, undefined],
        ['GET', '/api/me', token, undefined],
        ['GET', '/api/me/kdf-params', token, undefined],
        ['GET', '/api/me/identity-key', token, undefined],
        ['GET', '/api/me/recovery-key', token, undefined],
        ['GET', '/api/me/security-events', token, undefined],
        ['GET', '/api/settings/security', token, undefined],
        ['GET', '/api/settings/privacy', token, undefined],
        ['GET', '/api/admin/users', bossToken, undefined],
        ['GET', '/api/admin/credentials/status', bossToken, undefined],
        ['GET', '/api/admin/invites', bossToken, undefined],
        ['GET', '/api/admin/registration', bossToken, undefined],
    ];
    for (const [method, url, useToken, preset] of calls) {
        const r = preset ?? await srv.call(method, url, { token: useToken });
        assert.ok(r.status < 500, `${method} ${url} must not fail with ${r.status}: ${JSON.stringify(r.body)}`);
        assertNoSecretKeyState(r.body, `${method} ${url}`);
    }

    // No Secret Key endpoint exists yet (any method, authenticated or not).
    for (const [method, url, useToken] of [
        ['GET', '/api/me/secret-key', token],
        ['PUT', '/api/me/secret-key', token],
        ['DELETE', '/api/me/secret-key', token],
        ['POST', '/api/auth/secret-key', undefined],
        ['GET', '/api/admin/secret-key', bossToken],
        ['PUT', '/api/admin/secret-key', bossToken],
    ]) {
        const r = await srv.call(method, url, { token: useToken, body: method === 'GET' ? undefined : {} });
        // GET /api/me/secret-key falls through to the generic /api/me/:userId
        // profile route (400 invalid username); it is still not a Secret Key
        // endpoint. Every other shape must be an ordinary 404.
        assert.ok(
            r.status === 404 || (method === 'GET' && url === '/api/me/secret-key' && r.status === 400),
            `${method} ${url} must not exist yet (got ${r.status}: ${JSON.stringify(r.body)})`
        );
        assertNoSecretKeyState(r.body, `${method} ${url}`);
    }
});

test('13.2a absent Secret Key: schema rejects any non-zero secret_key_enabled and any scheme other than 3', () => {
    const d = new Database(dbPath);
    try {
        const info = d.prepare('PRAGMA table_info(users)').all();
        const byName = Object.fromEntries(info.map((c) => [c.name, c]));
        assert.equal(Number(byName.secret_key_enabled.dflt_value), 0);
        assert.equal(Number(byName.auth_scheme.dflt_value), 3);

        const before = d.prepare("SELECT secret_key_enabled, auth_scheme FROM users WHERE username = 'alice'").get();
        assert.deepEqual({ ...before }, { secret_key_enabled: 0, auth_scheme: 3 });
        assert.throws(
            () => d.prepare("UPDATE users SET secret_key_enabled = 2 WHERE username = 'alice'").run(),
            /CHECK constraint failed/i
        );
        assert.throws(
            () => d.prepare("UPDATE users SET secret_key_enabled = NULL WHERE username = 'alice'").run(),
            /NOT NULL constraint failed/i
        );
        assert.throws(
            () => d.prepare("INSERT INTO users (username, password_hash, auth_scheme) VALUES ('scheme4row', 'x', 4)").run(),
            /CHECK constraint failed/i
        );
        assert.throws(
            () => d.prepare("UPDATE users SET auth_scheme = 2 WHERE username = 'alice'").run(),
            /downgrade refused|CHECK constraint failed/i
        );
        assert.deepEqual(
            { ...d.prepare("SELECT secret_key_enabled, auth_scheme FROM users WHERE username = 'alice'").get() },
            { secret_key_enabled: 0, auth_scheme: 3 }
        );
    } finally {
        d.close();
    }
});

test('13.2a absent Secret Key: no event kind, route or production read/write of the flag exists', () => {
    assert.ok(Array.isArray(securityEvents.SECURITY_EVENT_KINDS));
    assert.deepEqual(
        securityEvents.SECURITY_EVENT_KINDS.filter((kind) => /secret.?key/.test(kind)),
        [],
        'no Secret Key security-event kind yet'
    );

    const scanRoots = ['public', 'controllers', 'services', 'routes', 'electron-client', 'utils', 'database', 'config'];
    const allowedFlagFiles = new Set([
        'database/tables/users.tabels.js',
        'database/migrations.js',
        'database/schemeGuard.js',
    ]);
    const offenders = [];
    const walk = (relative) => {
        const absolute = path.join(ROOT, relative);
        if (!fs.existsSync(absolute)) return;
        for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
            if (['node_modules', '.git', 'coverage', '.cache'].includes(entry.name)) continue;
            const child = path.join(relative, entry.name);
            if (entry.isDirectory()) {
                walk(child);
                continue;
            }
            if (!['.js', '.mjs', '.cjs', '.html', '.json'].includes(path.extname(entry.name))) continue;
            const source = fs.readFileSync(path.join(ROOT, child), 'utf8');
            const posix = child.split(path.sep).join('/');
            if (/new_secret_key_created|secretKeyCreated|secret_key_enabled|secretKeyEnabled/.test(source)) {
                if (!allowedFlagFiles.has(posix) || /new_secret_key_created|secretKeyCreated|secretKeyEnabled/.test(source)) {
                    offenders.push({ file: posix, reason: 'mentions Secret Key flag/field' });
                }
            }
            if (posix.startsWith('routes/') && /secret[-_]?key/i.test(source)) {
                offenders.push({ file: posix, reason: 'route mentions a Secret Key endpoint' });
            }
            if (/SELECT\s+\*\s+FROM\s+users\b/i.test(source)) {
                offenders.push({ file: posix, reason: 'wildcard users select would read secret_key_enabled' });
            }
        }
    };
    for (const root of scanRoots) walk(root);
    assert.deepEqual(offenders, [], `production code must not read/set/return Secret Key state yet: ${JSON.stringify(offenders)}`);
});
