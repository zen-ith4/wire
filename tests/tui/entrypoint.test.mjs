// tests/tui/entrypoint.test.mjs
//
// The TUI is additive: the plain server entry point must not load ink or the
// TUI tree. This is a structure test on server.js and package.json — the
// runtime paths are covered by the rest of tests/tui and the existing server
// suite.
//
// server.js is a CommonJS script with a top-level `return`, so it is read as
// text rather than imported (importing it would start the server).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('server.js reaches the TUI only through --tui and never statically imports ink', () => {
  const source = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');

  assert.ok(source.includes("process.argv.includes('--tui')"), 'the --tui guard exists');
  assert.match(source, /import\('\.\/scripts\/tui\/main\.mjs'\)/, 'the TUI is dynamically imported');

  assert.doesNotMatch(source, /require\(['"]ink['"]\)/, 'plain server must not require ink');
  assert.doesNotMatch(source, /from ['"]ink['"]/, 'plain server must not import ink');
  assert.doesNotMatch(source, /require\(['"]\.\/scripts\/tui\/main\.mjs['"]\)/, 'the TUI stays a dynamic import');

  // The guard must come before dotenv/config validation so `--tui` runs the
  // shared bootstrap in scripts/tui/main.mjs instead of the server's.
  const guard = source.indexOf("process.argv.includes('--tui')");
  const dotenv = source.indexOf("require('dotenv').config()");
  assert.ok(guard !== -1 && dotenv !== -1 && guard < dotenv,
    '--tui is handled before the server bootstrap');
});

test('package.json keeps start on the plain server and adds an explicit tui script', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.main, 'server.js');
  assert.equal(pkg.scripts.start, 'node server.js');
  assert.equal(pkg.scripts.tui, 'node scripts/tui/main.mjs');
  assert.equal(pkg.scripts.test, 'node scripts/run-tests.mjs');
});
