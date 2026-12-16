// tests/fuzz/dm-v2-envelope-fuzz.test.mjs
//
// Seeded fuzzing for the DM v3 envelope parser (roadmap 12.3: v2 deleted). The parser takes an already
// parsed JS value (the JSON parse happens in the caller), so the mutations here
// are field-level: wrong types, missing/extra/duplicated fields, huge numbers,
// null/arrays instead of objects, and byte-level edits inside the base64/string
// fields. If a mutation is accepted, the normalised result must itself be
// structurally valid and canonical: re-encoding its iv/senderFp/ciphertext
// gives the same bytes. If it is rejected, the only allowed error is
// DmV2ValidationError.
//
// This exercises the PARSER only. A mutation inside `ciphertext` is structurally
// valid and is accepted here; tampering is detected later by AES-GCM, which is
// covered by the e1-e4 tamper tests, not by this file.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
    DM_V3_VERSION,
    DM_V2_ALGORITHM,
    DM_V2_IV_LENGTH,
    DM_V2_FINGERPRINT_LENGTH,
    DM_V2_MAX_CIPHERTEXT_LENGTH,
    buildDmV3Envelope,
    validateDmV3Envelope,
    DmV2ValidationError
} from '../../public/js/crypto/messages/dm-v2.js';

const SEED = Number(process.env.SEED ?? 0x5eed1234) >>> 0;
const ITERS = Math.min(Number(process.env.FUZZ_ITERS ?? 300), 5000);
const SYNC_LIMIT_MS = 250;
const HEAP_SLACK = 16 * 1024 * 1024;

// mulberry32: small seeded PRNG, deterministic for a given seed.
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
    const kinds = depth >= 3
        ? ['null', 'bool', 'number', 'string']
        : ['null', 'bool', 'number', 'string', 'array', 'object'];
    switch (pick(kinds)) {
        case 'null': return null;
        case 'bool': return rng() < 0.5;
        case 'number': return pick([0, 1, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, 1e308, NaN, Infinity]);
        case 'string': return randomString(40);
        case 'array': return Array.from({ length: int(4) }, () => randomJson(depth + 1));
        default: {
            const obj = {};
            const n = int(4);
            for (let i = 0; i < n; i++) obj[randomString(8) || `k${i}`] = randomJson(depth + 1);
            return obj;
        }
    }
}

const b64 = (bytes) => Buffer.from(bytes).toString('base64');
const validEnvelope = () => buildDmV3Envelope({
    ciphertext: b64(new Uint8Array(32).fill(7)),
    iv: Uint8Array.from({ length: DM_V2_IV_LENGTH }, (_, i) => i),
    senderFp: Uint8Array.from({ length: DM_V2_FINGERPRINT_LENGTH }, (_, i) => i),
    senderId: 12,
    recipientId: 34
});

const clone = (value) => JSON.parse(JSON.stringify(value));
const INPUT_PATHS = [
    ['senderId'],
    ['recipientId'],
    ['encryption'],
    ['encryption', 'version'],
    ['encryption', 'algorithm'],
    ['encryption', 'iv'],
    ['encryption', 'senderFp'],
    ['encryption', 'keyMaterial'],
    ['encryption', 'keyMaterial', 'scheme'],
    ['encryption', 'ciphertext']
];

function setPath(obj, path, value) {
    let target = obj;
    for (let i = 0; i < path.length - 1; i++) {
        const key = path[i];
        if (target[key] === null || typeof target[key] !== 'object') target[key] = {};
        target = target[key];
    }
    target[path[path.length - 1]] = value;
}

function deletePath(obj, path) {
    let target = obj;
    for (let i = 0; i < path.length - 1; i++) {
        const key = path[i];
        if (target[key] === null || typeof target[key] !== 'object') return;
        target = target[key];
    }
    delete target[path[path.length - 1]];
}

function where(iter, parser, kind) {
    return `seed=${SEED} iter=${iter} parser=${parser} mutation=${kind}`;
}

function inputSize(input) {
    if (typeof input === 'string') return input.length;
    try { return JSON.stringify(input)?.length ?? 0; } catch { return 0; }
}

function callBounded(ctx, input, fn) {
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
    assert.ok(elapsed <= SYNC_LIMIT_MS, `${ctx}: took ${elapsed.toFixed(1)} ms (limit ${SYNC_LIMIT_MS} ms)`);
    assert.ok(heap <= HEAP_SLACK + size * 32,
        `${ctx}: heap grew ${heap} bytes for a ${size}-byte input (limit ${HEAP_SLACK + size * 32})`);
    return { result, error };
}

function assertCanonical(parsed, ctx) {
    assert.equal(parsed.version, DM_V3_VERSION, `${ctx}: version`);
    assert.equal(parsed.algorithm, DM_V2_ALGORITHM, `${ctx}: algorithm`);
    // The shape validator does not pin the scheme VALUE (the receiver's
    // isDmV3KnownScheme does); a mutated-but-string scheme may be accepted here.
    assert.equal(typeof parsed.keyMaterial?.scheme, 'string', `${ctx}: keyMaterial scheme is a string`);

    for (const [name, bytes, length] of [
        ['iv', Buffer.from(parsed.iv, 'base64'), DM_V2_IV_LENGTH],
        ['senderFp', Buffer.from(parsed.senderFp, 'base64'), DM_V2_FINGERPRINT_LENGTH],
        ['ciphertext', Buffer.from(parsed.ciphertext, 'base64'), null]
    ]) {
        assert.ok(Number.isInteger(parsed.senderId) && parsed.senderId > 0, `${ctx}: senderId`);
        assert.ok(Number.isInteger(parsed.recipientId) && parsed.recipientId > 0, `${ctx}: recipientId`);
        assert.equal(bytes.toString('base64'), parsed[name], `${ctx}: ${name} is canonical base64`);
        if (length !== null) assert.equal(bytes.length, length, `${ctx}: ${name} length`);
        if (name === 'ciphertext') {
            assert.ok(bytes.length > 0 && bytes.length <= DM_V2_MAX_CIPHERTEXT_LENGTH, `${ctx}: ciphertext size`);
        }
    }
}

