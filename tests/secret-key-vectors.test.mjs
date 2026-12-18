// ROADMAP 13.1: Secret Key derivation known-answer vectors.
//
// The frozen fixture tests/secret-key-vectors.json comes from
// docs/SECRET_KEY_DESIGN.md §3 and §5.3/§5.4. This file re-derives every
// expectation with three implementations that must agree:
//   1. the browser WebCrypto module (public/js/crypto/credentials.js),
//   2. the Node twin (utils/credentials.js), and
//   3. a test-local oracle built only from node:crypto PBKDF2 plus raw
//      RFC 5869 HKDF written directly on createHmac (never the module's
//      own derive* functions and never Node's hkdfSync).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHmac, pbkdf2Sync } from 'node:crypto';
import { createRequire } from 'node:module';

import * as creds from '../public/js/crypto/credentials.js';

const require = createRequire(import.meta.url);
const nodeCreds = require('../utils/credentials.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/secret-key-vectors.json'), 'utf8'));
const D = fixture.derivation;

const fromHex = (hex) => Uint8Array.from(Buffer.from(hex, 'hex'));
const toHex = (bytes) => Buffer.from(bytes).toString('hex');
const toB64Url = (bytes) => Buffer.from(bytes).toString('base64url');

/* ------------------------------------------------- independent HMAC-only oracle */

function hmacSha256(key, data) {
    return createHmac('sha256', key).update(data).digest();
}

// RFC 5869 HKDF-SHA-256: extract then expand with HMAC-SHA-256 only.
function oracleHkdf(ikm, salt, info, length = 32) {
    const prk = hmacSha256(salt, ikm);
    const infoBytes = Buffer.from(info, 'utf8');
    const blocks = [];
    let previous = Buffer.alloc(0);
    let produced = 0;
    for (let counter = 1; produced < length; counter++) {
        previous = hmacSha256(prk, Buffer.concat([previous, infoBytes, Buffer.from([counter])]));
        blocks.push(previous);
        produced += previous.length;
    }
    return Buffer.concat(blocks).subarray(0, length);
}

// Labels are frozen independently in the fixture, not read from the module.
function oracleDeriveForSlot(slotBytes) {
    const kdfOutput = pbkdf2Sync(
        Buffer.from(D.password, 'utf8'),
        Buffer.from(D.saltHex, 'hex'),
        D.iterations,
        32,
        'sha256'
    );
    const slot = slotBytes ?? Buffer.alloc(16);
    const master = oracleHkdf(kdfOutput, slot, D.labels.kdfMixInfo, 32);
    const auth = oracleHkdf(master, Buffer.alloc(32), D.labels.authInfo, 32);
    const wrap = oracleHkdf(master, Buffer.alloc(32), D.labels.wrapInfo, 32);
    return { kdfOutput, master, auth, wrap };
}

const oracleKdfOutput = pbkdf2Sync(
    Buffer.from(D.password, 'utf8'),
    Buffer.from(D.saltHex, 'hex'),
    D.iterations,
    32,
    'sha256'
);

const SLOT_CASES = [
    {
        name: 'zero slot (no Secret Key)',
        slotBytes: null,
        secretKeyHex: null,
        expected: D.slots.zero,
    },
    {
        name: 'Secret Key slot',
        slotBytes: fromHex(D.slots.secret.secretKeyHex),
        secretKeyHex: D.slots.secret.secretKeyHex,
        expected: D.slots.secret,
    },
];

/* ------------------------------------------------- precomputed shared derivations */

const browserResult = {
    zero: await creds.deriveCredentialsV3(D.password, D.saltBase64, D.iterations, null),
    secret: await creds.deriveCredentialsV3(D.password, D.saltBase64, D.iterations, fromHex(D.slots.secret.secretKeyHex)),
};
const nodeResult = {
    zero: nodeCreds.deriveCredentialsNodeV3(D.password, D.saltBase64, D.iterations, null),
    secret: nodeCreds.deriveCredentialsNodeV3(D.password, D.saltBase64, D.iterations, fromHex(D.slots.secret.secretKeyHex)),
};
const scheme2Browser = await creds.deriveCredentials(D.password, D.saltBase64, D.iterations);
const scheme2Node = nodeCreds.deriveCredentialsNode(D.password, D.saltBase64, D.iterations);

