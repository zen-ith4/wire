// ROADMAP 13.2b: the Secret Key enforcement/server feature is shipped DARK
// behind SECRET_KEY_UPGRADE_ENABLED (default false; 13.3 flips the default and
// wires the UI). This test pins the flag-off contract and the source
// boundaries that keep 13.2b from leaking Secret Key state into ordinary
// accounts/flows:
//   1. with the flag off, new accounts have secret_key_enabled = 0 and
//      auth_scheme = 3, and no ordinary response carries Secret Key state
//      (new_secret_key, secret_key_required, secret_key_not_enabled, ...);
//   2. while the flag is off POST/PUT /api/me/secret-key (and the admin/auth
//      probes) are 404, while DELETE /api/me/secret-key stays mounted: 401
//      anonymous and post-auth 409 not_enabled for an account without a
//      Secret Key; GET /api/me/secret-key stays the generic profile 400, not
//      a Secret Key endpoint;
//   3. schema invariants hold even when the feature is dark: CHECK rejects any
//      non-zero secret_key_enabled or non-3 scheme, an INSERT of flag 1 is
//      refused, and a 0 -> 1 UPDATE needs an existing recovery_keys row;
//   4. the four Secret Key event kinds exist and are listed;
//   5. production code stays inside tight allowlists: secret_key_enabled only
//      in the schema/service/controller files that implement 13.2b,
//      secret_key_not_enabled only in services/recoveryLogin.service.js,
//      secret_key_required only there and in the 13.3d forced-recovery card
//      (public/js/core/auth.js), the new_secret_key field only in the
//      server recovery service and the client recovery-service, route-level
//      Secret Key endpoint mentions only in routes/me.routes.js (POST/PUT
//      behind constants.SECRET_KEY_UPGRADE_ENABLED, DELETE always mounted),
//      no removed design names
//      (new_secret_key_created / secretKeyCreated / secretKeyEnabled), and no
//      wildcard SELECT * FROM users.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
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
    // Explicitly flag-off so inherited shell env cannot turn the feature on
    // for this absence test; 13.3's default flip updates this contract.
    srv = await bootServer(dbPath, dir, { SECRET_KEY_UPGRADE_ENABLED: 'false' });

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
    assert.doesNotMatch(
        text,
        /secret_key_enabled|secretKeyEnabled|new_secret_key_created|secretKeyCreated|new_secret_key|secret_key_required|secret_key_not_enabled|secretKeyText|newSecretKey|secret_key\b/,
        `${where} must carry no Secret Key state: ${text.slice(0, 300)}`
    );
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

test('13.2b flag-off Secret Key: new accounts store secret_key_enabled 0 and every API response carries no Secret Key state', async () => {
    assert.equal(alice.register.status, 201);
    assertNoSecretKeyState(alice.register.body, 'POST /api/auth/register');

    // New account rows: registration, admin-create and the seeded admin.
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
        ['GET', '/api/admin/invites', bossToken, undefined],
        ['GET', '/api/admin/registration', bossToken, undefined],
    ];
    for (const [method, url, useToken, preset] of calls) {
        const r = preset ?? await srv.call(method, url, { token: useToken });
        assert.ok(r.status < 500, `${method} ${url} must not fail with ${r.status}: ${JSON.stringify(r.body)}`);
        assertNoSecretKeyState(r.body, `${method} ${url}`);
    }

    // Ordinary flag-off flows still work (recovery key GET above; identity-key
    // GET above) and do not reveal the dark feature.
    assert.equal(login.body.id > 0, true);
    assert.equal(login.body.auth_scheme, 3);

    // With SECRET_KEY_UPGRADE_ENABLED=false NEW exposure is off: POST/PUT are
    // not mounted at all and are ordinary 404s for both anonymous and
    // authenticated callers. DELETE (disable) stays mounted: anonymous is
    // 401, and an authenticated account without a Secret Key reaches the
    // post-auth 409 not_enabled state check. GET /api/me/secret-key falls
    // through to the generic /api/me/:userId profile route (400 invalid
    // username), exactly as before 13.2b — it is not a Secret Key endpoint.
    for (const method of ['POST', 'PUT']) {
        for (const useToken of [undefined, token]) {
            const r = await srv.call(method, '/api/me/secret-key', {
                token: useToken,
                body: method === 'DELETE' ? {} : {},
            });
            assert.equal(
                r.status,
                404,
                `${method} /api/me/secret-key (${useToken ? 'authed' : 'anonymous'}) must be unmounted while the flag is off (got ${r.status}: ${JSON.stringify(r.body)})`
            );
            assertNoSecretKeyState(r.body, `${method} /api/me/secret-key`);
        }
    }
    const anonDelete = await srv.call('DELETE', '/api/me/secret-key', { body: {} });
    assert.equal(anonDelete.status, 401, JSON.stringify(anonDelete.body));
    assertNoSecretKeyState(anonDelete.body, 'DELETE /api/me/secret-key anonymous');

    // Valid body shape so the mounted DELETE reaches the auth + state checks
    // (the account has no Secret Key, so the refusal is post-auth not_enabled).
    const testAuthKey = scheme3Credentials('alice-account-password', alice.salt, KDF_ITERATIONS).authKey;
    const disableBody = {
        current_auth_key: testAuthKey,
        new_auth_key: testAuthKey,
        new_kdf_salt: crypto.randomBytes(16).toString('base64'),
        new_kdf_iterations: KDF_ITERATIONS,
        expected_identity_public_key: crypto.randomBytes(32).toString('base64'),
        identity: {},
    };
    const disabled = await srv.call('DELETE', '/api/me/secret-key', { token, body: disableBody });
    assert.equal(disabled.status, 409, JSON.stringify(disabled.body));
    assert.equal(disabled.body.code, 'not_enabled');
    assert.equal(row("SELECT secret_key_enabled FROM users WHERE username = 'alice'").secret_key_enabled, 0);
    // Control: the same account's ordinary routes still work.
    assert.equal((await srv.call('GET', '/api/me/recovery-key', { token })).status, 200);
    for (const [method, url, useToken] of [
        ['GET', '/api/me/secret-key', token],
        ['POST', '/api/auth/secret-key', undefined],
        ['PUT', '/api/auth/secret-key', undefined],
        ['GET', '/api/admin/secret-key', bossToken],
        ['PUT', '/api/admin/secret-key', bossToken],
        ['DELETE', '/api/admin/secret-key', bossToken],
    ]) {
        const r = await srv.call(method, url, { token: useToken, body: method === 'GET' ? undefined : {} });
        assert.ok(
            r.status === 404 || (method === 'GET' && url === '/api/me/secret-key' && r.status === 400),
            `${method} ${url} must not exist while the flag is off (got ${r.status}: ${JSON.stringify(r.body)})`
        );
        assertNoSecretKeyState(r.body, `${method} ${url}`);
    }
});

