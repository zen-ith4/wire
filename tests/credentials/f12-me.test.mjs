// B3: change password (scheme 3 only, fresh salt, atomic with the identity re-wrap),
// write-once identity creation, explicit CAS-protected key rotation.
// Real server on a FRESH database; every account is scheme 3 from the start.
// Legacy-only cases (must-migrate-first, v1 identity, scheme-1 login) are removed
// by the clean break: there are no scheme-1 accounts and no migration path.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { Database, assertFixtureUntouched, cleanupTmp, tmpDir } from './_fixture.mjs';
import { bootServer } from './_server.mjs';
import { scheme3Credentials, scheme3Identity, unwrapScheme3Identity, KDF_ITERATIONS, IDENTITY_KDF_NAME } from '../helpers/scheme3.mjs';

let srv, dbPath;
let ffCounter = 100;
const row = (sql, ...a) => { const d = new Database(dbPath, { readonly: true }); try { return d.prepare(sql).get(...a); } finally { d.close(); } };
const all = (sql, ...a) => { const d = new Database(dbPath, { readonly: true }); try { return d.prepare(sql).all(...a); } finally { d.close(); } };

before(async () => {
    const dir = tmpDir();
    dbPath = path.join(dir, 'fresh.db');
    srv = await bootServer(dbPath, dir);
});
after(async () => { await srv?.stop(); cleanupTmp(); assertFixtureUntouched(); });

