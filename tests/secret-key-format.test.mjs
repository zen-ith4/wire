// ROADMAP 13.1: Secret Key text format, parser, error codes and wrong-kind
// handling (docs/SECRET_KEY_DESIGN.md §3, §5.1).
//
// The frozen fixture tests/secret-key-vectors.json supplies the §3 worked
// example and the negative text vectors. This file also pins the parser
// order (prefix kind -> length -> alphabet -> pad bits -> CRC -> zero) and
// the two-way Recovery Key / Secret Key wrong-kind messages, including the
// recovery-service copy mapping.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as sk from '../public/js/crypto/secret-key.js';
import * as rk from '../public/js/crypto/recovery-key.js';

// recovery-service.js pulls in core/auth.js, which reads localStorage at
// module load. Give it a minimal stub so the real mapping function can be
// imported in this pure Node test.
if (typeof globalThis.localStorage === 'undefined') {
    globalThis.localStorage = {
        getItem: () => null,
        setItem: () => {},
        removeItem: () => {},
    };
}
const { recoveryKeyTextError } = await import('../public/js/crypto/recovery-service.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/secret-key-vectors.json'), 'utf8'));
const recoveryFixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/recovery-key-vectors.json'), 'utf8'));

const fromHex = (hex) => Uint8Array.from(Buffer.from(hex, 'hex'));
const toHex = (bytes) => Buffer.from(bytes).toString('hex');

const keyBytes = fromHex(fixture.text.keyBytesHex);
const secretText = fixture.text.display;
const recoveryText = recoveryFixture.expected.textForm;

const INVALID_MESSAGE = 'That does not look like a Secret Key. Check it for typos and try again.';
const WRONG_KIND_MESSAGE =
    'That looks like a Recovery Key, not a Secret Key. Enter the Secret Key you saved when you turned it on, or leave this field blank if you don\'t use one.';
const ZERO_MESSAGE = 'That is not a valid Secret Key.';
const RECOVERY_WRONG_KIND_MESSAGE = 'This looks like a Secret Key, not a Recovery Key.';
const RECOVERY_SERVICE_WRONG_KIND_MESSAGE =
    'That looks like a Secret Key, not a Recovery Key. Enter your Recovery Key on this screen, or use the Secret Key field when signing in.';

const expectedMessage = (code) => {
    if (code === 'ERR_SECRET_KEY_WRONG_KIND') return WRONG_KIND_MESSAGE;
    if (code === 'ERR_SECRET_KEY_ZERO') return ZERO_MESSAGE;
    return INVALID_MESSAGE;
};

function assertSecretKeyError(fn, code, message = expectedMessage(code)) {
    let caught = null;
    try {
        fn();
    } catch (error) {
        caught = error;
    }
    assert.ok(caught, `expected ${code}`);
    assert.ok(caught instanceof sk.SecretKeyError, `expected SecretKeyError, got ${caught?.name}`);
    assert.equal(caught.name, 'SecretKeyError');
    assert.equal(caught.code, code);
    assert.equal(caught.message, message);
    return caught;
}

/* ------------------------------------------------- constants */

test('constants: format layout and frozen error codes match the design', () => {
    assert.equal(sk.SECRET_KEY_BYTES, 16);
    assert.equal(sk.SECRET_KEY_CHARS, 26);
    assert.equal(sk.SECRET_KEY_CRC_CHARS, 4);
    assert.equal(sk.SECRET_KEY_DATA_CHARS, 30);
    assert.equal(sk.SECRET_KEY_PREFIX, 'WSK1');
    assert.equal(sk.SECRET_KEY_GROUP_SIZE, 4);
    assert.equal(sk.SECRET_KEY_DISPLAY_LENGTH, 42);
    assert.equal(sk.SECRET_KEY_SLOT_BYTES, 16);

    assert.ok(Object.isFrozen(sk.SECRET_KEY_ERROR_CODES));
    assert.deepEqual({ ...sk.SECRET_KEY_ERROR_CODES }, {
        LENGTH: 'ERR_SECRET_KEY_LENGTH',
        CHARACTER: 'ERR_SECRET_KEY_CHARACTER',
        CHECKSUM: 'ERR_SECRET_KEY_CHECKSUM',
        WRONG_KIND: 'ERR_SECRET_KEY_WRONG_KIND',
        ZERO: 'ERR_SECRET_KEY_ZERO',
    });
});

