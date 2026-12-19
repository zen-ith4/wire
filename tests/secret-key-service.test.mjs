// tests/secret-key-service.test.mjs
//
// ROADMAP 13.2b service-level tests for services/secretKey.service.js and
// the Secret Key additions to the security-event allowlist.
//
// These run in-process against a fresh throwaway database (no HTTP) so they
// can exercise cases the controller cannot easily produce:
//   * a stale currentIdentityEncryptedPrivateKey makes the identity CAS fail
//     AFTER the users UPDATE ran; the whole transaction (users hash/salt/flag/
//     token_version, identity, event) must roll back;
//   * defence-in-depth refusals inside the transaction (missing recovery row,
//     recovery row bound to another public key, salt reuse, unchanged
//     credentials, expected public key mismatch);
//   * the four lifecycle event kinds are allowlisted, shape-valid, capped per
//     kind at 20, and events carry no request material or free text.
//
// The HTTP surface itself is covered by tests/secret-key-server.test.mjs.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import crypto from 'node:crypto';
import { tmpDir, cleanupTmp, assertFixtureUntouched } from './credentials/_fixture.mjs';

// All environment must be set BEFORE any production module (and therefore
// config/constants.js with its DB_PATH) is loaded.
const workDir = tmpDir();
process.env.DB_PATH = path.join(workDir, 'service.db');
process.env.USER_DATA_ROOT = path.join(workDir, 'user-data');
process.env.CHAT_UPLOAD_DIR = path.join(workDir, 'uploads-chat');
process.env.DM_UPLOAD_DIR = path.join(workDir, 'uploads-dm');
process.env.AVATAR_DIR = path.join(workDir, 'avatars');
process.env.BANNER_DIR = path.join(workDir, 'banners');
process.env.GROUP_UPLOAD_DIR = path.join(workDir, 'uploads-groups');
process.env.NODE_ENV = 'test';
process.env.SECRET_KEY_UPGRADE_ENABLED = 'true';
process.env.GROUPS_ENABLED = 'true';
process.env.EMAIL_ENABLED = 'false';
process.env.DEFAULT_ADMIN_USER = '';
process.env.DEFAULT_ADMIN_PASS = '';
process.env.BCRYPT_ROUNDS = '4';
process.env.JWT_SECRET = 'j'.repeat(48);
process.env.KDF_FAKE_SALT_SECRET = 'k'.repeat(48);
process.env.TOTP_ENC_KEY = 't'.repeat(48);
process.env.EMAIL_VERIFICATION_SECRET = 'e'.repeat(48);

const { createRequire } = await import('node:module');
const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

const { initDatabase } = require(path.join(ROOT, 'config/database.js'));
const securityEvents = require(path.join(ROOT, 'services/securityEvents.service.js'));
const secretKeyService = require(path.join(ROOT, 'services/secretKey.service.js'));
const {
    scheme3Credentials,
    scheme3Identity,
    unwrapScheme3Identity,
    newKdfSalt,
    KDF_ITERATIONS,
    IDENTITY_KDF_NAME,
    seedScheme3User,
} = await import('./helpers/scheme3.mjs');

let db;

before(() => {
    db = initDatabase();
});

after(() => {
    try { db?.close(); } catch { /* ignore */ }
    cleanupTmp();
    assertFixtureUntouched();
});

/* ------------------------------------------------------------ helpers */

async function makeIdentityMaterial() {
    const pair = await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']);
    return {
        pkcs8: Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64'),
        publicKey: Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString('base64'),
    };
}

function insertRecovery(userId, publicKey, recoveryAuthKey = crypto.randomBytes(32)) {
    db.prepare(`
        INSERT INTO recovery_keys (user_id, version, iv, ciphertext, public_key, recovery_auth_hash, created_at)
        VALUES (?, 1, ?, ?, ?, ?, ?)
    `).run(
        userId,
        crypto.randomBytes(12).toString('base64'),
        crypto.randomBytes(77).toString('base64'),
        publicKey,
        crypto.createHash('sha256').update(recoveryAuthKey).digest('hex'),
        '2026-01-01 00:00:00'
    );
    return recoveryAuthKey;
}

