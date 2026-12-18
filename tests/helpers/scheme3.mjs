// tests/helpers/scheme3.mjs
//
// Single shared test helper for ROADMAP 13.2a scheme-3 credentials.
//
// Builds register payloads, derives scheme-3 auth keys and v3 identity
// wrappers, registers/logs users against a real server, and pre-seeds
// scheme-3 accounts directly into a database (no HTTP). Every scheme-2 /
// legacy-fixture test file migrates to this instead of the scheme-2
// helpers in tests/helpers/scheme3.mjs instead of the removed scheme-2
// helpers (wrapIdentityV2, migrateLegacyUser, deriveCredentialsNode scheme-2 semantics).
//
// Coded to the FINAL production API (utils/credentials.js, scheme 3):
//   KDF_ITERATIONS = 600000
//   KDF_NAME = IDENTITY_KDF_NAME = 'PBKDF2-SHA-256+HKDF-SHA-256+SK-v1'
//   IDENTITY_VERSION = 3
//   AUTH_INFO = 'Wire-Auth-v3', WRAP_INFO = 'Wire-Identity-Wrap-v3'
//   SECRET_KEY_SLOT_BYTES = 16
//   deriveCredentialsNode(password, salt, iterations, secretKeyBytes) -> {authKey, wrapKey}
//   validateIdentityV3, newKdfSalt, fakeKdfSalt, isValidAuthKey/Salt/Iterations
//
// Production code (public/js, services, controllers, utils, database) is NOT
// edited here; the lead implements it. Expect temporary failures until the
// scheme-3 server/login/register path lands, then re-run.

import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');
const cred = require(path.join(ROOT, 'utils', 'credentials.js'));
const { hashPassword } = require(path.join(ROOT, 'utils', 'password.js'));

export const KDF_ITERATIONS = cred.KDF_ITERATIONS;
export const KDF_NAME = cred.KDF_NAME;
export const IDENTITY_KDF_NAME = cred.IDENTITY_KDF_NAME;
export const IDENTITY_VERSION = cred.IDENTITY_VERSION;
export const AUTH_INFO = cred.AUTH_INFO;
export const WRAP_INFO = cred.WRAP_INFO;
export const SECRET_KEY_SLOT_BYTES = cred.SECRET_KEY_SLOT_BYTES;
export const newKdfSalt = cred.newKdfSalt;

/** Derive scheme-3 credentials for a password. `salt` defaults to a fresh salt. */
export function scheme3Credentials(password, saltB64 = null, iterations = KDF_ITERATIONS, secretKeyBytes = null) {
    const salt = saltB64 ?? newKdfSalt();
    const { authKey, wrapKey } = cred.deriveCredentialsNode(password, salt, iterations, secretKeyBytes);
    return {
        authKey,
        salt,
        iterations,
        wrapKeyBytes: wrapKey,
        wrapKey, // Buffer, alias of wrapKeyBytes, for direct AES-GCM use
    };
}

/** Build a scheme-3 v3 identity wrapper (AES-GCM under wrapKey), generating its own salt unless `saltB64` is given.
 * Returns {authKey, identity, salt, iterations}. */
export function scheme3Identity(pkcs8B64, publicKeyB64, password, kdf = IDENTITY_KDF_NAME, secretKeyBytes = null, saltB64 = null) {
    const salt = saltB64 ?? newKdfSalt();
    const iterations = KDF_ITERATIONS;
    const { authKey, wrapKey } = cred.deriveCredentialsNode(password, salt, iterations, secretKeyBytes);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', wrapKey, iv);
    const ct = Buffer.concat([
        cipher.update(Buffer.from(pkcs8B64, 'base64')),
        cipher.final(),
        cipher.getAuthTag(),
    ]);
    return {
        authKey,
        publicKey: publicKeyB64,
        encryptedPrivateKey: ct.toString('base64'),
        kdf,
        kdfParams: { iterations, hash: 'SHA-256' },
        salt,
        iv: iv.toString('base64'),
        version: IDENTITY_VERSION,
    };
}

