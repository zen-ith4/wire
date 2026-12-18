// Roadmap 11.1: Recovery Key format + crypto module (client side only).
//
// Known-answer vectors in fixtures/recovery-key-vectors.json were derived
// by an independent oracle (Node crypto hkdfSync/createCipheriv plus
// spec-level CRC/base32/container/AAD framings). This file re-derives the
// expectations with its own oracle implementations — never by calling the
// module's encoders — and asserts the module matches the fixture.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCipheriv, createDecipheriv, hkdfSync } from 'node:crypto';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rk = await import('../public/js/crypto/recovery-key.js');

const fixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/recovery-key-vectors.json'), 'utf8'));
const fromHex = (hex) => Uint8Array.from(Buffer.from(hex, 'hex'));
const fromB64 = (b64) => Uint8Array.from(Buffer.from(b64, 'base64'));
const toHex = (bytes) => Buffer.from(bytes).toString('hex');
const toB64 = (bytes) => Buffer.from(bytes).toString('base64');

const keyBytes = fromHex(fixture.keyBytesHex);
const userId = fixture.userId;
const pkcs8 = fromB64(fixture.identityPrivatePkcs8B64);
const pubKey = fromB64(fixture.identityPublicKeyB64);
const iv = fromHex(fixture.ivHex);

/* ---------------------------------------------------------- independent oracle */

function oracleCrc16(bytes) {
    let crc = 0xFFFF;
    for (const byte of bytes) {
        crc ^= byte << 8;
        for (let bit = 0; bit < 8; bit++) {
            crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x1021) : (crc << 1);
            crc &= 0xFFFF;
        }
    }
    return crc;
}

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
function oracleBase32(bytes) {
    let acc = 0, bits = 0, out = '';
    for (const byte of bytes) {
        acc = (acc << 8) | byte; bits += 8;
        while (bits >= 5) { bits -= 5; out += ALPHABET[(acc >> bits) & 31]; }
        acc &= (1 << bits) - 1;
    }
    if (bits > 0) out += ALPHABET[(acc << (5 - bits)) & 31];
    return out;
}

function oracleField(type, data) {
    const head = Buffer.alloc(5);
    head.writeUInt8(type, 0);
    head.writeUInt32BE(data.length, 1);
    return Buffer.concat([head, data]);
}

function oracleAad(userIdText, pub) {
    return Buffer.concat([
        oracleField(0, Buffer.from('Wire-Recovery-Key-v1', 'utf8')),
        oracleField(0, Buffer.from('1', 'utf8')),
        oracleField(0, Buffer.from(userIdText, 'utf8')),
        oracleField(1, Buffer.from(pub)),
    ]);
}

function oracleContainer(entries) {
    const parts = [Buffer.from('WRC1', 'ascii'), Buffer.from([1])];
    const count = Buffer.alloc(2);
    count.writeUInt16BE(entries.length, 0);
    parts.push(count);
    for (const e of entries) {
        const head = Buffer.alloc(6);
        head.writeUInt8(e.type, 0);
        head.writeUInt8(e.flags ?? 0, 1);
        head.writeUInt32BE(e.data.length, 2);
        parts.push(head, Buffer.from(e.data));
    }
    return Buffer.concat(parts);
}

const oracleWrapKey = Buffer.from(hkdfSync('sha256', Buffer.from(keyBytes), Buffer.alloc(32), Buffer.from('Wire-Recovery-Wrap-v1'), 32));
const oracleAuthKey = Buffer.from(hkdfSync('sha256', Buffer.from(keyBytes), Buffer.alloc(32), Buffer.from('Wire-Recovery-Auth-v1'), 32));
const oracleContainerBytes = oracleContainer([{ type: 1, flags: 1, data: pkcs8 }]);

function oracleCiphertext() {
    const cipher = createCipheriv('aes-256-gcm', oracleWrapKey, Buffer.from(iv));
    cipher.setAAD(oracleAad(String(userId), pubKey));
    return Buffer.concat([cipher.update(oracleContainerBytes), cipher.final(), cipher.getAuthTag()]);
}

const codeIs = (code) => (e) => e && e.code === code;

/* ---------------------------------------------------------- KAT: fixture vs oracle vs module */

test('kat: the independent oracle reproduces the fixture expectations', () => {
    assert.equal(toHex(oracleWrapKey), fixture.expected.wrapKeyHex);
    assert.equal(toHex(oracleAuthKey), fixture.expected.recoveryAuthKeyHex);
    assert.equal(toB64(oracleContainerBytes), fixture.expected.containerB64);
    assert.equal(toB64(oracleCiphertext()), fixture.expected.ciphertextB64);
    const crc = oracleCrc16(keyBytes);
    const payload = Buffer.concat([Buffer.from(keyBytes), Buffer.from([(crc >> 8) & 0xFF, crc & 0xFF])]);
    assert.equal(oracleBase32(payload).match(/.{1,4}/g).join('-'), fixture.expected.textForm);
});