function snapshot(userId) {
    return {
        user: db.prepare(`
            SELECT password_hash, kdf_salt, kdf_iterations, secret_key_enabled, token_version, updated_at
            FROM users WHERE id = ?
        `).get(userId),
        identity: db.prepare('SELECT * FROM identity_keys WHERE user_id = ?').get(userId) ?? null,
        recovery: db.prepare('SELECT * FROM recovery_keys WHERE user_id = ?').get(userId) ?? null,
        events: db.prepare('SELECT * FROM user_security_events WHERE user_id = ? ORDER BY id').all(userId),
    };
}

function assertUnchanged(before, after, where) {
    assert.deepEqual(after, before, `${where}: state must be byte-unchanged`);
}

/** A valid enable request for a seeded user, with fields overridable. */
async function buildEnable(userId, pkcs8, password, { overrides = {}, currentIdentityEncryptedPrivateKey } = {}) {
    const row = db.prepare('SELECT password_hash, kdf_salt, kdf_iterations, username FROM users WHERE id = ?').get(userId);
    const ident = db.prepare('SELECT * FROM identity_keys WHERE user_id = ?').get(userId);
    const newSalt = newKdfSalt();
    const newSk = crypto.randomBytes(16);
    const wrapper = scheme3Identity(
        pkcs8,
        ident.public_key,
        password,
        IDENTITY_KDF_NAME,
        newSk,
        newSalt
    );
    return {
        args: {
            mode: 'enable',
            currentAuthKeyHash: row.password_hash,
            currentAuthKey: overrides.currentAuthKey,
            newAuthKey: wrapper.authKey,
            newKdfSalt: newSalt,
            newKdfIterations: KDF_ITERATIONS,
            identity: wrapper,
            expectedIdentityPublicKey: ident.public_key,
            currentIdentityEncryptedPrivateKey: currentIdentityEncryptedPrivateKey ?? ident.encrypted_private_key,
            ...overrides.args,
        },
        newSk,
        newSalt,
        wrapper,
    };
}

/* ------------------------------------------------------------ atomicity */

test('secret-key service: a stale identity wrapper rolls back the users update, flag and event (CAS atomicity)', async () => {
    const password = 'svc-rollback-password-1';
    const material = await makeIdentityMaterial();
    const seeded = await seedScheme3User(db, {
        username: 'svc-rollback',
        password,
        identityFixture: material,
    });
    const userId = Number(seeded.userId);
    insertRecovery(userId, material.publicKey);

    const before = snapshot(userId);
    const payload = await buildEnable(userId, material.pkcs8, password);
    // The caller's current credential is the real pre-change authKey; the
    // service skips the unchanged check and reaches the transaction.
    payload.args.currentAuthKey = scheme3Credentials(password, seeded.salt, seeded.iterations, null).authKey;

    // Stale old wrapper: users UPDATE runs first, then the identity CAS
    // changes 0 rows and throws; everything must roll back.
    const stale = await secretKeyService.changeSecretKey(userId, {
        ...payload.args,
        currentIdentityEncryptedPrivateKey: 'stale-old-wrapper-from-precheck',
    });
    assert.deepEqual(stale, {
        ok: false,
        status: 409,
        code: 'conflict',
        error: 'The identity key changed. Reload and try again.',
    });
    assertUnchanged(before, snapshot(userId), 'stale identity wrapper');
    assert.equal(snapshot(userId).user.secret_key_enabled, 0);
    assert.equal(snapshot(userId).events.length, 0, 'no event on rollback');

    // Control: with the wrapper actually seen by the caller, the same request
    // commits atomically (flag 1, hash/salt changed, event, token_version+1).
    const ok = await secretKeyService.changeSecretKey(userId, payload.args);
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.status, 200);
    assert.equal(ok.userId, userId);
    assert.equal(ok.tokenVersion, before.user.token_version + 1);
    assert.equal(Object.hasOwn(ok, 'secretKeyEnabled'), false);
    assert.equal(Object.hasOwn(ok, 'secret_key_enabled'), false);

    const after = snapshot(userId);
    assert.equal(after.user.secret_key_enabled, 1);
    assert.equal(after.user.kdf_salt, payload.newSalt);
    assert.notEqual(after.user.password_hash, before.user.password_hash);
    assert.equal(after.user.token_version, before.user.token_version + 1);
    assert.deepEqual(after.events.map((e) => e.kind), ['secret_key_enabled']);
    assert.notEqual(after.identity.encrypted_private_key, before.identity.encrypted_private_key);
    assert.equal(after.identity.salt, payload.newSalt);
    assert.equal(after.recovery.recovery_auth_hash, before.recovery.recovery_auth_hash);
    const unwrapped = unwrapScheme3Identity(
        {
            encryptedPrivateKey: after.identity.encrypted_private_key,
            kdfParams: JSON.parse(after.identity.kdf_params),
            salt: after.identity.salt,
            iv: after.identity.iv,
        },
        password,
        payload.newSk
    );
    assert.equal(unwrapped, material.pkcs8);
    assert.throws(() => unwrapScheme3Identity(
        {
            encryptedPrivateKey: after.identity.encrypted_private_key,
            kdfParams: JSON.parse(after.identity.kdf_params),
            salt: after.identity.salt,
            iv: after.identity.iv,
        },
        password,
        null
    ));
});

