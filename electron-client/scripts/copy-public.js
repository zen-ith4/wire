'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.resolve(ROOT, '..', 'public');
const DEST = path.join(ROOT, 'public');

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDir(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/** Relative file list of a directory tree, or null when it does not exist. */
function listFiles(dir, base = dir) {
  if (!fs.existsSync(dir)) return null;
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, base));
    else out.push(path.relative(base, full));
  }
  return out.sort();
}

/**
 * --check: fail (exit 2) when electron-client/public is missing or differs
 * from ../public. Used by tests/CI so a stale copy can never be packaged.
 */
function check() {
  const srcFiles = listFiles(SRC);
  const destFiles = listFiles(DEST);
  if (!srcFiles) {
    console.error('copy-public: source ../public is missing');
    return 2;
  }
  if (!destFiles) {
    console.error('copy-public: electron-client/public is missing (run npm run build:public)');
    return 2;
  }
  const missing = srcFiles.filter((f) => !destFiles.includes(f));
  const extra = destFiles.filter((f) => !srcFiles.includes(f));
  const changed = srcFiles.filter((f) => {
    if (!destFiles.includes(f)) return false;
    const a = fs.readFileSync(path.join(SRC, f));
    const b = fs.readFileSync(path.join(DEST, f));
    return Buffer.compare(a, b) !== 0;
  });
  if (missing.length || extra.length || changed.length) {
    console.error('copy-public: electron-client/public is stale');
    if (missing.length) console.error('  missing: ' + missing.join(', '));
    if (extra.length) console.error('  extra: ' + extra.join(', '));
    if (changed.length) console.error('  changed: ' + changed.join(', '));
    return 2;
  }
  console.log('copy-public: electron-client/public is up to date (' + srcFiles.length + ' files)');
  return 0;
}

if (process.argv.includes('--check')) {
  process.exit(check());
}

// Remove old copy so a deleted source file cannot survive in the package.
if (fs.existsSync(DEST)) {
  fs.rmSync(DEST, { recursive: true, force: true });
}
copyDir(SRC, DEST);
console.log('Copied public/ to electron-client/public/');