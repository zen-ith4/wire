// tests/tui/config.test.mjs
//
// The Config screen's read-only .env/effective comparison. The load-bearing
// assertions are: secret keys carry only a state, and no secret value ever
// appears in the returned object or the rendered frame.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { render } from 'ink-testing-library';
import {
  isSecretKey,
  parseEnvFile,
  secretState,
  describeConfig,
  loadConfig,
} from '../../scripts/tui/lib/config.mjs';
import ConfigScreen from '../../scripts/tui/screens/Config.mjs';

const flush = () => new Promise((resolve) => setTimeout(resolve, 60));

const GOOD_SECRET = 'a'.repeat(64);
const FILE_SECRET = 'f'.repeat(20);
const ENV_SECRET = 'e'.repeat(40);

test('parseEnvFile follows dotenv: export, quotes, comments, blank lines', () => {
  const pairs = parseEnvFile(`
# comment
HOST=127.0.0.1
export PORT=3003
EMPTY=
QUOTED="Wire <no-reply@example.com>"
SINGLE='x y'
INLINE=value # trailing comment
not an assignment
  SPACED  =  padded
`);
  assert.deepEqual(pairs, [
    { key: 'HOST', value: '127.0.0.1' },
    { key: 'PORT', value: '3003' },
    { key: 'EMPTY', value: '' },
    { key: 'QUOTED', value: 'Wire <no-reply@example.com>' },
    { key: 'SINGLE', value: 'x y' },
    { key: 'INLINE', value: 'value' },
    { key: 'SPACED', value: 'padded' },
  ]);
});

test('isSecretKey covers the server secrets and credential-shaped names only', () => {
  assert.equal(isSecretKey('JWT_SECRET'), true);
  assert.equal(isSecretKey('EMAIL_VERIFICATION_SECRET'), true);
  assert.equal(isSecretKey('KDF_FAKE_SALT_SECRET'), true);
  assert.equal(isSecretKey('TOTP_ENC_KEY'), true);
  assert.equal(isSecretKey('SMTP_PASSWORD'), true);
  assert.equal(isSecretKey('GOOGLE_APPLICATION_CREDENTIALS'), true);
  assert.equal(isSecretKey('HOST'), false);
  assert.equal(isSecretKey('PUBLIC_HOST'), false);
  assert.equal(isSecretKey('TLS_CERT_FINGERPRINT'), false);
  assert.equal(isSecretKey('SMTP_USER'), false);
});

test('secretState mirrors the pre-flight states without exposing a value', () => {
  assert.equal(secretState(''), 'missing');
  assert.equal(secretState(null), 'missing');
  assert.equal(secretState('CHANGE_ME'), 'placeholder');
  assert.equal(secretState('short'), 'too short');
  assert.equal(secretState(GOOD_SECRET), 'set');
  assert.equal(secretState('a7f3c9e2d1b80456fe2a8c91d4b673e5f01a9c8d7e3b2456a0c7d8e9f1b2c3d4'), 'example');
});

test('describeConfig compares file and effective values and masks every secret', () => {
  const fileText = [
    'HOST=127.0.0.1',
    'PORT=3003',
    'JWT_SECRET=CHANGE_ME',
    `SMTP_PASSWORD=${FILE_SECRET}`,
    'SMTP_USER=mailer@example.com',
  ].join('\n');
  const env = {
    HOST: '0.0.0.0',
    PORT: '3003',
    JWT_SECRET: 'CHANGE_ME',
    SMTP_PASSWORD: ENV_SECRET,
    SMTP_USER: 'mailer@example.com',
    KDF_FAKE_SALT_SECRET: GOOD_SECRET,
    EMAIL_VERIFICATION_SECRET: GOOD_SECRET,
  };

  const config = describeConfig({ fileText, env });
  const serialized = JSON.stringify(config);
  assert.ok(!serialized.includes(FILE_SECRET), 'file secret value leaked');
  assert.ok(!serialized.includes(ENV_SECRET), 'effective secret value leaked');
  assert.ok(serialized.includes('mailer@example.com'), 'non-secret values are still shown');

  const byKey = Object.fromEntries(config.entries.map((entry) => [entry.key, entry]));
  assert.equal(byKey.HOST.fileValue, '127.0.0.1');
  assert.equal(byKey.HOST.effectiveValue, '0.0.0.0');
  assert.equal(byKey.HOST.matches, false);
  assert.equal(byKey.PORT.matches, true);
  assert.equal(byKey.JWT_SECRET.secret, true);
  assert.equal(byKey.JWT_SECRET.fileState, 'placeholder');
  assert.equal(byKey.JWT_SECRET.effectiveState, 'placeholder');
  assert.equal(byKey.SMTP_PASSWORD.secret, true);
  assert.equal(byKey.SMTP_PASSWORD.fileState, 'too short');
  assert.equal(byKey.SMTP_PASSWORD.effectiveState, 'set');
  assert.equal(byKey.KDF_FAKE_SALT_SECRET.inFile, false);
  assert.equal(byKey.KDF_FAKE_SALT_SECRET.fileState, 'missing');
  assert.equal(byKey.KDF_FAKE_SALT_SECRET.effectiveState, 'set');

  // Every key in envSecrets' SECRET_KEYS is listed even when neither .env nor
  // the environment sets it, so a missing required secret (TOTP_ENC_KEY, added
  // with two-factor) is visible and warned about instead of silently absent.
  assert.equal(byKey.TOTP_ENC_KEY.inFile, false);
  assert.equal(byKey.TOTP_ENC_KEY.fileState, 'missing');
  assert.equal(byKey.TOTP_ENC_KEY.effectiveState, 'missing');

  assert.deepEqual(config.differs.sort(), ['HOST', 'SMTP_PASSWORD']);
  assert.deepEqual(config.secretWarnings.sort(), ['JWT_SECRET', 'SMTP_PASSWORD', 'TOTP_ENC_KEY']);
});