/* ------------------------------------------------------------ defence in depth */

test('secret-key service: direct enable refusals (missing/mismatched recovery row, salt reuse, unchanged credentials, expected key) leave state untouched', async () => {
    const password = 'svc-refuse-password-1';
    const material = await makeIdentityMaterial();
    const seeded = await seedScheme3User(db, {
        username: 'svc-refuse',
        password,
        identityFixture: material,
    });
    const userId = Number(seeded.userId);
    const zeroAuthKey = scheme3Credentials(password, seeded.salt, seeded.iterations, null).authKey;
    let before = snapshot(userId);

    const base = await buildEnable(userId, material.pkcs8, password);
    const args = { ...base.args, currentAuthKey: zeroAuthKey };

    // No recovery row -> recovery_key_required (enable requires the recovery path).
    let res = await secretKeyService.changeSecretKey(userId, args);
    assert.deepEqual(
        { ok: res.ok, status: res.status, code: res.code },
        { ok: false, status: 409, code: 'recovery_key_required' }
    );
    assertUnchanged(before, snapshot(userId), 'missing recovery row');

    // Expected public key mismatch -> conflict (no write).
    res = await secretKeyService.changeSecretKey(userId, {
        ...args,
        expectedIdentityPublicKey: crypto.randomBytes(32).toString('base64'),
    });
    assert.deepEqual(
        { ok: res.ok, status: res.status, code: res.code },
        { ok: false, status: 409, code: 'conflict' }
    );
    assertUnchanged(before, snapshot(userId), 'expected public key mismatch');

    // Salt reuse -> salt_reuse (wrapper rebuilt with that same salt so shape
    // validation passes and the salt check is what refuses).
    const reuseWrapper = scheme3Identity(
        material.pkcs8,
        material.publicKey,
        password,
        IDENTITY_KDF_NAME,
        crypto.randomBytes(16),
        seeded.salt
    );
    res = await secretKeyService.changeSecretKey(userId, {
        ...args,
        newAuthKey: reuseWrapper.authKey,
        newKdfSalt: seeded.salt,
        identity: reuseWrapper,
    });
    assert.deepEqual(
        { ok: res.ok, status: res.status, code: res.code },
        { ok: false, status: 400, code: 'salt_reuse' }
    );
    assertUnchanged(before, snapshot(userId), 'salt reuse');

    // Credentials unchanged -> credentials_unchanged (checked before the tx).
    res = await secretKeyService.changeSecretKey(userId, { ...args, newAuthKey: zeroAuthKey });
    assert.deepEqual(
        { ok: res.ok, status: res.status, code: res.code },
        { ok: false, status: 400, code: 'credentials_unchanged' }
    );
    assertUnchanged(before, snapshot(userId), 'credentials unchanged');

    // Recovery row bound to a different identity public key -> conflict.
    insertRecovery(userId, crypto.randomBytes(32).toString('base64'));
    before = snapshot(userId);
    res = await secretKeyService.changeSecretKey(userId, args);
    assert.deepEqual(
        { ok: res.ok, status: res.status, code: res.code },
        { ok: false, status: 409, code: 'conflict' }
    );
    assertUnchanged(before, snapshot(userId), 'recovery row mismatched');

    // A malformed wrapper is rejected at validation; nothing written.
    res = await secretKeyService.changeSecretKey(userId, {
        ...args,
        identity: { ...base.args.identity, salt: crypto.randomBytes(16).toString('base64') },
    });
    assert.deepEqual(
        { ok: res.ok, status: res.status, code: res.code },
        { ok: false, status: 400, code: 'invalid_request' }
    );
    assertUnchanged(before, snapshot(userId), 'malformed wrapper');
});

