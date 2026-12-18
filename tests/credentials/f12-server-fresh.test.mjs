// B2: the REAL server on a FRESH database: new accounts are scheme 3 from the start.
// Scheme-3 clean break: auth_scheme = 3, KDF labels Wire-Auth-v3 / Wire-Identity-Wrap-v3,
// identity version 3. No scheme-1/2 legacy path exists.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Database, assertFixtureUntouched, cleanupTmp, tmpDir } from './_fixture.mjs';
import { bootServer } from './_server.mjs';
import { scheme3Credentials, KDF_ITERATIONS } from '../helpers/scheme3.mjs';

let srv, dbPath;
before(async () => {
    const dir = tmpDir();
    dbPath = path.join(dir, 'fresh.db');
    srv = await bootServer(dbPath, dir);
});
after(async () => { await srv?.stop(); cleanupTmp(); assertFixtureUntouched(); });

test('fresh DB: register with auth_key, kdf-params serves the real salt, login works, raw password never does', async () => {
    const salt = scheme3Credentials('fresh-account-password').salt;
    const { authKey } = scheme3Credentials('fresh-account-password', salt);
    const reg = await srv.call('POST', '/api/auth/register', { body: { username: 'freshy', email: 'f@x.invalid', auth_key: authKey, kdf_salt: salt, kdf_iterations: KDF_ITERATIONS } });
    assert.equal(reg.status, 201);
    assert.deepEqual((await srv.call('GET', '/api/auth/kdf-params?username=freshy')).body, { scheme: 3, salt, iterations: KDF_ITERATIONS });
    const ok = await srv.call('POST', '/api/auth/login', { body: { username: 'freshy', auth_key: authKey } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.credential_migration, undefined);
    assert.equal((await srv.call('POST', '/api/auth/login', { body: { username: 'freshy', password: 'fresh-account-password' } })).status, 401);
    assert.equal((await srv.call('POST', '/api/auth/login', { body: { username: 'freshy', password: authKey } })).status, 401);
    // a scheme-3 account cannot use the legacy migrate endpoint
    const m = await srv.call('POST', '/api/auth/migrate-credentials', { token: ok.body.token, body: { ticket: 'x'.repeat(43), auth_key: authKey, kdf_salt: salt, kdf_iterations: KDF_ITERATIONS } });
    assert.equal(m.status, 409);
});

test('fresh DB: unknown user and wrong auth_key give the same answer', async () => {
    const k = scheme3Credentials('x'.repeat(12), scheme3Credentials('x'.repeat(12)).salt).authKey;
    const a = await srv.call('POST', '/api/auth/login', { body: { username: 'freshy', auth_key: k } });
    const b = await srv.call('POST', '/api/auth/login', { body: { username: 'ghost', auth_key: k } });
    assert.equal(a.status, 401);
    assert.deepEqual(a, b);
});

test('fresh DB: schema has no legacy rows and no tickets', () => {
    const d = new Database(dbPath, { readonly: true });
    assert.equal(d.prepare('SELECT COUNT(*) AS n FROM users WHERE auth_scheme = 1').get().n, 0);
    assert.equal(d.prepare('SELECT COUNT(*) AS n FROM users WHERE auth_scheme = 3').get().n, 1);
    assert.equal(d.prepare('SELECT COUNT(*) AS n FROM auth_migration_tickets').get().n, 0);
    d.close();
});
