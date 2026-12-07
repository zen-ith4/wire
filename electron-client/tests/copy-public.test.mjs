// Unit test for the public/ copy step (Task A.7).
//
// Proves the copy step is deterministic and that --check fails when
// electron-client/public differs from ../public (stale copy cannot be packaged).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ELECTRON_CLIENT = path.resolve(import.meta.dirname, '..');
const SCRIPT = path.join(ELECTRON_CLIENT, 'scripts', 'copy-public.js');
const DEST = path.join(ELECTRON_CLIENT, 'public');

function run(args) {
  try {
    execFileSync(process.execPath, [SCRIPT, ...args], { cwd: ELECTRON_CLIENT, stdio: 'pipe' });
    return 0;
  } catch (e) {
    return typeof e.status === 'number' ? e.status : 1;
  }
}

test('copy-public: build then --check succeeds', () => {
  assert.equal(run([]), 0, 'copy must succeed');
  assert.equal(run(['--check']), 0, '--check must succeed after a fresh copy');
});

test('copy-public: --check fails on a stale copy', () => {
  assert.equal(run([]), 0);
  const victim = path.join(DEST, 'index.html');
  const original = fs.readFileSync(victim);
  try {
    fs.writeFileSync(victim, original + '\n<!-- stale -->\n');
    assert.equal(run(['--check']), 2, '--check must fail when a file differs');
  } finally {
    fs.writeFileSync(victim, original);
  }
  assert.equal(run(['--check']), 0, '--check must pass again after restore');
});