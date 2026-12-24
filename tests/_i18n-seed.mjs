// tests/_i18n-seed.mjs
//
// Seeds the English catalog into core/i18n.js so node:test files that
// assert on rendered UI wording see the same strings the browser
// renders (node has no server serving /js/i18n/en.json, so t() would
// otherwise fall back to the key itself). Browser-driven tests launch
// the real server.js, which serves the catalogs, so they need no seed.
//
// Usage: import this module and call seedEnglish() once, e.g.
//
//   import { seedEnglish } from './_i18n-seed.mjs';
//   seedEnglish();
//
// Order relative to importing the app modules does not matter: t()
// consults the resolved catalog at call time.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { seedCatalog } from '../public/js/core/i18n.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let seeded = false;

export function seedEnglish() {
  if (seeded) return;
  seeded = true;
  const catalog = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'public/js/i18n/en.json'), 'utf8')
  );
  seedCatalog('en', catalog);
}