/* ------------------------------------------------- constants and labels */

test('labels and constants: scheme-3 names are SCHEME3_-prefixed and frozen in the fixture', () => {
    assert.equal(creds.SCHEME3_KDF_NAME, D.labels.kdfName);
    assert.equal(creds.SCHEME3_IDENTITY_VERSION, D.labels.identityVersion);
    assert.equal(creds.SCHEME3_KDF_MIX_INFO, D.labels.kdfMixInfo);
    assert.equal(creds.SCHEME3_AUTH_INFO, D.labels.authInfo);
    assert.equal(creds.SCHEME3_WRAP_INFO, D.labels.wrapInfo);
    assert.equal(creds.SCHEME3_SECRET_KEY_SLOT_BYTES, 16);

    assert.equal(nodeCreds.SCHEME3_KDF_NAME, D.labels.kdfName);
    assert.equal(nodeCreds.SCHEME3_IDENTITY_VERSION, D.labels.identityVersion);
    assert.equal(nodeCreds.SCHEME3_KDF_MIX_INFO, D.labels.kdfMixInfo);
    assert.equal(nodeCreds.SCHEME3_AUTH_INFO, D.labels.authInfo);
    assert.equal(nodeCreds.SCHEME3_WRAP_INFO, D.labels.wrapInfo);
    assert.equal(nodeCreds.SCHEME3_SECRET_KEY_SLOT_BYTES, 16);

    // Scheme 2's labels remain untouched while scheme 3 is additive.
    assert.equal(creds.KDF_NAME, 'PBKDF2-SHA-256+HKDF-SHA-256');
    assert.equal(creds.IDENTITY_VERSION, 2);
    assert.equal(nodeCreds.IDENTITY_KDF_NAME, 'PBKDF2-SHA-256+HKDF-SHA-256');
    assert.equal(nodeCreds.IDENTITY_VERSION, 2);
});

/* ------------------------------------------------- KAT: oracle vs fixture */

test('oracle: PBKDF2 plus HMAC-only RFC 5869 HKDF reproduces every frozen vector', () => {
    assert.equal(toHex(oracleKdfOutput), D.kdfOutputHex);
    for (const item of SLOT_CASES) {
        const got = oracleDeriveForSlot(item.slotBytes);
        assert.equal(toHex(got.master), item.expected.masterHex, `${item.name}: master`);
        assert.equal(toHex(got.auth), item.expected.authKeyHex, `${item.name}: authKey hex`);
        assert.equal(toB64Url(got.auth), item.expected.authKeyBase64Url, `${item.name}: authKey base64url`);
        assert.equal(toHex(got.wrap), item.expected.wrapKeyHex, `${item.name}: wrapKey hex`);
    }
});

/* ------------------------------------------------- three implementations agree */

test('derivation: browser WebCrypto, Node twin and HMAC-only oracle agree on every frozen vector', () => {
    for (const item of SLOT_CASES) {
        const browser = browserResult[item.secretKeyHex === null ? 'zero' : 'secret'];
        const node = nodeResult[item.secretKeyHex === null ? 'zero' : 'secret'];
        const oracle = oracleDeriveForSlot(item.slotBytes);
        const expected = item.expected;

        assert.equal(browser.authKey, expected.authKeyBase64Url, `${item.name}: browser authKey`);
        assert.equal(toHex(browser.wrapKeyBytes), expected.wrapKeyHex, `${item.name}: browser wrapKey`);
        assert.equal(node.authKey, expected.authKeyBase64Url, `${item.name}: Node authKey`);
        assert.equal(node.wrapKey.toString('hex'), expected.wrapKeyHex, `${item.name}: Node wrapKey`);

        assert.equal(browser.authKey, node.authKey);
        assert.equal(toB64Url(browser.wrapKeyBytes), toB64Url(node.wrapKey));
        assert.equal(browser.authKey, toB64Url(oracle.auth));
        assert.equal(toHex(browser.wrapKeyBytes), toHex(oracle.wrap));
        assert.equal(toHex(oracle.master), expected.masterHex);

        assert.match(browser.authKey, /^[A-Za-z0-9_-]{43}$/);
        assert.equal(browser.wrapKeyBytes.length, 32);
        assert.deepEqual(Object.keys(browser).sort(), ['authKey', 'wrapKeyBytes']);
    }
});