/** Unwrap a scheme-3 identity wrapper back to the PKCS#8 base64 private key. */
export function unwrapScheme3Identity(identity, password, secretKeyBytes = null) {
    const { wrapKey } = cred.deriveCredentialsNode(password, identity.salt, identity.kdfParams.iterations, secretKeyBytes);
    const raw = Buffer.from(identity.encryptedPrivateKey, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', wrapKey, Buffer.from(identity.iv, 'base64'));
    decipher.setAuthTag(raw.subarray(raw.length - 16));
    const pt = Buffer.concat([decipher.update(raw.subarray(0, raw.length - 16)), decipher.final()]);
    return pt.toString('base64');
}

/** Request body for POST /api/auth/register (scheme 3). Returns {body, authKey, salt, iterations}. */
export function registerPayload(username, email, password, opts = {}) {
    const { authKey, salt, iterations } = scheme3Credentials(password, opts.salt, opts.iterations, opts.secretKeyBytes);
    const body = {
        username,
        email: email ?? `${String(username).replace(/\W/g, '') || 'x'}@x.invalid`,
        auth_key: authKey,
        kdf_salt: salt,
        kdf_iterations: iterations,
    };
    if (opts.invite_code !== undefined) body.invite_code = opts.invite_code;
    if (opts.is_admin !== undefined) body.is_admin = opts.is_admin;
    return { body, authKey, salt, iterations };
}

/** Low-level HTTP call that works with bootServer (.call) or startRealServer (.origin). */
async function httpCall(srv, method, url, { body, token, headers } = {}) {
    const fetchHeaders = { 'content-type': 'application/json' };
    if (token) fetchHeaders.authorization = `Bearer ${token}`;
    if (headers) Object.assign(fetchHeaders, headers);
    if (typeof srv.call === 'function') {
        return srv.call(method, url, { body, token, headers: fetchHeaders });
    }
    const origin = srv.origin ?? srv.base;
    const res = await fetch(origin + url, {
        method,
        headers: fetchHeaders,
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json = null;
    try { json = await res.json(); } catch { /* empty */ }
    return { status: res.status, body: json };
}

/**
 * Register a scheme-3 user via POST /api/auth/register, then log in to obtain a
 * session token. With email disabled (the test default) register creates a
 * scheme-3 account and a following /api/auth/login with the derived auth_key
 * returns the session token. Returns {status, body, token, authKey, salt,
 * iterations, credentials}.
 */
export async function registerScheme3User(srv, { username, email, password, invite_code, is_admin } = {}) {
    const { body: payload, authKey, salt, iterations } = registerPayload(username, email, password, { invite_code, is_admin });
    const credentials = scheme3Credentials(password, salt, iterations);
    const reg = await httpCall(srv, 'POST', '/api/auth/register', { body: payload });
    let token = reg.body && reg.body.token;
    if (!token) {
        const login = await loginScheme3(srv, { username, password, salt, iterations });
        token = login.body && (login.body.token || login.body.accessToken || login.body.access_token);
    }
    return { status: reg.status, body: reg.body, token, authKey, salt, iterations, credentials };
}

/**
 * Log in a scheme-3 user via POST /api/auth/login ({username, auth_key}).
 * Asserts 200. Returns the raw response {status, body}.
 */
export async function loginScheme3(srv, { username, password, salt, iterations }) {
    if (salt === undefined) {
        const res = await httpCall(srv, 'GET', `/api/auth/kdf-params?username=${encodeURIComponent(username)}`);
        if (res.status !== 200) throw new Error(`kdf-params ${username}: ${res.status} ${JSON.stringify(res.body)}`);
        ({ salt } = res.body);
        iterations = res.body.iterations ?? KDF_ITERATIONS;
    }
    const { authKey } = scheme3Credentials(password, salt, iterations);
    const res = await httpCall(srv, 'POST', '/api/auth/login', { body: { username, auth_key: authKey } });
    assert.equal(res.status, 200, `scheme-3 login ${username}: ${res.status} ${JSON.stringify(res.body)}`);
    return res;
}

/**
 * Pre-seed a scheme-3 account (and optional v3 identity) directly into a
 * database, no HTTP. `db` is a better-sqlite3 handle or a db path string.
 * Inserts auth_scheme=3, kdf_salt, kdf_iterations and bcrypt(authKey).
 * If `identityFixture` ({pkcs8, publicKey, password?}) is given, wraps it with
 * the SAME salt as the account (so validateIdentityV3 passes) and inserts a
 * version-3 identity_keys row. Returns {userId, username, authKey, salt,
 * iterations, identity}. The caller owns schema initialization (ensureSchema).
 */
export async function seedScheme3User(db, { username, email, password, is_admin = 0, email_verified = 1, identityFixture } = {}) {
    const closeDb = typeof db === 'string';
    const Database = require(path.join(ROOT, 'node_modules', 'better-sqlite3'));
    const database = closeDb ? new Database(db) : db;
    try {
        let salt, iterations, authKey, identity;
        if (identityFixture) {
            const { pkcs8, publicKey, password: pw = password } = identityFixture;
            identity = scheme3Identity(pkcs8, publicKey, pw);
            salt = identity.salt;
            iterations = identity.kdfParams.iterations;
            authKey = scheme3Credentials(password, salt, iterations).authKey;
        } else {
            const c = scheme3Credentials(password);
            authKey = c.authKey;
            salt = c.salt;
            iterations = c.iterations;
        }
        const passwordHash = await hashPassword(authKey);
        const emailAddr = email ?? `${String(username).replace(/\W/g, '') || 'x'}@x.invalid`;
        const insertUser = database.prepare(
            `INSERT INTO users (username, email, password_hash, auth_scheme, kdf_salt, kdf_iterations,
             is_admin, is_active, token_version, email_verified)
             VALUES (?, ?, ?, 3, ?, ?, ?, 1, 0, ?)`
        );
        const info = insertUser.run(username, emailAddr, passwordHash, salt, iterations, is_admin, email_verified);
        const userId = info.lastInsertRowid;
        if (identity) {
            const insertKey = database.prepare(
                `INSERT INTO identity_keys (user_id, public_key, encrypted_private_key, kdf, kdf_params, salt, iv, version)
                 VALUES (?, ?, ?, ?, ?, ?, ?, 3)`
            );
            insertKey.run(
                userId,
                identity.publicKey,
                identity.encryptedPrivateKey,
                identity.kdf,
                JSON.stringify(identity.kdfParams),
                identity.salt,
                identity.iv
            );
        }
        return { userId, username, authKey, salt, iterations, identity };
    } finally {
        if (closeDb) database.close();
    }
}
