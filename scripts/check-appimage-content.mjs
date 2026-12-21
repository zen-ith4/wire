#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REQUIRED_APPIMAGE_ENTRIES = Object.freeze([
  'main.js',
  'preload.js',
  'package.json',
  'renderer/connect.html',
  'renderer/connect.js',
  'renderer/connect.css',
  'public/index.html',
  'public/js/core/app.js',
  'public/css/main.css',
]);

const SERVER_DIRECTORIES = new Set([
  'controllers',
  'services',
  'database',
  'routes',
  'middleware',
]);

function normalizeEntry(entry) {
  return String(entry)
    .trim()
    .replaceAll('\\', '/')
    .replace(/^\/+/, '')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
}

function forbiddenReason(entry) {
  const segments = entry.split('/').filter(Boolean);
  const lowered = segments.map((segment) => segment.toLowerCase());
  const basename = lowered.at(-1) || '';

  if (basename.startsWith('.env')) return '.env* file';
  if (lowered.includes('tls')) return 'tls/ directory';
  if (/\.pem$/i.test(basename)) return '*.pem file';
  if (
    /\.(?:key|p12|pfx|p8|jks|keystore)$/i.test(basename) ||
    /^id_(?:rsa|dsa|ecdsa|ed25519)$/i.test(basename)
  ) {
    return 'private-key file';
  }
  if (/\.db(?:$|[-.])/i.test(basename) || /\.sqlite[^/]*$/i.test(basename)) {
    return 'database file';
  }
  if (lowered.some((segment) => segment.startsWith('.git'))) return '.git* metadata';
  if (lowered.includes('tests')) return 'tests/ directory';
  if (lowered.includes('docs')) return 'docs/ directory';

  // This exact public module is a browser-side API client, not the Node server.
  const bundledClientServerModule = entry.toLowerCase() === 'public/js/core/server.js';
  if (!bundledClientServerModule) {
    if (basename === 'server.js') return 'server entry point';
    if (lowered.some((segment) => SERVER_DIRECTORIES.has(segment))) {
      return 'server source directory';
    }
  }

  return null;
}

export function auditAppImageListing(listing) {
  const entries = [...new Set(
    String(listing)
      .split(/\r?\n/)
      .map(normalizeEntry)
      .filter(Boolean),
  )].sort();
  const entrySet = new Set(entries);
  const violations = [];

  for (const entry of entries) {
    const reason = forbiddenReason(entry);
    if (reason) violations.push({ entry, reason });
  }

  for (const required of REQUIRED_APPIMAGE_ENTRIES) {
    if (!entrySet.has(required)) {
      violations.push({ entry: required, reason: 'required bundled client entry is missing' });
    }
  }

  return {
    entries,
    violations,
    requiredPresent: REQUIRED_APPIMAGE_ENTRIES.filter((entry) => entrySet.has(entry)),
    ok: violations.length === 0,
  };
}

function printResult(result) {
  console.log(`AppImage content policy: ${result.ok ? 'PASS' : 'FAIL'}`);
  console.log(`app.asar entries: ${result.entries.length}`);
  console.log(`required client entries: ${result.requiredPresent.length}/${REQUIRED_APPIMAGE_ENTRIES.length}`);
  if (!result.ok) {
    for (const violation of result.violations) {
      console.error(`- ${violation.entry}: ${violation.reason}`);
    }
  }
}

function main() {
  const [flag, listingPath] = process.argv.slice(2);
  if (flag !== '--listing' || !listingPath) {
    console.error('Usage: node scripts/check-appimage-content.mjs --listing <asar-list.txt|->');
    process.exitCode = 2;
    return;
  }

  const listing = listingPath === '-'
    ? fs.readFileSync(0, 'utf8')
    : fs.readFileSync(path.resolve(listingPath), 'utf8');
  const result = auditAppImageListing(listing);
  printResult(result);
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main();
}
