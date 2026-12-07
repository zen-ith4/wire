// Unit test: every locally required file (from main.js and preload.js,
// following the require() graph) must be covered by the build.files
// whitelist in electron-client/package.json. If a required file is missing
// from the whitelist, the packaged app will crash at startup.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const FILES = (PKG.build && PKG.build.files) || [];

function matchGlob(pattern, filePath) {
  // Exact match
  if (pattern === filePath) return true;

  // renderer/**/* glob
  if (pattern === 'renderer/**/*') {
    return filePath.startsWith('renderer/');
  }

  // Build a regex from the glob pattern (supports ** and *)
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\\x00')          // placeholder for **
    .replace(/\*/g, '[^/]*');           // * matches within a path segment
  const regexStr = '^' + escaped.replace(/\\x00/g, '.*') + '$';
  return new RegExp(regexStr).test(filePath);
}

function isCovered(filePath) {
  return FILES.some((p) => matchGlob(p, filePath));
}

// Resolve a local require('./x') call to a file path relative to ROOT.
function resolveLocalRequire(fromAbsDir, requiredSpec) {
  const candidates = [
    path.join(fromAbsDir, requiredSpec),
    path.join(fromAbsDir, requiredSpec + '.js'),
    path.join(fromAbsDir, requiredSpec, 'index.js'),
  ];
  for (const c of candidates) {
    const abs = path.resolve(c);
    if (fs.existsSync(abs)) {
      return path.relative(ROOT, abs);
    }
  }
  return null;
}

// Walk the require() graph starting from entry files.
// Returns a Set of file paths relative to ROOT.
function collectLocalRequires(entryFiles) {
  const seenAbs = new Set();   // absolute paths, to avoid revisiting
  const result = new Set();    // relative paths, to return
  const queue = entryFiles.map((f) => path.relative(ROOT, f));

  while (queue.length > 0) {
    const rel = queue.shift();
    const absPath = path.resolve(ROOT, rel);
    if (seenAbs.has(absPath)) continue;
    seenAbs.add(absPath);
    result.add(rel);

    let content;
    try {
      content = fs.readFileSync(absPath, 'utf8');
    } catch {
      continue;
    }

    // Match require('./...') and require('../...') — local, relative only.
    const re = /require\(['"](\.[^'"]+)['"]\)/g;
    let match;
    while ((match = re.exec(content)) !== null) {
      const resolved = resolveLocalRequire(path.dirname(absPath), match[1]);
      if (resolved && !seenAbs.has(path.resolve(ROOT, resolved))) {
        queue.push(resolved);
      }
    }
  }

  return result;
}

test('all locally required files are covered by build.files whitelist', () => {
  const required = collectLocalRequires([
    path.resolve(ROOT, 'main.js'),
    path.resolve(ROOT, 'preload.js'),
  ]);

  // Every required file must exist in the whitelist
  for (const file of [...required].sort()) {
    assert.ok(
      isCovered(file),
      `Local file '${file}' is required by main.js/preload.js but is NOT covered by build.files whitelist: ${JSON.stringify(FILES)}`
    );
  }

  // Sanity: identity-unlock-keys.js must be required and covered
  assert.ok(required.has('identity-unlock-keys.js'), 'identity-unlock-keys.js should be in the require graph');
  assert.ok(isCovered('identity-unlock-keys.js'), 'identity-unlock-keys.js must be covered by build.files');
});