test('loadConfig degrades to a missing file instead of throwing', () => {
  const config = loadConfig({
    filePath: '/srv/wire/.env',
    env: {},
    readFile: () => { throw new Error('ENOENT'); },
  });
  assert.equal(config.exists, false);
  assert.ok(config.entries.some((entry) => entry.key === 'JWT_SECRET' && entry.fileState === 'missing'));
});

test('Config screen renders values, states and never the secret itself', async () => {
  const fileText = [
    'HOST=127.0.0.1',
    'PORT=3003',
    'JWT_SECRET=CHANGE_ME',
    `SMTP_PASSWORD=${FILE_SECRET}`,
    'USER_DATA_ROOT=/srv/wire/user-data',
  ].join('\n');
  const env = {
    HOST: '127.0.0.1',
    PORT: '3003',
    JWT_SECRET: 'CHANGE_ME',
    SMTP_PASSWORD: ENV_SECRET,
    KDF_FAKE_SALT_SECRET: GOOD_SECRET,
    EMAIL_VERIFICATION_SECRET: GOOD_SECRET,
    HTTPS_MODE: 'none',
    EMAIL_ENABLED: 'false',
    SETUP_COMPLETED: 'true',
  };

  const instance = render(React.createElement(ConfigScreen, {
    filePath: '/srv/wire/.env',
    env,
    readFile: () => fileText,
  }));
  await flush();
  const frame = instance.lastFrame() ?? '';

  assert.ok(frame.includes('/srv/wire/.env · exists'));
  assert.ok(frame.includes('HOST'));
  assert.ok(frame.includes('127.0.0.1'));
  assert.ok(frame.includes('/srv/wire/user-data'));
  assert.ok(frame.includes('JWT_SECRET=placeholder'));
  assert.ok(frame.includes('KDF_FAKE_SALT_SECRET=set'));
  assert.ok(frame.includes('3 secret warning(s)'), 'placeholder JWT_SECRET, short file-only SMTP_PASSWORD and unset TOTP_ENC_KEY are flagged');
  assert.equal(frame.includes(FILE_SECRET), false, 'file secret never rendered');
  assert.equal(frame.includes(ENV_SECRET), false, 'effective secret never rendered');
  instance.unmount();
});

test('Config screen scrolls the key table with j/k', async () => {
  const lines = [];
  for (let i = 0; i < 40; i += 1) lines.push(`KEY_${String(i).padStart(2, '0')}=value-${i}`);
  const instance = render(React.createElement(ConfigScreen, {
    filePath: '/srv/wire/.env',
    env: {},
    readFile: () => lines.join('\n'),
  }));
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('KEY_00'), 'first keys visible');
  assert.ok(!(instance.lastFrame() ?? '').includes('KEY_39'), 'tail is off-screen at 24 rows');

  instance.stdin.write('G');
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('KEY_39'), 'G jumps to the last key');
  assert.ok(!(instance.lastFrame() ?? '').includes('KEY_00'));

  instance.stdin.write('g');
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('KEY_00'));
  instance.unmount();
});
