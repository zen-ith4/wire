// tests/fuzz/groups-codec-signing-fuzz.test.mjs
//
// Seeded fuzzing for the group codec, the signed-bytes encoder and the Sender
// Key id derivation:
//
//   * encodeFields(...parts) has no decoder in the product tree, so a small
//     test-side decoder reads the same 1-byte type + 4-byte big-endian length
//     format and checks decode(encode(x)) == x and re-encode == original bytes.
//   * encodeSignedBytes(fields) is the canonical byte string signed by a group
//     message; accepted input must decode to exactly eight fields of the
//     documented shape.
//   * verifyMessage() documents "NEVER throws"; random keys/signatures/fields
//     must return a boolean, never throw.
//   * deriveSenderKeyId() may only throw its own plain Error for bad root/key
//     lengths; accepted input returns 64 lowercase hex chars.
//
// Length-prefix tampering is applied to encoded codec bytes: a declared length
// larger than the remaining input must be rejected by the decoder without a huge
// allocation. See the test title for the resource limits.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { encodeFields, base64ToBytes, bytesToBase64 } from '../../public/js/crypto/groups/codec.js';
import { readNonce, nonceFromCounter } from '../../public/js/crypto/groups/message-crypto.js';
import {
    SIG_LABEL,
    SIGNATURE_LENGTH,
    encodeSignedBytes,
    verifyMessage,
    generateSigningKeyPair,
    importVerifyKey,
    SigningFormatError
} from '../../public/js/crypto/groups/signing.js';
import { deriveSenderKeyId } from '../../public/js/crypto/groups/sender-key-id.js';

const SEED = Number(process.env.SEED ?? 0x5eed1234) >>> 0;
const ITERS = Math.min(Number(process.env.FUZZ_ITERS ?? 300), 5000);
const SYNC_LIMIT_MS = 250;
const ASYNC_LIMIT_MS = 2000;
const HEAP_SLACK = 16 * 1024 * 1024;

function mulberry32(seed) {
    let a = seed >>> 0;
    return function next() {
        a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const rng = mulberry32(SEED);
const pick = (arr) => arr[Math.floor(rng() * arr.length)];
const int = (max) => Math.floor(rng() * (max + 1));

function randomString(max = 80) {
    const alphabet = 'abcXYZ019+/=-_ "\\\n\t{}[]:,\u0000é日🔐';
    let out = '';
    const len = int(max);
    for (let i = 0; i < len; i++) out += alphabet[int(alphabet.length - 1)];
    return out;
}

function randomBytes(max = 64) {
    const out = new Uint8Array(int(max));
    for (let i = 0; i < out.length; i++) out[i] = int(255);
    return out;
}

function randomJson(depth = 0) {
    const kinds = depth >= 2
        ? ['null', 'bool', 'number', 'string']
        : ['null', 'bool', 'number', 'string', 'array', 'object'];
    switch (pick(kinds)) {
        case 'null': return null;
        case 'bool': return rng() < 0.5;
        case 'number': return pick([0, 1, -1, 1.5, 2 ** 53, 1e308, NaN, Infinity]);
        case 'string': return randomString(40);
        case 'array': return Array.from({ length: int(3) }, () => randomJson(depth + 1));
        default: {
            const obj = {};
            const n = int(3);
            for (let i = 0; i < n; i++) obj[randomString(6) || `k${i}`] = randomJson(depth + 1);
            return obj;
        }
    }
}

function where(iter, parser, kind) {
    return `seed=${SEED} iter=${iter} parser=${parser} mutation=${kind}`;
}

function inputSize(input) {
    if (typeof input === 'string') return input.length;
    if (input instanceof Uint8Array) return input.length;
    try { return JSON.stringify(input)?.length ?? 0; } catch { return 0; }
}

function callBounded(ctx, input, limitMs, fn) {
    const size = inputSize(input);
    const before = process.memoryUsage().heapUsed;
    const start = performance.now();
    let result;
    let error;
    try {
        result = fn();
    } catch (e) {
        error = e;
    }
    const elapsed = performance.now() - start;
    const heap = process.memoryUsage().heapUsed - before;
    assert.ok(elapsed <= limitMs, `${ctx}: took ${elapsed.toFixed(1)} ms (limit ${limitMs} ms)`);
    assert.ok(heap <= HEAP_SLACK + size * 32,
        `${ctx}: heap grew ${heap} bytes for a ${size}-byte input (limit ${HEAP_SLACK + size * 32})`);
    return { result, error };
}

async function callBoundedAsync(ctx, input, limitMs, fn) {
    const size = inputSize(input);
    const before = process.memoryUsage().heapUsed;
    const start = performance.now();
    let result;
    let error;
    try {
        result = await fn();
    } catch (e) {
        error = e;
    }
    const elapsed = performance.now() - start;
    const heap = process.memoryUsage().heapUsed - before;
    assert.ok(elapsed <= limitMs, `${ctx}: took ${elapsed.toFixed(1)} ms (limit ${limitMs} ms)`);
    assert.ok(heap <= HEAP_SLACK + size * 32,
        `${ctx}: heap grew ${heap} bytes for a ${size}-byte input (limit ${HEAP_SLACK + size * 32})`);
    return { result, error };
}

/* ------------------------------------------------------------------ codec */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });
const view = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