function classify(ctx, input) {
    const { result, error } = callBounded(ctx, input, () => validateDmV3Envelope(input));
    if (error) {
        assert.ok(error instanceof DmV2ValidationError,
            `${ctx}: threw ${error?.constructor?.name || '?'}: ${error?.message}`);
        return 'rejected';
    }
    assertCanonical(result, ctx);
    return 'accepted';
}

function randomPayload() {
    if (rng() < 0.65) {
        const payload = clone(validEnvelope());
        const fields = int(3);
        for (let i = 0; i < fields; i++) {
            setPath(payload, pick(INPUT_PATHS), randomJson());
        }
        return payload;
    }
    const payload = {};
    const n = int(7);
    for (let i = 0; i < n; i++) {
        payload[pick(['encryption', 'senderId', 'recipientId', 'version', 'algorithm', 'extra'])] = randomJson();
    }
    return payload;
}

test(`fuzz: random JSON shapes never throw anything but DmV2ValidationError (seed=${SEED}, iters=${ITERS})`, () => {
    let accepted = 0;
    let rejected = 0;
    for (let i = 0; i < ITERS; i++) {
        const payload = randomPayload();
        const ctx = where(i, 'validateDmV3Envelope', 'random-shape');
        if (classify(ctx, payload) === 'accepted') accepted++;
        else rejected++;
    }
    console.log(`# dm random shapes: seed=${SEED} accepted=${accepted} rejected=${rejected}`);
});

function mutate(env, kind) {
    if (kind === 'duplicate-key') {
        const text = JSON.stringify(env);
        const key = pick(['senderId', 'iv', 'ciphertext']);
        const match = text.match(new RegExp(`"${key}":"?[^",}]*"?`));
        if (!match) return env;
        const field = match[0];
        const replacement = `"${key}":${JSON.stringify(randomJson())}`;
        return JSON.parse(text.replace(field, `${field},${replacement}`));
    }

    const out = clone(env);
    const path = pick(INPUT_PATHS);

    if (kind === 'delete-field') {
        deletePath(out, path);
        return out;
    }
    if (kind === 'extra-field') {
        out[pick(['extra', '__proto__', 'constructor'])] = randomJson();
        return out;
    }
    if (kind === 'wrong-type') {
        setPath(out, path, pick([null, true, false, [12], { x: 1 }, 1e308, -7, 1.5, 'not-base64', '', randomString()]));
        return out;
    }
    if (kind === 'huge-number') {
        setPath(out, path, pick([Number.MAX_SAFE_INTEGER + 1, 1e308, -1, 0, 2 ** 53]));
        return out;
    }

    // Byte-level edits: only strings can be edited this way.
    let current = path.reduce((value, key) => value?.[key], out);
    if (typeof current !== 'string') {
        current = pick([b64(new Uint8Array(12)), b64(new Uint8Array(32)), '0123456789abcdef', 'A'.repeat(64)]);
        setPath(out, path, current);
    }
    if (kind === 'bit-flip' && current.length) {
        const at = int(current.length - 1);
        const replacement = pick(['A', '=', '/', '+', ' ', '\n', 'z', '0']);
        setPath(out, path, current.slice(0, at) + replacement + current.slice(at + 1));
    } else if (kind === 'delete-byte' && current.length) {
        const at = int(current.length - 1);
        setPath(out, path, current.slice(0, at) + current.slice(at + 1));
    } else if (kind === 'insert-byte') {
        const at = int(current.length);
        setPath(out, path, current.slice(0, at) + pick(['A', '=', ' ', '\n', '\u0000']) + current.slice(at));
    } else if (kind === 'truncate') {
        setPath(out, path, current.slice(0, int(current.length)));
    } else if (kind === 'unpadded-base64') {
        setPath(out, path, current.replace(/=+$/, ''));
    }
    return out;
}

test(`fuzz: mutations of a valid envelope are rejected safely or accepted canonically (seed=${SEED}, iters=${ITERS})`, () => {
    const env = validEnvelope();
    const kinds = [
        'bit-flip', 'delete-byte', 'insert-byte', 'truncate', 'unpadded-base64',
        'wrong-type', 'huge-number', 'delete-field', 'extra-field', 'duplicate-key'
    ];
    const counts = Object.fromEntries(kinds.map((k) => [k, { accepted: 0, rejected: 0 }]));
    for (let i = 0; i < ITERS; i++) {
        const kind = pick(kinds);
        const input = mutate(env, kind);
        const ctx = where(i, 'validateDmV3Envelope', kind);
        const outcome = classify(ctx, input);
        counts[kind][outcome]++;
    }
    console.log(`# dm mutations: seed=${SEED} ${JSON.stringify(counts)}`);
});