/* ------------------------------------------------- KAT and format */

test('kat: the §3 worked example formats and parses exactly', () => {
    assert.equal(toHex(keyBytes), 'f0e1d2c3b4a5968778695a4b3c2d1e0f');
    assert.equal(Buffer.from(keyBytes).toString('base64'), '8OHSw7Sllod4aVpLPC0eDw==');

    assert.equal(sk.formatSecretKey(keyBytes), fixture.text.display);
    assert.equal(sk.formatSecretKey(keyBytes), 'WSK1-Y3GX-5GXM-MPB8-EY39-B95K-RB8Y-1WQ0-F0');
    assert.equal(fixture.text.display.length, sk.SECRET_KEY_DISPLAY_LENGTH);

    const payload = fixture.text.display.replaceAll('-', '').slice(sk.SECRET_KEY_PREFIX.length);
    assert.equal(payload.length, sk.SECRET_KEY_DATA_CHARS);
    assert.equal(payload.slice(0, sk.SECRET_KEY_CHARS), fixture.text.keyChars);
    assert.equal(payload.slice(sk.SECRET_KEY_CHARS), fixture.text.crcChars);
    assert.equal(fixture.text.keyChars, 'Y3GX5GXMMPB8EY39B95KRB8Y1W');
    assert.equal(fixture.text.crcChars, 'Q0F0');

    // CRC-16/CCITT-FALSE over the 16 key bytes only, big-endian.
    const crc = sk.secretKeyCrc16(keyBytes);
    assert.equal(crc, 0xb81e);
    assert.equal(crc.toString(16), fixture.text.crcHex);
    // The Secret Key and Recovery Key use the same CRC-16 primitive.
    assert.equal(rk.recoveryKeyCrc16(keyBytes), crc);
});

test('round trip: parse(format(bytes)) and format(parse(text)) preserve the key', () => {
    const parsed = sk.parseSecretKey(secretText);
    assert.deepEqual(parsed, keyBytes);
    assert.equal(toHex(parsed), fixture.text.keyBytesHex);
    assert.equal(sk.formatSecretKey(parsed), secretText);

    for (const variant of fixture.text.validVariants) {
        const got = sk.parseSecretKey(variant.text);
        assert.deepEqual(got, keyBytes, `valid variant: ${variant.name}`);
    }
});

/* ------------------------------------------------- negative fixture vectors */

test('parser negatives: every frozen negative text vector throws its exact code and copy', () => {
    const knownCodes = new Set(Object.values(sk.SECRET_KEY_ERROR_CODES));
    for (const item of fixture.negativeText) {
        assert.ok(knownCodes.has(item.code), `fixture uses a known code: ${item.name}`);
        assertSecretKeyError(() => sk.parseSecretKey(item.text), item.code);
    }
});