/* ------------------------------------------------- slot separation and output roles */

test('slot separation: a Secret Key changes both authKey and wrapKey; auth and wrap never equal', () => {
    const zero = browserResult.zero;
    const secret = browserResult.secret;
    assert.notEqual(zero.authKey, secret.authKey);
    assert.notDeepEqual(zero.wrapKeyBytes, secret.wrapKeyBytes);
    assert.notEqual(toB64Url(zero.wrapKeyBytes), secret.authKey);

    // The Node twin separates the same two slots the same way.
    assert.notEqual(nodeResult.zero.authKey, nodeResult.secret.authKey);
    assert.notDeepEqual(Buffer.from(nodeResult.zero.wrapKey), Buffer.from(nodeResult.secret.wrapKey));

    for (const out of [zero, secret]) {
        assert.notEqual(out.authKey, toB64Url(out.wrapKeyBytes));
    }
});

/* ------------------------------------------------- scheme 3 is additive, scheme 2 unchanged */

test('scheme 3 differs from scheme 2 for the same password, salt and iterations', () => {
    assert.equal(scheme2Browser.authKey, scheme2Node.authKey);
    assert.equal(toHex(scheme2Browser.wrapKeyBytes), scheme2Node.wrapKey.toString('hex'));

    // Zero-slot scheme 3 has a different label path than scheme 2.
    assert.notEqual(browserResult.zero.authKey, scheme2Browser.authKey);
    assert.notDeepEqual(browserResult.zero.wrapKeyBytes, scheme2Browser.wrapKeyBytes);
    assert.notEqual(nodeResult.zero.authKey, scheme2Node.authKey);
    assert.notDeepEqual(
        Buffer.from(nodeResult.zero.wrapKey),
        Buffer.from(scheme2Node.wrapKey)
    );

    // The scheme-2 function still produces its original values.
    assert.equal(scheme2Browser.authKey, 'B4I6TyuqOFK2FiNjVIrUMfVvj4lM-zMQry3cIwe1ACk');
});

/* ------------------------------------------------- validation */