test('kat: module derivation, text form and container match the fixture', async () => {
    const { wrapKeyBytes, recoveryAuthKeyBytes } = await rk.deriveRecoveryKeys(keyBytes);
    assert.equal(toHex(wrapKeyBytes), fixture.expected.wrapKeyHex);
    assert.equal(toHex(recoveryAuthKeyBytes), fixture.expected.recoveryAuthKeyHex);

    assert.equal(rk.formatRecoveryKeyText(keyBytes), fixture.expected.textForm);
    assert.deepEqual(rk.parseRecoveryKey(fixture.expected.textForm), keyBytes);

    const container = rk.buildRecoveryContainer([{ type: 1, flags: 1, data: pkcs8 }]);
    assert.equal(toB64(container), fixture.expected.containerB64);
});

test('kat: module wrap with the fixture IV reproduces the fixture ciphertext; oracle decrypts it', async () => {
    const record = await rk.wrapRecoveryContainerWithDeterministicIvForTests({
        recoveryKeyBytes: keyBytes,
        userId,
        identityPublicKey: pubKey,
        identityPrivateKeyPkcs8: pkcs8,
        iv,
    });
    assert.deepEqual(record, { version: 1, iv: toB64(iv), ciphertext: fixture.expected.ciphertextB64 });

    // Independent oracle decrypts the module's record.
    const decipher = createDecipheriv('aes-256-gcm', oracleWrapKey, Buffer.from(iv));
    decipher.setAAD(oracleAad(String(userId), pubKey));
    decipher.setAuthTag(Buffer.from(record.ciphertext, 'base64').subarray(oracleContainerBytes.length));
    const plain = Buffer.concat([
        decipher.update(Buffer.from(record.ciphertext, 'base64').subarray(0, oracleContainerBytes.length)),
        decipher.final(),
    ]);
    assert.deepEqual(plain, oracleContainerBytes);
});

test('kat: module unwrap of the fixture record (by text and by bytes) returns the identity entry', async () => {
    const record = { version: 1, iv: toB64(iv), ciphertext: fixture.expected.ciphertextB64 };
    for (const recoveryKey of [keyBytes, fixture.expected.textForm]) {
        const out = await rk.unwrapRecoveryKey({ recoveryKey, record, userId, identityPublicKey: pubKey });
        assert.deepEqual(out.identityPrivateKeyPkcs8, pkcs8);
        assert.equal(out.entries.length, 1);
        assert.equal(out.entries[0].type, 1);
    }
    // userId as text and as number are the same canonical AAD field.
    const out = await rk.unwrapRecoveryKey({ recoveryKey: keyBytes, record, userId: String(userId), identityPublicKey: pubKey });
    assert.deepEqual(out.identityPrivateKeyPkcs8, pkcs8);
});

test('derivation independence: wrap and auth outputs differ and neither opens the other role', async () => {
    const { wrapKeyBytes, recoveryAuthKeyBytes } = await rk.deriveRecoveryKeys(keyBytes);
    assert.notDeepEqual(wrapKeyBytes, recoveryAuthKeyBytes);

    const record = await rk.wrapRecoveryContainerWithDeterministicIvForTests({
        recoveryKeyBytes: keyBytes, userId, identityPublicKey: pubKey, identityPrivateKeyPkcs8: pkcs8, iv,
    });
    // The auth output used as an AES key must not open the record.
    const authAsKey = await crypto.subtle.importKey('raw', recoveryAuthKeyBytes, { name: 'AES-GCM' }, false, ['decrypt']);
    await assert.rejects(() => crypto.subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData: oracleAad(String(userId), pubKey) },
        authAsKey,
        fromB64(record.ciphertext),
    ));
});

/* ---------------------------------------------------------- text form negatives */

test('text: lowercase, spaces and extra hyphens are tolerated', () => {
    const messy = '  ' + fixture.expected.textForm.toLowerCase().replaceAll('-', ' - ') + ' ';
    assert.deepEqual(rk.parseRecoveryKey(messy), keyBytes);
});

