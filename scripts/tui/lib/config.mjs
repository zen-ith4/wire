// scripts/tui/lib/config.mjs
//
// The Config screen reads .env and compares it with the environment this TUI
// (and its child server, which inherits it) actually runs with.
//
// Secret handling is structural: for a secret key the returned entry contains
// only a STATE ("set", "missing", "placeholder", "too short", "example") —
// never the value, from either source. The state definitions come from
// utils/envSecrets.js, the same module the server uses to refuse an unsafe
// startup, so the screen cannot disagree with the pre-flight.
//
// Read-only: nothing here writes .env, process.env or the database. Unit
// tested in tests/tui/config.test.mjs, including that no secret value can
// appear in the returned object.

import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  SECRET_KEYS,
  parseEnvValue,
  isPlaceholderSecret,
  secretProblem,
} = require('../../../utils/envSecrets.js');

export { SECRET_KEYS };

// envSecrets' list covers the secrets the server refuses to start without. A
// deployment may also configure SMTP_PASSWORD; any key shaped like a
// credential is masked too.
const SECRET_NAME = /(?:^|_)(?:SECRET|PASSWORD|PASSWD|TOKEN|API_KEY|PRIVATE_KEY|CREDENTIALS)(?:_|$)/i;

export function isSecretKey(key) {
  return SECRET_KEYS.includes(key) || SECRET_NAME.test(String(key ?? ''));
}

// dotenv-compatible (utils/envSecrets.parseEnvValue is the one parser).
export function parseEnvFile(text = '') {
  const pairs = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(raw);
    if (!match) continue; // comments, blank lines, non-assignments
    pairs.push({ key: match[1], value: parseEnvValue(match[2]) });
  }
  return pairs;
}

export function secretState(value) {
  if (value === null || value === undefined || value === '') return 'missing';
  if (isPlaceholderSecret(value)) return 'placeholder';
  const problem = secretProblem(value);
  if (!problem) return 'set';
  if (problem.includes('example value')) return 'example';
  if (problem.includes('at least')) return 'too short';
  return 'invalid';
}

function makeEntry(key, fileValue, inFile, env) {
  const secret = isSecretKey(key);
  const hasEffective = Object.hasOwn(env, key) && env[key] !== undefined;
  const rawEffective = hasEffective ? String(env[key]) : null;

  const entry = { key, secret, inFile, hasEffective };

  if (secret) {
    entry.fileState = inFile ? secretState(fileValue) : 'missing';
    entry.effectiveState = hasEffective ? secretState(rawEffective) : 'missing';
  } else {
    entry.fileValue = inFile ? fileValue : null;
    entry.effectiveValue = hasEffective ? rawEffective : null;
  }

  entry.matches = inFile && hasEffective && fileValue === rawEffective;
  return entry;
}

export function describeConfig({ fileText = '', env = process.env } = {}) {
  const fileMap = new Map();
  for (const pair of parseEnvFile(fileText)) fileMap.set(pair.key, pair.value);

  const entries = [];
  for (const [key, value] of fileMap) entries.push(makeEntry(key, value, true, env));

  // Secrets required by the server are listed even when .env omits them, so
  // a missing one is visible rather than absent from the table.
  for (const key of SECRET_KEYS) {
    if (!fileMap.has(key)) entries.push(makeEntry(key, null, false, env));
  }

  const secretWarnings = entries
    .filter((entry) => entry.secret
      && (entry.effectiveState !== 'set' || (entry.inFile && entry.fileState !== 'set')))
    .map((entry) => entry.key);
  const differs = entries
    .filter((entry) => entry.inFile && !entry.matches)
    .map((entry) => entry.key);

  return {
    entries,
    differs,
    secretWarnings,
  };
}

export function loadConfig({ filePath, env = process.env, readFile = fs.readFileSync } = {}) {
  let text = '';
  let exists = false;
  try {
    text = String(readFile(filePath, 'utf8'));
    exists = true;
  } catch {
    exists = false;
  }

  return {
    filePath,
    exists,
    ...describeConfig({ fileText: text, env }),
  };
}
