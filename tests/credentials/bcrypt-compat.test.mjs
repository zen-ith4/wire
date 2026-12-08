// bcryptjs must read hashes produced by the native bcrypt package this repo
// used before the migration: both the $2a$ and $2b$ prefixes, a non-ASCII
// password, and one near bcrypt's 72-byte limit. The reverse direction is
// covered too: a bcryptjs-made hash must verify through the app's
// comparePassword().
//
// Every hash below is a stored literal, generated once on 2026-12-08 with
// native bcrypt 6.0.0 (except the bcryptjs one), so this test needs only
// bcryptjs at run time:
//
//   const b = require('bcrypt');
//   const salt = await b.genSalt(12, 'a' | 'b');
//   await b.hash(password, salt);
//   // reverse case:
//   const js = require('bcryptjs');
//   await js.hash('compat-bcryptjs-pass', 12);
//
// bcrypt salts are random, so re-running that snippet prints different,
// equally valid hashes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const bcrypt = require(path.join(ROOT, 'node_modules', 'bcryptjs'));
const { comparePassword } = require(path.join(ROOT, 'utils', 'password.js'));

// native bcrypt 6.0.0, $2a$, cost 12
const NATIVE_2A_HASH = '$2a$12$7smEz.iXNS4GKrVHO1Uw8OaEuXNFjnCZmXkJ7SuUVYm7astAcTOpG';
const NATIVE_2A_PASSWORD = 'compat-2a-pass';

// native bcrypt 6.0.0, $2b$, cost 12
const NATIVE_2B_HASH = '$2b$12$IrIb3xJjd1n8.l97aKU9aO8yiYq631PqQqVMueNEaNweHxFVlOHTC';
const NATIVE_2B_PASSWORD = 'compat-2b-pass';

// native bcrypt 6.0.0, $2b$, cost 12
const NATIVE_NON_ASCII_HASH = '$2b$12$IrIb3xJjd1n8.l97aKU9aO3/VvjidgpiqIQiUhjdXRfoO35C1pcau';
const NATIVE_NON_ASCII_PASSWORD = 'pässwörd-日本語-🔐';

// native bcrypt 6.0.0, $2b$, cost 12, password is exactly 72 ASCII bytes
const NATIVE_72_BYTE_HASH = '$2b$12$IrIb3xJjd1n8.l97aKU9aOr/yaI/ukK0y2vzkb9d0VhMVjEib6P/q';
const NATIVE_72_BYTE_PASSWORD = 'A'.repeat(72);

// bcryptjs 2.4.3, $2a$, cost 12
const BCRYPTJS_HASH = '$2a$12$EH6h2MzWJUiVAozslbxjm.27HKxhu8e59jL30ENXhsbq1tPn8ov/2';
const BCRYPTJS_PASSWORD = 'compat-bcryptjs-pass';

const FIXTURES = [
    ['native $2a$', NATIVE_2A_HASH, NATIVE_2A_PASSWORD],
    ['native $2b$', NATIVE_2B_HASH, NATIVE_2B_PASSWORD],
    ['native non-ASCII', NATIVE_NON_ASCII_HASH, NATIVE_NON_ASCII_PASSWORD],
    ['native 72-byte', NATIVE_72_BYTE_HASH, NATIVE_72_BYTE_PASSWORD],
    ['bcryptjs $2a$', BCRYPTJS_HASH, BCRYPTJS_PASSWORD],
];

test('bcryptjs verifies native bcrypt hashes with both $2a$ and $2b$ prefixes', async () => {
    assert.ok(NATIVE_2A_HASH.startsWith('$2a$'));
    assert.ok(NATIVE_2B_HASH.startsWith('$2b$'));
    assert.equal(await bcrypt.compare(NATIVE_2A_PASSWORD, NATIVE_2A_HASH), true);
    assert.equal(await bcrypt.compare(NATIVE_2B_PASSWORD, NATIVE_2B_HASH), true);
});

test('bcryptjs verifies a native hash of a non-ASCII password', async () => {
    assert.equal(await bcrypt.compare(NATIVE_NON_ASCII_PASSWORD, NATIVE_NON_ASCII_HASH), true);
    assert.equal(await bcrypt.compare('pässwörd-日本語', NATIVE_NON_ASCII_HASH), false);
});

test('bcryptjs verifies a native hash of a password at the 72-byte limit', async () => {
    assert.equal(NATIVE_72_BYTE_PASSWORD.length, 72);
    assert.equal(await bcrypt.compare(NATIVE_72_BYTE_PASSWORD, NATIVE_72_BYTE_HASH), true);
    assert.equal(await bcrypt.compare('A'.repeat(71), NATIVE_72_BYTE_HASH), false);
});

test('the app comparePassword accepts every stored fixture, including a bcryptjs hash', async () => {
    for (const [label, hash, password] of FIXTURES) {
        assert.equal(await comparePassword(password, hash), true, `${label} must verify through comparePassword`);
    }
});

test('the app comparePassword rejects a wrong password for every fixture', async () => {
    for (const [label, hash] of FIXTURES) {
        assert.equal(await comparePassword('definitely-not-the-password', hash), false, `${label} must reject a wrong password`);
    }
});