test('13.2b Secret Key schema: rejects any non-zero secret_key_enabled, any non-3 scheme, and flag 1 without a recovery row', () => {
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

        // 13.2b triggers: a Secret Key never exists without its recovery path.
        assert.throws(
            () => d.prepare("INSERT INTO users (username, password_hash, auth_scheme, secret_key_enabled) VALUES ('skoninsert', 'x', 3, 1)").run(),
            /secret_key_enabled cannot be set on insert/i
        );
        assert.equal(d.prepare("SELECT COUNT(*) AS n FROM users WHERE username = 'skoninsert'").get().n, 0);
        assert.throws(
            () => d.prepare("UPDATE users SET secret_key_enabled = 1 WHERE username = 'alice'").run(),
            /secret_key_enabled requires a recovery_keys row/i
        );
        assert.deepEqual(
            { ...d.prepare("SELECT secret_key_enabled, auth_scheme FROM users WHERE username = 'alice'").get() },
            { secret_key_enabled: 0, auth_scheme: 3 }
        );
    } finally {
        d.close();
    }
});

test('13.2b flag-off Secret Key: event kinds are the four 13.2b kinds and production mentions stay within their allowlists', () => {
    assert.ok(Array.isArray(securityEvents.SECURITY_EVENT_KINDS));
    assert.deepEqual(
        securityEvents.SECURITY_EVENT_KINDS.filter((kind) => kind.includes('secret_key')).sort(),
        ['secret_key_disabled', 'secret_key_enabled', 'secret_key_recovery_reset', 'secret_key_rotated'],
        'exactly the four 13.2b Secret Key event kinds are registered'
    );

    // The flag default is false in the shipped example env, and the runtime
    // gate is the strict envFlags parser in config/constants.js (13.2c).
    assert.match(fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8'), /^SECRET_KEY_UPGRADE_ENABLED=false$/m);
    const constantsSource = fs.readFileSync(path.join(ROOT, 'config', 'constants.js'), 'utf8');
    assert.match(constantsSource, /readSecretKeyUpgradeEnabled\(\)/);
    assert.match(constantsSource, /SECRET_KEY_UPGRADE_ENABLED:\s*secretKeyUpgradeEnabled/);
    assert.doesNotMatch(constantsSource, /process\.env\.SECRET_KEY_UPGRADE_ENABLED\s*===\s*'true'/);

    const scanRoots = ['public', 'controllers', 'services', 'routes', 'electron-client', 'utils', 'database', 'config'];
    // secret_key_enabled: only the 13.2b schema/event/service/controller files
    // may read, set or return it (the flag-off default response omits it).
    const allowedFlagFiles = new Set([
        'database/tables/users.tabels.js',
        'database/migrations.js',
        'database/schemeGuard.js',
        'database/credentialSchema.js',
        'services/secretKey.service.js',
        'services/recoveryKey.service.js',
        'services/recoveryLogin.service.js',
        'services/securityEvents.service.js',
        'controllers/me.controller.js',
    ]);
    // The recovery-login refusal codes are server-side only, except that
    // 13.3d's forced-recovery card in auth.js matches secret_key_required to
    // open the new-Secret-Key screen. secret_key_not_enabled stays server-only.
    const allowedRequiredCodeFiles = new Set([
        'services/recoveryLogin.service.js',
        'public/js/core/auth.js',
    ]);
    const allowedNotEnabledCodeFiles = new Set(['services/recoveryLogin.service.js']);
    // The optional new_secret_key field exists only on the server recovery
    // login payload and in the client's forced-recovery retry.
    const allowedNewSecretKeyFiles = new Set([
        'services/recoveryLogin.service.js',
        'public/js/crypto/recovery-service.js',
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

            // Removed 13.2a/design names must never come back anywhere.
            if (/new_secret_key_created|secretKeyCreated|secretKeyEnabled/.test(source)) {
                offenders.push({ file: posix, reason: 'mentions a removed Secret Key design name' });
            }
            if (/secret_key_enabled/.test(source) && !allowedFlagFiles.has(posix)) {
                offenders.push({ file: posix, reason: 'mentions secret_key_enabled outside the 13.2b allowlist' });
            }
            if (/secret_key_required/.test(source) && !allowedRequiredCodeFiles.has(posix)) {
                offenders.push({ file: posix, reason: 'mentions secret_key_required outside the server recovery service and the 13.3d forced-recovery card' });
            }
            if (/secret_key_not_enabled/.test(source) && !allowedNotEnabledCodeFiles.has(posix)) {
                offenders.push({ file: posix, reason: 'mentions secret_key_not_enabled outside the server recovery service' });
            }
            if (/new_secret_key\b/.test(source) && !allowedNewSecretKeyFiles.has(posix)) {
                offenders.push({ file: posix, reason: 'mentions new_secret_key outside the server/client recovery services' });
            }
            if (posix.startsWith('routes/') && /secret[-_]?key/i.test(source) && posix !== 'routes/me.routes.js') {
                offenders.push({ file: posix, reason: 'route outside routes/me.routes.js mentions a Secret Key endpoint' });
            }
            if (posix.startsWith('public/') && /\/api\/me\/secret-key|secret-key-settings/.test(source) && posix !== 'public/js/crypto/secret-key-service.js') {
                offenders.push({ file: posix, reason: 'production client file outside the service module references the Secret Key endpoint' });
            }
            if (/SELECT\s+\*\s+FROM\s+users\b/i.test(source)) {
                offenders.push({ file: posix, reason: 'wildcard users select would read secret_key_enabled' });
            }
        }
    };
    for (const root of scanRoots) walk(root);
    assert.deepEqual(offenders, [], `production code escaped its 13.2b Secret Key allowlists: ${JSON.stringify(offenders)}`);

    // routes/me.routes.js mounts POST/PUT ONLY inside the flag gate; DELETE
    // stays mounted unconditionally with the same auth + limiter chain (the
    // 13.2c kill-switch-for-new-exposure contract). The service module must
    // be the only production client caller of those endpoints.
    const meRoutes = fs.readFileSync(path.join(ROOT, 'routes', 'me.routes.js'), 'utf8');
    assert.match(meRoutes, /SECRET_KEY_UPGRADE_ENABLED/);
    const flagBlock = meRoutes.match(/if\s*\(\s*constants\.SECRET_KEY_UPGRADE_ENABLED\s*\)\s*\{([\s\S]*?)\n\}/);
    assert.ok(flagBlock, 'routes/me.routes.js must keep the SECRET_KEY_UPGRADE_ENABLED gate');
    for (const method of ['post', 'put']) {
        assert.match(flagBlock[1], new RegExp(`\\.${method}\\([\\s\\S]*?['"]\\/secret-key['"]`), `routes/me.routes.js must mount ${method.toUpperCase()} /secret-key behind the flag`);
    }
    assert.doesNotMatch(flagBlock[1], /\.delete\(/, 'DELETE /secret-key must stay unmounted-independent of the flag');
    const deleteRoute = meRoutes.match(/router\.delete\(\s*['"]\/secret-key['"],\s*authenticate,\s*secretKeySettingsRateLimiter,\s*asyncHandler\(disableSecretKey\)/);
    assert.ok(deleteRoute, 'DELETE /secret-key must be mounted unconditionally with authenticate + secretKeySettingsRateLimiter');
    assert.ok(meRoutes.indexOf(deleteRoute[0]) > flagBlock.index + flagBlock[0].length, 'DELETE /secret-key must be mounted outside the flag gate');
    const clientService = fs.readFileSync(path.join(ROOT, 'public', 'js', 'crypto', 'secret-key-service.js'), 'utf8');
    assert.match(clientService, /\/api\/me\/secret-key/);
    assert.doesNotMatch(clientService, /new_secret_key_created|secretKeyCreated/);
});