const putPw = (s, body) => srv.call('PUT', '/api/me/password', { token: s.token, body });
const putIdentity = (token, body) => srv.call('PUT', '/api/me/identity-key', { token, body });
const rotate = (token, body) => srv.call('POST', '/api/me/identity-key/rotate', { token, body });
const newX25519 = () => {
    const kp = crypto.generateKeyPairSync('x25519');
    return {
        pkcs8: kp.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
        pub: Buffer.from(kp.publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64'),
    };
};

/** Register a fresh scheme-3 user and return a session {token, authKey, salt, iterations}. */
async function freshUser(username, password = 'a-long-enough-password') {
    const c = scheme3Credentials(password);
    ffCounter++;
    const reg = await srv.call('POST', '/api/auth/register', {
        body: { username, email: `${username}@x.invalid`, auth_key: c.authKey, kdf_salt: c.salt, kdf_iterations: KDF_ITERATIONS },
        headers: { 'x-forwarded-for': `127.0.1.${ffCounter}` },
    });
    assert.equal(reg.status, 201, `register ${username}: ${reg.status} ${JSON.stringify(reg.body)}`);
    const login = await srv.call('POST', '/api/auth/login', { body: { username, auth_key: c.authKey } });
    assert.equal(login.status, 200);
    return { token: login.body.token, authKey: c.authKey, salt: c.salt, iterations: KDF_ITERATIONS, username, password };
}

/** Build a scheme-3 PUT /me/password body (optionally with an identity wrapper).
 * The identity wrapper is always wrapped under the SAME salt as new_kdf_salt,
 * which is what validateIdentityV3 requires. */
function pwBody(session, newPassword, pkcs8, publicKey, opts = {}) {
    const c = scheme3Credentials(newPassword, opts.keepSalt ? session.salt : undefined);
    const body = {
        current_auth_key: session.authKey,
        new_auth_key: c.authKey,
        new_kdf_salt: c.salt,
        new_kdf_iterations: KDF_ITERATIONS,
    };
    if (pkcs8) body.identity = scheme3Identity(pkcs8, publicKey, newPassword, IDENTITY_KDF_NAME, null, c.salt);
    return body;
}

test('change password: success re-wraps the SAME private key under a fresh salt; old credentials die', async () => {
    const s = await freshUser('alice');
    const k = newX25519();
    await putIdentity(s.token, scheme3Identity(k.pkcs8, k.pub, s.password, IDENTITY_KDF_NAME, null, s.salt));
    const before = row('SELECT * FROM identity_keys WHERE user_id = (SELECT id FROM users WHERE username = ?)', s.username);

    const c = pwBody(s, 'alice-brand-new-password', k.pkcs8, k.pub);
    const r = await putPw(s, c);
    assert.equal(r.status, 200, JSON.stringify(r.body));

    const u = row('SELECT kdf_salt, kdf_iterations, auth_scheme FROM users WHERE username = ?', s.username);
    assert.equal(u.kdf_salt, c.new_kdf_salt);
    assert.notEqual(u.kdf_salt, s.salt);
    assert.equal(u.auth_scheme, 3);

    const id = row('SELECT * FROM identity_keys WHERE user_id = (SELECT id FROM users WHERE username = ?)', s.username);
    assert.equal(id.public_key, before.public_key, 'public key unchanged');
    assert.equal(id.salt, c.new_kdf_salt, 'identity wrapped under the account salt');
    const wrapped = { encryptedPrivateKey: id.encrypted_private_key, iv: id.iv, salt: id.salt, kdfParams: JSON.parse(id.kdf_params) };
    assert.equal(unwrapScheme3Identity(wrapped, 'alice-brand-new-password'), k.pkcs8);
    assert.throws(() => unwrapScheme3Identity(wrapped, s.password), 'old password must not unwrap the new wrapper');

    assert.equal((await srv.call('POST', '/api/auth/login', { body: { username: s.username, auth_key: s.authKey } })).status, 401, 'old authKey is dead');
    assert.equal((await srv.call('POST', '/api/auth/login', { body: { username: s.username, auth_key: c.new_auth_key } })).status, 200);
    const kdf = await srv.call('GET', '/api/auth/kdf-params?username=' + s.username);
    assert.equal(kdf.body.salt, c.new_kdf_salt);
});

test('change password: rejects raw passwords, wrong current key, salt reuse, missing/misbound identity', async () => {
    const s = await freshUser('bob');
    const k = newX25519();
    await putIdentity(s.token, scheme3Identity(k.pkcs8, k.pub, s.password, IDENTITY_KDF_NAME, null, s.salt));
    const ok = pwBody(s, 'bob-brand-new-password', k.pkcs8, k.pub);
    const snap = () => JSON.stringify([row('SELECT * FROM users WHERE username = ?', s.username), row('SELECT * FROM identity_keys WHERE user_id = (SELECT id FROM users WHERE username = ?)', s.username)]);
    const before = snap();

    const raw = await putPw(s, { current_password: s.password, new_password: 'whatever-whatever' });
    assert.equal(raw.status, 400);
    assert.equal(raw.body.code, 'raw_password_rejected');

    assert.equal((await putPw(s, { ...ok, current_auth_key: scheme3Credentials('not-the-password', s.salt).authKey })).status, 401);
    assert.equal((await putPw(s, { ...ok, new_auth_key: 'short' })).status, 400);
    assert.equal((await putPw(s, pwBody(s, 'x-x-x-x-x-x-x-x', k.pkcs8, k.pub, { keepSalt: true }))).status, 400, 'salt must be fresh');
    assert.equal((await putPw(s, { ...ok, identity: undefined })).status, 400, 'identity required when the account has one');
    assert.equal((await putPw(s, { ...ok, identity: { ...ok.identity, salt: s.salt } })).status, 400, 'identity must use the NEW salt');
    assert.equal((await putPw(s, { ...ok, identity: { ...ok.identity, version: 1 } })).status, 400);
    assert.equal(snap(), before, 'every rejection left the database untouched');

    const d = new Database(dbPath);
    d.exec("CREATE TRIGGER t_boom BEFORE UPDATE ON identity_keys BEGIN SELECT RAISE(ABORT, 'boom'); END");
    d.close();
    const boom = await putPw(s, ok);
    assert.equal(boom.status, 500);
    const d2 = new Database(dbPath); d2.exec('DROP TRIGGER t_boom'); d2.close();
    assert.equal(snap(), before, 'password not changed when the identity could not be re-wrapped');
    assert.equal((await srv.call('POST', '/api/auth/login', { body: { username: s.username, auth_key: s.authKey } })).status, 200);
    assert.equal((await putPw(s, ok)).status, 200, 'and it works once the failure is gone');
});

test('change password without an identity (carol): works; inventing an identity here is refused', async () => {
    const s = await freshUser('carol');
    const k = newX25519();
    const withId = pwBody(s, 'carol-new-password-1', k.pkcs8, k.pub);
    assert.equal((await putPw(s, withId)).status, 400, 'inventing an identity here is refused');
    const plain = pwBody(s, 'carol-new-password-2');
    assert.equal((await putPw(s, plain)).status, 200);
    assert.equal(row('SELECT COUNT(*) AS n FROM identity_keys WHERE user_id = (SELECT id FROM users WHERE username = ?)', s.username).n, 0);
});

test('write-once creation on an account with no identity (carol), refusing a second write and wrong wrappers', async () => {
    const s = await freshUser('carol2');
    const token = s.token;
    const k = newX25519();
    const w = scheme3Identity(k.pkcs8, k.pub, s.password, IDENTITY_KDF_NAME, null, s.salt);
    assert.equal((await putIdentity(token, { ...w, version: 1, kdf: 'PBKDF2-SHA-256+HKDF-SHA-256' })).status, 400, 'v1 wrapper refused for a scheme-3 account');
    assert.equal((await putIdentity(token, { ...w, salt: scheme3Credentials('x').salt })).status, 400, 'wrapper must use the account salt');
    assert.equal((await putIdentity(token, { ...w, publicKey: 'AAAA' })).status, 400);
    assert.equal((await putIdentity(token, w)).status, 200);

    const k2 = newX25519();
    const w2 = scheme3Identity(k2.pkcs8, k2.pub, s.password, IDENTITY_KDF_NAME, null, s.salt);
    const again = await putIdentity(token, w2);
    assert.equal(again.status, 409);
    assert.equal(again.body.code, 'identity_exists');
    assert.equal(row('SELECT public_key FROM identity_keys WHERE user_id = (SELECT id FROM users WHERE username = ?)', s.username).public_key, k.pub, 'first key stays');

    const g = await srv.call('GET', '/api/me/identity-key', { token });
    assert.equal(g.body.version, 3);
    assert.ok(g.body.updatedAt);
});

test('rotation: needs the password, CAS on key + updated_at, logs every rotation, no UI needed', async () => {
    const s = await freshUser('frank');
    const k = newX25519();
    await putIdentity(s.token, scheme3Identity(k.pkcs8, k.pub, s.password, IDENTITY_KDF_NAME, null, s.salt));
    const cur = await srv.call('GET', '/api/me/identity-key', { token: s.token });
    assert.equal(cur.status, 200);

    const fresh = newX25519();
    const w = scheme3Identity(fresh.pkcs8, fresh.pub, s.password, IDENTITY_KDF_NAME, null, s.salt);
    const body = { current_auth_key: s.authKey, expected_public_key: cur.body.publicKey, expected_updated_at: cur.body.updatedAt, identity: w };

    assert.equal((await srv.call('POST', '/api/me/identity-key/rotate', { body })).status, 401, 'needs a session');
    assert.equal((await rotate(s.token, { ...body, current_auth_key: undefined })).status, 400);
    assert.equal((await rotate(s.token, { ...body, current_auth_key: scheme3Credentials('nope-nope-nope', s.salt).authKey })).status, 401);
    assert.equal((await rotate(s.token, { ...body, expected_public_key: newX25519().pub })).status, 409);
    assert.equal((await rotate(s.token, { ...body, expected_updated_at: '2000-01-01 00:00:00' })).status, 409);
    assert.equal((await rotate(s.token, { ...body, identity: { ...w, salt: scheme3Credentials('x').salt } })).status, 400);
    assert.equal((await rotate(s.token, { ...body, identity: { ...w, publicKey: cur.body.publicKey } })).status, 400, 'same key is not a rotation');
    assert.equal(row('SELECT public_key FROM identity_keys WHERE user_id = (SELECT id FROM users WHERE username = ?)', s.username).public_key, k.pub, 'rejections changed nothing');
    assert.equal(all('SELECT * FROM identity_key_rotations WHERE user_id = (SELECT id FROM users WHERE username = ?)', s.username).length, 0);

    const ok = await rotate(s.token, body);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const id = row('SELECT * FROM identity_keys WHERE user_id = (SELECT id FROM users WHERE username = ?)', s.username);
    assert.equal(id.public_key, fresh.pub);
    assert.equal(id.version, 3);
    const log = all('SELECT old_public_key, new_public_key FROM identity_key_rotations WHERE user_id = (SELECT id FROM users WHERE username = ?)', s.username);
    assert.deepEqual(log.map((r) => ({ ...r })), [{ old_public_key: k.pub, new_public_key: fresh.pub }]);
    assert.equal(unwrapScheme3Identity({ encryptedPrivateKey: id.encrypted_private_key, iv: id.iv, salt: id.salt, kdfParams: JSON.parse(id.kdf_params) }, s.password), fresh.pkcs8);

    const stale = await rotate(s.token, { ...body, identity: scheme3Identity(newX25519().pkcs8, newX25519().pub, s.password, IDENTITY_KDF_NAME, null, s.salt) });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'conflict');
});