test('text: wrong length is ERR_RECOVERY_KEY_LENGTH (54 and 56 chars)', () => {
    const raw = fixture.expected.textForm.replaceAll('-', '');
    assert.equal(raw.length, 55);
    assert.throws(() => rk.parseRecoveryKey(raw.slice(0, 54)), codeIs('ERR_RECOVERY_KEY_LENGTH'));
    assert.throws(() => rk.parseRecoveryKey(raw + '0'), codeIs('ERR_RECOVERY_KEY_LENGTH'));
    assert.throws(() => rk.parseRecoveryKey(''), codeIs('ERR_RECOVERY_KEY_LENGTH'));
});

test('text: characters outside the alphabet are ERR_RECOVERY_KEY_CHARACTER', () => {
    const raw = fixture.expected.textForm.replaceAll('-', '');
    for (const bad of ['O', 'I', 'L', 'U', '!']) {
        const mutated = bad + raw.slice(1);
        assert.throws(() => rk.parseRecoveryKey(mutated), codeIs('ERR_RECOVERY_KEY_CHARACTER'), bad);
    }
});

test('text: non-ASCII characters are ERR_RECOVERY_KEY_CHARACTER (ASCII-only normalisation)', () => {
    const raw = fixture.expected.textForm.replaceAll('-', '');
    // U+017F uppercases to 'S' in Unicode: ASCII-only normalisation must
    // reject it instead of mapping it into the alphabet.
    assert.equal('ſ'.toUpperCase(), 'S');
    assert.throws(() => rk.parseRecoveryKey('ſ' + raw.slice(1)), codeIs('ERR_RECOVERY_KEY_CHARACTER'));
    // Non-ASCII whitespace (NBSP) is not stripped either.
    assert.throws(() => rk.parseRecoveryKey(raw.slice(0, 4) + '\u00A0' + raw.slice(4)), codeIs('ERR_RECOVERY_KEY_CHARACTER'));
    // Accented look-alikes and fullwidth letters are rejected, not folded.
    assert.throws(() => rk.parseRecoveryKey('Ä' + raw.slice(1)), codeIs('ERR_RECOVERY_KEY_CHARACTER'));
    assert.throws(() => rk.parseRecoveryKey('Ａ' + raw.slice(1)), codeIs('ERR_RECOVERY_KEY_CHARACTER'));
});

test('text: one wrong character is ERR_RECOVERY_KEY_CHECKSUM', () => {
    const raw = fixture.expected.textForm.replaceAll('-', '');
    const mutated = (raw[0] === '0' ? '1' : '0') + raw.slice(1);
    assert.throws(() => rk.parseRecoveryKey(mutated), codeIs('ERR_RECOVERY_KEY_CHECKSUM'));
});

test('text: swapped adjacent groups are ERR_RECOVERY_KEY_CHECKSUM', () => {
    const groups = fixture.expected.textForm.split('-');
    [groups[0], groups[1]] = [groups[1], groups[0]];
    assert.throws(() => rk.parseRecoveryKey(groups.join('-')), codeIs('ERR_RECOVERY_KEY_CHECKSUM'));
});

test('text: non-canonical final character is ERR_RECOVERY_KEY_CHECKSUM', () => {
    const raw = fixture.expected.textForm.replaceAll('-', '');
    // Last char carries 2 payload bits in its top bits; '1' (value 1) has
    // non-zero padding bits, so it can never be canonical.
    assert.throws(() => rk.parseRecoveryKey(raw.slice(0, -1) + '1'), codeIs('ERR_RECOVERY_KEY_CHECKSUM'));
});

test('text: generated keys format and re-parse (random keys)', () => {
    for (let i = 0; i < 20; i++) {
        const key = rk.generateRecoveryKeyBytes();
        assert.equal(key.length, 32);
        assert.deepEqual(rk.parseRecoveryKey(rk.formatRecoveryKeyText(key)), key);
    }
});

/* ---------------------------------------------------------- container rules */

test('container: duplicate type, trailing bytes, truncation, reserved flags are rejected', () => {
    assert.throws(
        () => rk.buildRecoveryContainer([
            { type: 1, flags: 1, data: pkcs8 },
            { type: 1, flags: 0, data: pkcs8 },
        ]),
        codeIs('ERR_CONTAINER_DUPLICATE'),
    );
    const valid = rk.buildRecoveryContainer([{ type: 1, flags: 1, data: pkcs8 }]);
    assert.throws(
        () => rk.parseRecoveryContainer(Uint8Array.from([...valid, 0x00])),
        codeIs('ERR_CONTAINER_TRAILING'),
    );
    assert.throws(
        () => rk.parseRecoveryContainer(valid.subarray(0, valid.length - 1)),
        codeIs('ERR_CONTAINER_TRUNCATED'),
    );
    assert.throws(
        () => rk.parseRecoveryContainer(valid.subarray(0, 5)),
        codeIs('ERR_CONTAINER_TRUNCATED'),
    );
    const badFlags = new Uint8Array(valid);
    badFlags[8] = 0x02; // reserved bit on the first entry
    assert.throws(() => rk.parseRecoveryContainer(badFlags), codeIs('ERR_CONTAINER_FLAGS'));
    const badMagic = new Uint8Array(valid);
    badMagic[0] = 0x58;
    assert.throws(() => rk.parseRecoveryContainer(badMagic), codeIs('ERR_CONTAINER_FORMAT'));
});

