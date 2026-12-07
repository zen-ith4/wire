// Packaging contract: the bundled UI and its main-process modules must be in
// build.files, otherwise the packaged app has no wire-bundled://app content.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const FILES = (PKG.build && PKG.build.files) || [];

test('build.files: bundled UI assets are packaged', () => {
  assert.ok(FILES.includes('public/**/*'), 'public/**/* must be in build.files');
});

test('build.files: bundled-mode main modules are packaged', () => {
  for (const f of ['protocol-handler.js', 'csp.js', 'server-endpoint.js', 'main.js', 'preload.js']) {
    assert.ok(FILES.includes(f), f + ' must be in build.files');
  }
});