test('concurrent password changes: exactly one wins and identity + password stay in step', async () => {
    const s = await freshUser('bob2');
    const k = newX25519();
    await putIdentity(s.token, scheme3Identity(k.pkcs8, k.pub, s.password, IDENTITY_KDF_NAME, null, s.salt));
    const a = pwBody(s, 'race-password-aaaa', k.pkcs8, k.pub);
    const b = pwBody(s, 'race-password-bbbb', k.pkcs8, k.pub);
    const [ra, rb] = await Promise.all([putPw(s, a), putPw(s, b)]);
    assert.equal([ra, rb].filter((x) => x.status === 200).length, 1, JSON.stringify([ra.body, rb.body]));
    const winner = ra.status === 200 ? a : b;
    assert.equal(row('SELECT kdf_salt FROM users WHERE username = ?', s.username).kdf_salt, winner.new_kdf_salt);
    assert.equal(row('SELECT salt FROM identity_keys WHERE user_id = (SELECT id FROM users WHERE username = ?)', s.username).salt, winner.new_kdf_salt);
});

test('GET /me/kdf-params: scheme 3 with the account salt once registered, 401 without a session', async () => {
    const s = await freshUser('kdfparams');
    assert.deepEqual((await srv.call('GET', '/api/me/kdf-params', { token: s.token })).body, { scheme: 3, salt: s.salt, iterations: KDF_ITERATIONS });
    assert.equal((await srv.call('GET', '/api/me/kdf-params')).status, 401);
});