test('parser order: non-ASCII, length, alphabet, pad bits, CRC and zero are checked in that order', () => {
    // Non-ASCII is rejected as a character error even when the length is wrong.
    assertSecretKeyError(() => sk.parseSecretKey('\u017f'), 'ERR_SECRET_KEY_CHARACTER');
    assertSecretKeyError(() => sk.parseSecretKey('WSK1-\u017f'), 'ERR_SECRET_KEY_CHARACTER');
    // Length comes before alphabet: 29 invalid I characters is still a length error.
    assertSecretKeyError(() => sk.parseSecretKey(`WSK1-${'I'.repeat(29)}`), 'ERR_SECRET_KEY_LENGTH');
    // A 30-character payload with invalid alphabet characters is a character error.
    assertSecretKeyError(() => sk.parseSecretKey(`WSK1-${'I'.repeat(30)}`), 'ERR_SECRET_KEY_CHARACTER');

    // Wrong prefix, bare prefixes and non-strings are length errors, not wrong-kind.
    assertSecretKeyError(() => sk.parseSecretKey('WSK2-Y3GX-5GXM-MPB8-EY39-B95K-RB8Y-1WQ0-F0'), 'ERR_SECRET_KEY_LENGTH');
    assertSecretKeyError(() => sk.parseSecretKey('WSK1'), 'ERR_SECRET_KEY_LENGTH');
    assertSecretKeyError(() => sk.parseSecretKey('wsk1'), 'ERR_SECRET_KEY_LENGTH');
    for (const nonString of [null, undefined, 123, {}, keyBytes]) {
        assertSecretKeyError(() => sk.parseSecretKey(nonString), 'ERR_SECRET_KEY_LENGTH');
    }
    // A malformed Recovery Key is not "valid Recovery Key", so it is a length error.
    assertSecretKeyError(() => sk.parseSecretKey(recoveryText.slice(0, -1) + '0'), 'ERR_SECRET_KEY_LENGTH');
});

/* ------------------------------------------------- wrong kind both ways */

test('wrong kind: a Secret Key is refused by the Recovery Key parser and service with the mapped copy', () => {
    let caught = null;
    try {
        rk.parseRecoveryKey(secretText);
    } catch (error) {
        caught = error;
    }
    assert.ok(caught instanceof rk.RecoveryKeyError);
    assert.equal(caught.name, 'RecoveryKeyError');
    assert.equal(caught.code, 'ERR_RECOVERY_KEY_WRONG_KIND');
    assert.equal(caught.message, RECOVERY_WRONG_KIND_MESSAGE);

    // Prefix check is after ASCII normalisation, so lowercase and spaced WSK1
    // text is still the wrong kind before any Recovery Key length check.
    for (const text of [secretText, secretText.toLowerCase(), `  ${secretText}  `]) {
        assert.throws(() => rk.parseRecoveryKey(text), (error) => {
            assert.equal(error.code, 'ERR_RECOVERY_KEY_WRONG_KIND');
            return true;
        });
    }

    assert.equal(recoveryKeyTextError(secretText), RECOVERY_SERVICE_WRONG_KIND_MESSAGE);
    assert.equal(recoveryKeyTextError(secretText.toLowerCase()), RECOVERY_SERVICE_WRONG_KIND_MESSAGE);
    assert.equal(recoveryKeyTextError(recoveryText), null);
    assert.equal(recoveryKeyTextError(recoveryText.toLowerCase()), null);
    assert.equal(
        recoveryKeyTextError(recoveryText.slice(0, -1) + '0'),
        'That does not look like a Recovery Key. It has 55 characters in groups of four; check it for typos.'
    );
    assert.equal(recoveryKeyTextError(''), 'Enter your Recovery Key');
    assert.equal(recoveryKeyTextError('   '), 'Enter your Recovery Key');
});

test('wrong kind: a Recovery Key is refused by the Secret Key parser with the Secret Key copy', () => {
    assertSecretKeyError(() => sk.parseSecretKey(recoveryText), 'ERR_SECRET_KEY_WRONG_KIND');
    assertSecretKeyError(() => sk.parseSecretKey(recoveryText.toLowerCase()), 'ERR_SECRET_KEY_WRONG_KIND');
    assertSecretKeyError(() => sk.parseSecretKey(`  ${recoveryText.replaceAll('-', ' ')}  `), 'ERR_SECRET_KEY_WRONG_KIND');

    // A Secret Key never parses as a Recovery Key.
    assert.throws(() => rk.parseRecoveryKey(secretText), (error) => error.code === 'ERR_RECOVERY_KEY_WRONG_KIND');
});

/* ------------------------------------------------- zero sentinel */