test('container: unknown optional type is skipped, unknown must-understand is rejected', async () => {
    const withOptional = await rk.wrapRecoveryContainerWithDeterministicIvForTests({
        recoveryKeyBytes: keyBytes,
        userId,
        identityPublicKey: pubKey,
        identityPrivateKeyPkcs8: pkcs8,
        iv,
        extraEntries: [{ type: 99, flags: 0, data: Uint8Array.from([1, 2, 3]) }],
    });
    const out = await rk.unwrapRecoveryKey({ recoveryKey: keyBytes, record: withOptional, userId, identityPublicKey: pubKey });
    assert.deepEqual(out.identityPrivateKeyPkcs8, pkcs8);
    assert.ok(out.entries.some((e) => e.type === 99 && !e.mustUnderstand), 'optional unknown entry carried, not interpreted');

    const built = rk.buildRecoveryContainer([
        { type: 1, flags: 1, data: pkcs8 },
        { type: 99, flags: 1, data: Uint8Array.from([1]) },
    ]);
    assert.throws(
        () => rk.parseRecoveryContainer(built),
        (e) => e.code === 'ERR_CONTAINER_UNKNOWN_MUST_UNDERSTAND' && e.entryType === 99,
    );
});

test('container: empty container parses; unwrap of a container without type 1 fails typed', async () => {
    assert.deepEqual(rk.parseRecoveryContainer(rk.buildRecoveryContainer([])).entries, []);

    // Oracle-encrypt a container with no identity entry under the fixture key.
    const noIdentity = oracleContainer([{ type: 99, flags: 0, data: Uint8Array.from([7]) }]);
    const cipher = createCipheriv('aes-256-gcm', oracleWrapKey, Buffer.from(iv));
    cipher.setAAD(oracleAad(String(userId), pubKey));
    const ct = Buffer.concat([cipher.update(noIdentity), cipher.final(), cipher.getAuthTag()]);
    const record = { version: 1, iv: toB64(iv), ciphertext: toB64(ct) };
    await assert.rejects(
        () => rk.unwrapRecoveryKey({ recoveryKey: keyBytes, record, userId, identityPublicKey: pubKey }),
        codeIs('ERR_CONTAINER_MISSING_IDENTITY'),
    );
});

/* ---------------------------------------------------------- unwrap negative matrix */

test('unwrap negatives: every crypto failure is the one generic error', async () => {
    const record = await rk.wrapRecoveryContainerWithDeterministicIvForTests({
        recoveryKeyBytes: keyBytes, userId, identityPublicKey: pubKey, identityPrivateKeyPkcs8: pkcs8, iv,
    });
    const generic = codeIs('ERR_RECOVERY_UNWRAP_FAILED');
    const base = { recoveryKey: keyBytes, record, userId, identityPublicKey: pubKey };

    const wrongKey = new Uint8Array(keyBytes);
    wrongKey[0] ^= 0xFF;
    await assert.rejects(() => rk.unwrapRecoveryKey({ ...base, recoveryKey: wrongKey }), generic);

    const otherText = rk.formatRecoveryKeyText(rk.generateRecoveryKeyBytes());
    await assert.rejects(() => rk.unwrapRecoveryKey({ ...base, recoveryKey: otherText }), generic);

    await assert.rejects(() => rk.unwrapRecoveryKey({ ...base, userId: userId + 1 }), generic);
    await assert.rejects(() => rk.unwrapRecoveryKey({ ...base, userId: 'someone-else' }), generic);

    const otherPair = await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']);
    const otherPub = new Uint8Array(await crypto.subtle.exportKey('raw', otherPair.publicKey));
    await assert.rejects(() => rk.unwrapRecoveryKey({ ...base, identityPublicKey: otherPub }), generic);

    await assert.rejects(() => rk.unwrapRecoveryKey({ ...base, record: { ...record, version: 2 } }), generic);
    await assert.rejects(() => rk.unwrapRecoveryKey({ ...base, record: { ...record, version: 0 } }), generic);

    const tamperedIv = Buffer.from(record.iv, 'base64');
    tamperedIv[0] ^= 0xFF;
    await assert.rejects(() => rk.unwrapRecoveryKey({ ...base, record: { ...record, iv: toB64(tamperedIv) } }), generic);

    const tamperedCt = Buffer.from(record.ciphertext, 'base64');
    tamperedCt[10] ^= 0xFF;
    await assert.rejects(() => rk.unwrapRecoveryKey({ ...base, record: { ...record, ciphertext: toB64(tamperedCt) } }), generic);

    await assert.rejects(
        () => rk.unwrapRecoveryKey({ ...base, record: { ...record, ciphertext: record.ciphertext.slice(0, -8) } }),
        generic,
    );
    await assert.rejects(() => rk.unwrapRecoveryKey({ ...base, record: { ...record, iv: '!!!' } }), generic);
    await assert.rejects(() => rk.unwrapRecoveryKey({ ...base, record: { version: 1 } }), generic);
    await assert.rejects(() => rk.unwrapRecoveryKey({ ...base, record: null }), generic);
});