// Test-side decoder for the production encoder's documented format.
function decodeFields(bytes) {
    if (!(bytes instanceof Uint8Array)) throw new Error('decodeFields: expected bytes');
    const out = [];
    let offset = 0;
    while (offset < bytes.length) {
        if (bytes.length - offset < 5) throw new Error('decodeFields: truncated length header');
        const type = bytes[offset];
        if (type !== 0 && type !== 1) throw new Error(`decodeFields: invalid type byte ${type}`);
        const length = view(bytes).getUint32(offset + 1);
        if (length > bytes.length - offset - 5) {
            throw new Error(`decodeFields: declared length ${length} exceeds ${bytes.length - offset - 5} remaining bytes`);
        }
        out.push({ type, bytes: bytes.slice(offset + 5, offset + 5 + length) });
        offset += 5 + length;
    }
    return out;
}

function expectedBytes(part) {
    return part instanceof Uint8Array ? part : textEncoder.encode(String(part));
}

test(`fuzz: codec encode/decode round-trips and length tampering is rejected (seed=${SEED}, iters=${ITERS})`, () => {
    let accepted = 0;
    for (let i = 0; i < ITERS; i++) {
        const parts = Array.from({ length: int(6) }, () => pick([
            () => randomString(32),
            () => pick([0, -3, 42, Number.MAX_SAFE_INTEGER, 1.5]),
            () => randomBytes(48)
        ])());
        const ctx = where(i, 'encodeFields', 'valid-parts');
        const { result, error } = callBounded(ctx, parts, SYNC_LIMIT_MS, () => encodeFields(...parts));
        assert.equal(error, undefined, `${ctx}: ${error?.message}`);
        const decoded = decodeFields(result);
        assert.equal(decoded.length, parts.length, `${ctx}: field count`);
        for (let j = 0; j < parts.length; j++) {
            const expected = expectedBytes(parts[j]);
            assert.equal(decoded[j].type, parts[j] instanceof Uint8Array ? 1 : 0, `${ctx}: field ${j} type`);
            assert.deepEqual(decoded[j].bytes, expected, `${ctx}: field ${j} bytes`);
        }
        const reencoded = encodeFields(...decoded.map((field) =>
            field.type === 1 ? field.bytes : textDecoder.decode(field.bytes)));
        assert.deepEqual(reencoded, result, `${ctx}: re-encode equals original bytes`);

        // Length-prefix tampering: a huge declared length must be rejected by the
        // decoder and must not make it allocate.
        const tampered = result.slice();
        if (tampered.length >= 5) {
            view(tampered).setUint32(1, 0xffffffff);
            const tamperCtx = where(i, 'decodeFields', 'length-tamper');
            const tamperedResult = callBounded(tamperCtx, tampered, SYNC_LIMIT_MS, () => decodeFields(tampered));
            assert.ok(tamperedResult.error instanceof Error, `${tamperCtx}: declared length must be rejected`);
        }
        accepted++;
    }
    console.log(`# codec round-trips: seed=${SEED} iterations=${accepted}`);
});

test(`fuzz: encodeFields rejects unsupported part types with a plain Error (seed=${SEED}, iters=${ITERS})`, () => {
    const bad = [null, undefined, true, false, {}, [], Symbol('x'), 1n, () => 1, new Date()];
    for (let i = 0; i < ITERS; i++) {
        const ctx = where(i, 'encodeFields', 'bad-part');
        const value = pick(bad);
        const { error } = callBounded(ctx, value, SYNC_LIMIT_MS, () => encodeFields(value));
        assert.ok(error instanceof Error, `${ctx}: expected an Error`);
        assert.ok(!(error instanceof TypeError) && !(error instanceof RangeError),
            `${ctx}: threw ${error?.constructor?.name}: ${error?.message}`);
        assert.match(error.message, /encodeFields: unsupported field type/, `${ctx}: message`);
    }
});