test('validation: V3 matches deriveCredentials on password, iteration and salt errors', async () => {
    const cases = [
        ['weak iterations (1000)', () => creds.deriveCredentials('some password 1234', D.saltBase64, 1000), () => creds.deriveCredentialsV3('some password 1234', D.saltBase64, 1000)],
        ['weak iterations (599999)', () => creds.deriveCredentials('some password 1234', D.saltBase64, 599999), () => creds.deriveCredentialsV3('some password 1234', D.saltBase64, 599999)],
        ['empty password', () => creds.deriveCredentials('', D.saltBase64), () => creds.deriveCredentialsV3('', D.saltBase64)],
        ['missing salt', () => creds.deriveCredentials('some password 1234'), () => creds.deriveCredentialsV3('some password 1234')],
        ['short salt', () => creds.deriveCredentials('some password 1234', 'AAAA'), () => creds.deriveCredentialsV3('some password 1234', 'AAAA')],
        ['malformed base64 salt', () => creds.deriveCredentials('some password 1234', '!!!!'), () => creds.deriveCredentialsV3('some password 1234', '!!!!')],
        ['too-long salt', () => creds.deriveCredentials('some password 1234', Buffer.alloc(17).toString('base64')), () => creds.deriveCredentialsV3('some password 1234', Buffer.alloc(17).toString('base64'))],
    ];

    for (const [name, legacyCall, v3Call] of cases) {
        let legacyError = null;
        try {
            await legacyCall();
        } catch (error) {
            legacyError = error;
        }
        assert.ok(legacyError, `${name}: deriveCredentials must reject`);
        await assert.rejects(v3Call, (error) => {
            assert.equal(error.message, legacyError.message, `${name}: same validation message`);
            return true;
        });
    }

    // The Node twin rejects the same malformed inputs with matching messages.
    for (const [name, call] of [
        ['weak iterations', () => nodeCreds.deriveCredentialsNodeV3('pw', D.saltBase64, 1000)],
        ['empty password', () => nodeCreds.deriveCredentialsNodeV3('', D.saltBase64)],
        ['short salt', () => nodeCreds.deriveCredentialsNodeV3('pw', 'AAAA')],
        ['malformed base64 salt', () => nodeCreds.deriveCredentialsNodeV3('pw', '!!!!')],
    ]) {
        assert.throws(call, /required|weaker|Base64|salt/, `${name}: Node twin rejects`);
    }
});

test('validation: wrong Secret Key slot types and lengths are refused before any derivation', async () => {
    for (const slot of [new Uint8Array(0), new Uint8Array(15), new Uint8Array(17), 'not bytes', [1, 2, 3], new Uint16Array(16)]) {
        await assert.rejects(
            () => creds.deriveCredentialsV3('some password 1234', D.saltBase64, D.iterations, slot),
            /Invalid Secret Key slot length/,
            'browser V3 rejects bad slot'
        );
        assert.throws(
            () => nodeCreds.deriveCredentialsNodeV3('some password 1234', D.saltBase64, D.iterations, slot),
            /Invalid Secret Key slot length/,
            'Node V3 rejects bad slot'
        );
    }

    // The caller's slot buffer is never modified or zeroed by either twin.
    const key = fromHex(D.slots.secret.secretKeyHex);
    const keyCopy = new Uint8Array(key);
    const browser = await creds.deriveCredentialsV3(D.password, D.saltBase64, D.iterations, key);
    nodeCreds.deriveCredentialsNodeV3(D.password, D.saltBase64, D.iterations, key);
    assert.deepEqual(key, keyCopy);
    assert.equal(browser.authKey, D.slots.secret.authKeyBase64Url);
});

test('zero slot: null, omitted and an explicit 16-byte zero buffer produce the same keys', async () => {
    const omitted = await creds.deriveCredentialsV3(D.password, D.saltBase64, D.iterations);
    const nullSlot = await creds.deriveCredentialsV3(D.password, D.saltBase64, D.iterations, null);
    const explicitZero = await creds.deriveCredentialsV3(D.password, D.saltBase64, D.iterations, new Uint8Array(16));

    for (const out of [omitted, nullSlot, explicitZero]) {
        assert.equal(out.authKey, D.slots.zero.authKeyBase64Url);
        assert.equal(toHex(out.wrapKeyBytes), D.slots.zero.wrapKeyHex);
    }

    const nodeOmitted = nodeCreds.deriveCredentialsNodeV3(D.password, D.saltBase64, D.iterations);
    const nodeExplicitZero = nodeCreds.deriveCredentialsNodeV3(D.password, D.saltBase64, D.iterations, new Uint8Array(16));
    assert.equal(nodeOmitted.authKey, D.slots.zero.authKeyBase64Url);
    assert.equal(nodeExplicitZero.authKey, D.slots.zero.authKeyBase64Url);
    assert.equal(toHex(nodeOmitted.wrapKey), D.slots.zero.wrapKeyHex);
    assert.equal(toHex(nodeExplicitZero.wrapKey), D.slots.zero.wrapKeyHex);
});
