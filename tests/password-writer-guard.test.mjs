// Roadmap 11-pre-A guard: services/user.service.js must not grow back a
// raw-password update path. `updatePassword` hashed a raw password and
// bumped token_version WITHOUT re-wrapping the E2EE identity — wiring it up
// would brick scheme-2 accounts (new credentials, old-salt identity wrapper
// undecryptable under any future password). It was removed in 11-pre-A.
//
// The only exported functions in user.service.js that may write
// password_hash are the known credential paths, enumerated from the code:
//   - createAdmin         (INSERT, first-admin seed path)
//   - createUser          (INSERT scheme-2 account, temporary password)
//   - changeCredentialsV2 (the atomic credential + identity re-wrap path)
// Anything else writing password_hash outside those three is a bug this
// test exists to catch. Source-text based on purpose: requiring the module
// would drag in config/constants startup checks for a purely structural
// property of the file.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = fs.readFileSync(path.join(ROOT, 'services', 'user.service.js'), 'utf8');

function exportedNames() {
  const match = SOURCE.match(/module\.exports\s*=\s*\{([\s\S]*?)\};/);
  assert.ok(match, 'module.exports block not found in services/user.service.js');
  return match[1]
    .split(',')
    .map((part) => part.trim().split(':')[0].trim())
    .filter((name) => /^[A-Za-z_$][\w$]*$/.test(name));
}

function functionBodies() {
  const starts = [...SOURCE.matchAll(/^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/gm)];
  const bodies = new Map();
  starts.forEach((m, i) => {
    const start = m.index;
    const end = i + 1 < starts.length ? starts[i + 1].index : SOURCE.length;
    bodies.set(m[1], SOURCE.slice(start, end));
  });
  return bodies;
}

const WRITES_PASSWORD_HASH = /(?:INSERT\s+INTO\s+users[\s\S]*?password_hash|SET[\s\S]*?password_hash\s*=)/;

test('guard: updatePassword is gone from services/user.service.js', () => {
  assert.equal(/\bupdatePassword\b/.test(SOURCE), false, 'updatePassword must not exist in user.service.js');
  assert.equal(exportedNames().includes('updatePassword'), false);
});

test('guard: the only exported password_hash writers are createAdmin, createUser, changeCredentialsV2', () => {
  const bodies = functionBodies();
  const writers = exportedNames()
    .filter((name) => bodies.has(name) && WRITES_PASSWORD_HASH.test(bodies.get(name)))
    .sort();
  assert.deepEqual(writers, ['changeCredentialsV2', 'createAdmin', 'createUser']);
});