test(`fuzz: base64ToBytes exposes only its own Error and returns bytes (seed=${SEED}, iters=${ITERS})`, () => {
    const nonStrings = [null, undefined, true, 0, {}, [], new Uint8Array(4), () => 'AA==', Symbol('x')];
    for (let i = 0; i < ITERS; i++) {
        const ctx = where(i, 'base64ToBytes', 'random-input');
        const input = rng() < 0.35 ? pick(nonStrings) : randomString(120);
        const { result, error } = callBounded(ctx, input, SYNC_LIMIT_MS, () => base64ToBytes(input));
        if (error) {
            assert.ok(error instanceof Error, `${ctx}: expected an Error`);
            assert.ok(!(error instanceof TypeError) && !(error instanceof RangeError) && error.name !== 'DOMException',
                `${ctx}: threw ${error?.constructor?.name}/${error?.name}: ${error?.message}`);
            assert.equal(error.message, 'Invalid Base64 data', `${ctx}: message`);
            continue;
        }
        assert.ok(result instanceof Uint8Array, `${ctx}: returns bytes`);
        // atob() accepts some non-canonical spellings; the decoded bytes must at
        // least survive one canonical encode/decode round trip. An empty string
        // is rejected by base64ToBytes, so empty bytes have nothing to re-decode.
        if (result.length) {
            assert.deepEqual(base64ToBytes(bytesToBase64(result)), result, `${ctx}: re-decode equals the bytes`);
        }
    }
});

/* --------------------------------------------------------------- readNonce */

test(`fuzz: readNonce returns a safe counter or a plain Error (seed=${SEED}, iters=${ITERS})`, () => {
    for (let i = 0; i < ITERS; i++) {
        const ctx = where(i, 'readNonce', 'random-input');
        const input = rng() < 0.7
            ? randomBytes(16)
            : pick([null, undefined, 'AAAAAAAAAAAAAAAA', new Uint8Array(0), new Uint8Array(11), new Uint8Array(13), {}, [1, 2, 3]]);
        const { result, error } = callBounded(ctx, input, SYNC_LIMIT_MS, () => readNonce(input));
        if (error) {
            assert.ok(error instanceof Error, `${ctx}: expected an Error`);
            assert.ok(!(error instanceof TypeError) && !(error instanceof RangeError) && error.name !== 'DOMException',
                `${ctx}: threw ${error?.constructor?.name}/${error?.name}: ${error?.message}`);
            assert.match(error.message, /^(Invalid AES-GCM IV length|Counter out of range)$/, `${ctx}: message`);
            continue;
        }
        assert.ok(input instanceof Uint8Array && input.length === 12, `${ctx}: only a 12-byte iv is accepted`);
        assert.ok(Number.isSafeInteger(result.counter) && result.counter >= 0, `${ctx}: counter is a safe integer`);
        assert.deepEqual(nonceFromCounter(result.counter, result.prefix), input, `${ctx}: nonce round-trips`);
    }
});

/* ---------------------------------------------------------------- signing */

function baseFields(over = {}) {
    return {
        groupId: 7,
        senderKeyId: 'a'.repeat(64),
        counter: 41,
        iv: Uint8Array.from({ length: 12 }, (_, i) => i + 1),
        ciphertext: Uint8Array.from({ length: 40 }, (_, i) => (i * 7) & 0xff),
        replyToId: 123,
        attachment: new Uint8Array(0),
        ...over
    };
}

function assertSignedCanonical(bytes, ctx) {
    const decoded = decodeFields(bytes);
    assert.equal(decoded.length, 8, `${ctx}: field count`);
    assert.equal(decoded[0].type, 0, `${ctx}: label type`);
    assert.equal(textDecoder.decode(decoded[0].bytes), SIG_LABEL, `${ctx}: label`);
    assert.equal(decoded[4].type, 1, `${ctx}: iv type`);
    assert.equal(decoded[4].bytes.length, 12, `${ctx}: iv length`);
    assert.equal(decoded[5].type, 1, `${ctx}: ciphertext type`);
    assert.ok(decoded[5].bytes.length > 0, `${ctx}: ciphertext non-empty`);
    assert.equal(decoded[7].type, 1, `${ctx}: attachment type`);

    const reply = decoded[6];
    assert.ok(
        (reply.type === 1 && reply.bytes.length === 0) ||
        (reply.type === 0 && /^[1-9]\d*$/.test(textDecoder.decode(reply.bytes))),
        `${ctx}: reply slot is raw-empty or positive decimal text`
    );

    const reencoded = encodeSignedBytes({
        groupId: Number(textDecoder.decode(decoded[1].bytes)),
        senderKeyId: textDecoder.decode(decoded[2].bytes),
        counter: Number(textDecoder.decode(decoded[3].bytes)),
        iv: decoded[4].bytes,
        ciphertext: decoded[5].bytes,
        replyToId: reply.type === 1 ? null : Number(textDecoder.decode(reply.bytes)),
        attachment: decoded[7].bytes
    });
    assert.deepEqual(reencoded, bytes, `${ctx}: re-encode equals original bytes`);
}