test('wrap refuses a private key that does not match the supplied public key', async () => {
    const otherPair = await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']);
    const otherPub = new Uint8Array(await crypto.subtle.exportKey('raw', otherPair.publicKey));
    await assert.rejects(
        () => rk.wrapRecoveryContainer({
            recoveryKeyBytes: keyBytes, userId, identityPublicKey: otherPub, identityPrivateKeyPkcs8: pkcs8,
        }),
        codeIs('ERR_RECOVERY_INPUT'),
    );
});

/* ---------------------------------------------------------- randomness sanity */

test('randomness: two generated keys differ', () => {
    const a = rk.generateRecoveryKeyBytes();
    const b = rk.generateRecoveryKeyBytes();
    assert.notDeepEqual(a, b);
});

test('randomness: 1000 wraps of the same key never reuse an IV (statistical sanity)', async () => {
    const ivs = new Set();
    for (let i = 0; i < 1000; i++) {
        const record = await rk.wrapRecoveryContainer({
            recoveryKeyBytes: keyBytes, userId, identityPublicKey: pubKey, identityPrivateKeyPkcs8: pkcs8,
        });
        ivs.add(record.iv);
    }
    assert.equal(ivs.size, 1000);
});

test('wrap: production wrapRecoveryContainer ignores a caller-supplied iv', async () => {
    const args = {
        recoveryKeyBytes: keyBytes, userId, identityPublicKey: pubKey, identityPrivateKeyPkcs8: pkcs8, iv,
    };
    const a = await rk.wrapRecoveryContainer(args);
    const b = await rk.wrapRecoveryContainer(args);
    assert.notEqual(a.iv, toB64(iv), 'caller IV must not be used');
    assert.notEqual(a.iv, b.iv, 'each production wrap uses a fresh IV');
    assert.notEqual(a.ciphertext, b.ciphertext);
    // And the deterministic test export refuses a missing/wrong IV.
    await assert.rejects(
        () => rk.wrapRecoveryContainerWithDeterministicIvForTests({ recoveryKeyBytes: keyBytes, userId, identityPublicKey: pubKey, identityPrivateKeyPkcs8: pkcs8 }),
        codeIs('ERR_RECOVERY_INPUT'),
    );
});

/* ---------------------------------------------------------- wiring (11.2) */

test('wiring: only recovery-service.js and secret-key.js import the recovery module', () => {
    const importers = [];
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.name.endsWith('.js') && full !== path.join(ROOT, 'public/js/crypto/recovery-key.js')) {
                const source = fs.readFileSync(full, 'utf8');
                if (/(?:from\s+|import\s*\(\s*|import\s+)['"][^'"]*recovery-key\.js['"]/.test(source)) {
                    importers.push(path.relative(ROOT, full));
                }
            }
        }
    };
    walk(path.join(ROOT, 'public/js'));
    importers.sort();
    assert.deepEqual(importers, [
        'public/js/crypto/recovery-service.js',
        'public/js/crypto/secret-key.js',
    ]);
});

test('wiring: no app code imports the deterministic-IV test export', () => {
    const offenders = [];
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.name.endsWith('.js') && full !== path.join(ROOT, 'public/js/crypto/recovery-key.js')) {
                const source = fs.readFileSync(full, 'utf8');
                if (/wrapRecoveryContainerWithDeterministicIvForTests/.test(source)) {
                    offenders.push(path.relative(ROOT, full));
                }
            }
        }
    };
    walk(path.join(ROOT, 'public/js'));
    assert.deepEqual(offenders, []);
});
