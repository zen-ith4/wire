import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  auditAppImageListing,
  REQUIRED_APPIMAGE_ENTRIES,
} from '../scripts/check-appimage-content.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'check-appimage-content.mjs');
const validEntries = [...REQUIRED_APPIMAGE_ENTRIES, 'public/js/core/server.js'];

test('AppImage content policy accepts required client entries and public server.js client module', () => {
  const result = auditAppImageListing(validEntries.map((entry) => `/${entry}`).join('\n'));
  assert.equal(result.ok, true, JSON.stringify(result.violations));
  assert.equal(result.requiredPresent.length, REQUIRED_APPIMAGE_ENTRIES.length);
});

test('AppImage content policy rejects a missing bundled website entry', () => {
  const result = auditAppImageListing(
    validEntries.filter((entry) => entry !== 'public/index.html').join('\n'),
  );
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((item) => item.entry === 'public/index.html'));
});

test('AppImage content policy rejects synthetic forbidden package entries', async (t) => {
  const cases = [
    ['dotenv files', ['.env', '.env.production', '.ENV.production']],
    ['TLS directory', ['tls/server.crt', 'TLS/server.crt']],
    ['PEM and private-key files', ['certs/server.pem', 'private/signing.key', 'id_ed25519']],
    ['database files', ['state/app.db', 'state/app.sqlite3', 'state/app.sqlite-wal']],
    ['git metadata', ['.git/config', '.github/workflows/ci.yml', 'renderer/.gitignore', '.GIT/config', '.GITHUB/workflows/ci.yml']],
    ['tests directory', ['tests/main.test.js', 'Tests/main.test.js']],
    ['docs directory', ['docs/CI.md', 'Docs/CI.md']],
    ['server code', ['server.js', 'controllers/auth.js', 'services/user.js', 'database/db.js', 'routes/api.js', 'middleware/auth.js', 'Controllers/auth.js', 'public/server.js', 'public/controllers/auth.js']],
  ];

  for (const [label, forbiddenEntries] of cases) {
    await t.test(label, () => {
      const result = auditAppImageListing([...validEntries, ...forbiddenEntries].join('\n'));
      assert.equal(result.ok, false, `synthetic negative control should fail for ${label}`);
      for (const entry of forbiddenEntries) {
        assert.ok(
          result.violations.some((item) => item.entry === entry),
          `${entry} was not rejected: ${JSON.stringify(result.violations)}`,
        );
      }
    });
  }
});

test('AppImage content policy CLI exits nonzero for a forbidden synthetic listing', () => {
  const listing = [...validEntries, 'server.js'].join('\n');
  let error;
  try {
    execFileSync(process.execPath, [SCRIPT, '--listing', '-'], {
      cwd: ROOT,
      encoding: 'utf8',
      input: listing,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, 'negative control must return a failing exit status');
  assert.equal(error.status, 1);
  assert.match(error.stdout, /AppImage content policy: FAIL/);
  assert.match(error.stderr, /server\.js: server entry point/);
});