test(`fuzz: encodeSignedBytes accepts only canonical fields and throws SigningFormatError (seed=${SEED}, iters=${ITERS})`, () => {
    const fields = baseFields();
    const fieldsToMutate = ['groupId', 'senderKeyId', 'counter', 'iv', 'ciphertext', 'replyToId', 'attachment'];
    const values = [null, undefined, true, false, 0, -1, 1.5, 2 ** 53, '', 'x', [], {}, new Uint8Array(0), new Uint8Array(13), randomJson()];
    let accepted = 0;
    for (let i = 0; i < ITERS; i++) {
        const next = { ...fields };
        if (rng() < 0.8) next[pick(fieldsToMutate)] = pick(values);
        const ctx = where(i, 'encodeSignedBytes', 'mutated-fields');
        const { result, error } = callBounded(ctx, next, SYNC_LIMIT_MS, () => encodeSignedBytes(next));
        if (error) {
            assert.ok(error instanceof SigningFormatError,
                `${ctx}: threw ${error?.constructor?.name}: ${error?.message}`);
            continue;
        }
        assertSignedCanonical(result, ctx);
        accepted++;
    }
    console.log(`# signed-bytes accepted mutations: seed=${SEED} accepted=${accepted}/${ITERS}`);
});

test(`fuzz: verifyMessage never throws for random keys, signatures or fields (seed=${SEED}, iters=${ITERS})`, async () => {
    const { privateKey, publicKeyRaw } = await generateSigningKeyPair();
    const verifyKey = await importVerifyKey(publicKeyRaw);
    const good = baseFields();
    const { signMessage } = await import('../../public/js/crypto/groups/signing.js');
    const goodSig = await signMessage(privateKey, good);
    assert.equal(await verifyMessage(verifyKey, goodSig, good), true, 'control: a real signature verifies');

    for (let i = 0; i < ITERS; i++) {
        const ctx = where(i, 'verifyMessage', 'random-input');
        const signature = rng() < 0.5 ? randomBytes(SIGNATURE_LENGTH + 20) : goodSig;
        const fields = rng() < 0.5 ? baseFields({
            [pick(['iv', 'ciphertext', 'senderKeyId', 'groupId', 'counter', 'replyToId', 'attachment'])]: randomJson()
        }) : good;
        const { result, error } = await callBoundedAsync(ctx, fields, ASYNC_LIMIT_MS, () => verifyMessage(verifyKey, signature, fields));
        assert.equal(error, undefined, `${ctx}: verifyMessage must not throw (${error?.message})`);
        assert.equal(typeof result, 'boolean', `${ctx}: verifyMessage returns a boolean`);
        if (signature !== goodSig) assert.equal(result, false, `${ctx}: a wrong signature does not verify`);
    }
});

/* ---------------------------------------------------------- sender key id */

test(`fuzz: deriveSenderKeyId returns 64 hex chars or a plain Error (seed=${SEED}, iters=${Math.ceil(ITERS / 2)})`, async () => {
    const iters = Math.ceil(ITERS / 2);
    for (let i = 0; i < iters; i++) {
        const ctx = where(i, 'deriveSenderKeyId', 'random-args');
        const groupId = pick([1, 2 ** 31, -1, 0, 1.5, '7', true, [9], {}]);
        const ownerUserId = pick([1, 2, -1, 0, '3', false, [4]]);
        const epoch = pick([1, 2, 0, -1, '5', true]);
        const root = randomBytes(40);
        const signPub = randomBytes(70);
        if (rng() < 0.25) signPub[0] = 0x04;
        const { result, error } = await callBoundedAsync(ctx, { groupId, ownerUserId, epoch, root, signPub }, ASYNC_LIMIT_MS,
            () => deriveSenderKeyId(groupId, ownerUserId, epoch, root, signPub));
        if (error) {
            assert.ok(error instanceof Error, `${ctx}: expected an Error`);
            assert.ok(!(error instanceof TypeError) && !(error instanceof RangeError) && error.name !== 'DOMException',
                `${ctx}: threw ${error?.constructor?.name}/${error?.name}: ${error?.message}`);
            continue;
        }
        assert.match(result, /^[0-9a-f]{64}$/, `${ctx}: id is 64 lowercase hex chars`);
    }
});