test('all-zero sentinel: formatting and parsing refuse it; the slot helper accepts it', () => {
    const zeroBytes = new Uint8Array(sk.SECRET_KEY_BYTES);
    const zeroDisplay = 'WSK1-0000-0000-0000-0000-0000-0000-00D8-50';

    assertSecretKeyError(() => sk.formatSecretKey(zeroBytes), 'ERR_SECRET_KEY_ZERO');
    assertSecretKeyError(() => sk.parseSecretKey(zeroDisplay), 'ERR_SECRET_KEY_ZERO');
    // CRC is checked before the zero sentinel: a bad CRC on zero bytes is CHECKSUM.
    assertSecretKeyError(
        () => sk.parseSecretKey('WSK1-0000-0000-0000-0000-0000-0000-00E8-50'),
        'ERR_SECRET_KEY_CHECKSUM'
    );

    assert.deepEqual(sk.secretKeyToSlot(null), zeroBytes);
    assert.deepEqual(sk.secretKeyToSlot(undefined), new Uint8Array(16));
    assert.deepEqual(sk.secretKeyToSlot(new Uint8Array(16)), new Uint8Array(16));
});

/* ------------------------------------------------- generation */

test('generation: 16 non-zero random bytes per key; never the zero sentinel and never repeated in a sample', () => {
    const seen = new Set();
    for (let i = 0; i < 256; i++) {
        const key = sk.generateSecretKey();
        assert.ok(key instanceof Uint8Array);
        assert.equal(key.length, sk.SECRET_KEY_BYTES);
        assert.ok(key.some((byte) => byte !== 0), 'generated key must not be all-zero');
        const hex = toHex(key);
        assert.ok(!seen.has(hex), 'two generated keys collided');
        seen.add(hex);
        // Every generated key formats and parses back losslessly.
        const text = sk.formatSecretKey(key);
        assert.match(text, /^WSK1-[0-9A-HJKMNP-TV-Z]{4}(?:-[0-9A-HJKMNP-TV-Z]{4}){6}-[0-9A-HJKMNP-TV-Z]{2}$/);
        const parsed = sk.parseSecretKey(text);
        assert.deepEqual(parsed, key);
        parsed.fill(0);
        key.fill(0);
    }
    assert.equal(seen.size, 256);
});

/* ------------------------------------------------- helper and buffer ownership */

test('secretKeyToSlot: returns a fresh 16-byte copy, accepts zero, rejects every other length/type', () => {
    const key = fromHex(fixture.text.keyBytesHex);
    const before = new Uint8Array(key);
    const slot = sk.secretKeyToSlot(key);
    assert.deepEqual(slot, key);
    assert.notEqual(slot, key);
    slot.fill(0);
    assert.deepEqual(key, before, 'zeroing the slot must not zero the input key');

    for (const bad of [new Uint8Array(0), new Uint8Array(15), new Uint8Array(17), 'not bytes', [1, 2, 3], new Uint16Array(16)]) {
        assertSecretKeyError(() => sk.secretKeyToSlot(bad), 'ERR_SECRET_KEY_LENGTH', 'Secret Key must be 16 bytes.');
    }
});

test('buffer ownership: format and slot helpers leave inputs intact; parsed keys are caller-owned', () => {
    const key = fromHex(fixture.text.keyBytesHex);
    const before = new Uint8Array(key);

    const text = sk.formatSecretKey(key);
    assert.deepEqual(key, before, 'formatSecretKey must not mutate its input');

    const parsed = sk.parseSecretKey(text);
    assert.notEqual(parsed, key, 'parseSecretKey must return a fresh buffer');
    assert.deepEqual(parsed, before);
    parsed.fill(0);
    assert.deepEqual(key, before, 'zeroing the parsed key must not zero the caller input');

    const parsedAgain = sk.parseSecretKey(text);
    assert.deepEqual(parsedAgain, before, 'zeroing one parsed copy must not affect later parses');
    parsedAgain.fill(0);

    // formatSecretKey rejects every non-16-byte input before doing anything else.
    for (const bad of [new Uint8Array(0), new Uint8Array(15), new Uint8Array(17), new Uint8Array(15).fill(0), null, 'text', [0, 1]]) {
        assertSecretKeyError(() => sk.formatSecretKey(bad), 'ERR_SECRET_KEY_LENGTH', 'Secret Key must be 16 bytes.');
    }
});