/* ------------------------------------------------------------ events */

test('security events: Secret Key lifecycle kinds are allowlisted, capped per kind at 20, and carry only kind/created_at', () => {
    const lifecycle = ['secret_key_enabled', 'secret_key_rotated', 'secret_key_disabled', 'secret_key_recovery_reset'];
    for (const kind of lifecycle) {
        assert.ok(securityEvents.SECURITY_EVENT_KINDS.includes(kind), `${kind} must be in the allowlist`);
        assert.equal(securityEvents.isKnownSecurityEventKind(kind), true);
        assert.equal(securityEvents.isShapeValidSecurityEventKind(kind), true);
    }
    // The design-doc-only field name must never become an event kind.
    assert.equal(securityEvents.isKnownSecurityEventKind('new_secret_key_created'), false);
    assert.throws(
        () => securityEvents.recordSecurityEvent(db, 1, 'new_secret_key_created'),
        /Unknown security event kind/
    );

    const inserted = db.prepare(`
        INSERT INTO users (username, email, password_hash)
        VALUES ('svc-events', 'svc-events@x.invalid', 'x')
    `).run();
    const userId = Number(inserted.lastInsertRowid);
    try {
        for (let i = 0; i < 25; i++) {
            securityEvents.recordSecurityEvent(db, userId, 'secret_key_enabled', `2026-01-01 00:00:${String(i).padStart(2, '0')}`);
        }
        for (let i = 0; i < 3; i++) {
            securityEvents.recordSecurityEvent(db, userId, 'secret_key_rotated', `2026-01-02 00:00:0${i}`);
        }
        securityEvents.recordSecurityEvent(db, userId, 'secret_key_disabled', '2026-01-03 00:00:00');
        securityEvents.recordSecurityEvent(db, userId, 'secret_key_recovery_reset', '2026-01-04 00:00:00');
        securityEvents.recordSecurityEvent(db, userId, 'recovered', '2026-01-04 00:00:01');

        const rows = db.prepare(
            'SELECT * FROM user_security_events WHERE user_id = ? ORDER BY id'
        ).all(userId);
        // Only fixed columns exist: no IP, user agent, request path or free text.
        assert.deepEqual(Object.keys(rows[0]).sort(), ['created_at', 'id', 'kind', 'user_id']);
        const counts = {};
        for (const row of rows) counts[row.kind] = (counts[row.kind] || 0) + 1;
        assert.equal(counts.secret_key_enabled, 20, 'per-kind cap keeps the newest 20');
        assert.equal(counts.secret_key_rotated, 3);
        assert.equal(counts.secret_key_disabled, 1);
        assert.equal(counts.secret_key_recovery_reset, 1);
        assert.equal(counts.recovered, 1, 'flooding one kind never evicts another');

        // The newest 20 enabled rows are kept (the first 5 were pruned).
        const enabled = rows.filter((r) => r.kind === 'secret_key_enabled');
        assert.equal(enabled[0].created_at, '2026-01-01 00:00:05');
        assert.equal(enabled[enabled.length - 1].created_at, '2026-01-01 00:00:24');

        const listed = securityEvents.listSecurityEvents(userId);
        assert.ok(listed.length > 0);
        for (const event of listed) {
            assert.deepEqual(Object.keys(event).sort(), ['createdAt', 'kind']);
        }
    } finally {
        db.prepare('DELETE FROM users WHERE id = ?').run(userId);
    }
});
