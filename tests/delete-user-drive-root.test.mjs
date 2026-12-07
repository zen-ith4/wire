// Regression: a folders row whose stored path IS an allowed root must not
// make deleteUser() or the owner folder-delete handler remove the root
// recursively. utils/folderPolicy.js isInside() treats a path as inside
// itself, so isStoredFolderAllowed() accepts the root.
//
// Case 1: deleteUser() with a root-equal owned folder row. The root and a
//         sentinel inside it must survive; the folder row is still deleted.
// Case 2: deleteUser() with a strict child of a different allowed root. The
//         child must be removed (control, proves the test detects deletion).
// Case 3: deleteFolderHandler() with a root-equal owned folder row. The root
//         and its sentinel must survive; the row is still deleted.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-delete-root-'));
const userRoot = path.join(tmp, 'user-data');
const rootA = path.join(tmp, 'allowed-a');
const rootB = path.join(tmp, 'allowed-b');
const rootC = path.join(tmp, 'allowed-c');
const childB = path.join(rootB, 'child');

process.env.NODE_ENV = 'development';
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.USER_DATA_ROOT = userRoot;
process.env.ALLOWED_FOLDER_ROOTS = [rootA, rootB, rootC].join(',');
process.env.CHAT_UPLOAD_DIR = path.join(tmp, 'chat');
process.env.DM_UPLOAD_DIR = path.join(tmp, 'dm');
process.env.AVATAR_DIR = path.join(tmp, 'avatars');
process.env.BANNER_DIR = path.join(tmp, 'banners');
process.env.GROUP_UPLOAD_DIR = path.join(tmp, 'group');

const { initDatabase, getDb } = require(path.join(ROOT, 'config', 'database.js'));
const { deleteUser } = require(path.join(ROOT, 'services', 'user.service.js'));
const { deleteFolder: deleteFolderHandler } = require(path.join(ROOT, 'controllers', 'share.controller.js'));

let db;
let rootAOwner;
let childOwner;
let rootCOwner;
let rootAFolderId;
let childFolderId;
let rootCFolderId;

const insertUser = (username) =>
  db.prepare(`
    INSERT INTO users
      (username, email, password_hash, auth_scheme, kdf_salt, kdf_iterations,
       is_admin, is_active, token_version)
    VALUES (?, ?, 'hash', 2, 'salt', 600000, 0, 1, 0)
  `).run(username, `${username}@example.test`);

const insertFolder = (folderPath, ownerId) =>
  db.prepare('INSERT INTO folders (path, display_name, owner_id) VALUES (?, ?, ?)')
    .run(folderPath, path.basename(folderPath), ownerId);

const count = (sql, ...args) => db.prepare(sql).get(...args).n;

before(() => {
  for (const dir of [userRoot, rootA, rootB, rootC, childB]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(rootA, 'sentinel.txt'), 'must survive');
  fs.writeFileSync(path.join(rootC, 'sentinel.txt'), 'must survive');
  fs.writeFileSync(path.join(childB, 'child.txt'), 'must be removed');

  initDatabase();
  db = getDb();

  rootAOwner = Number(insertUser('root_a_owner').lastInsertRowid);
  childOwner = Number(insertUser('child_owner').lastInsertRowid);
  rootCOwner = Number(insertUser('root_c_owner').lastInsertRowid);

  rootAFolderId = Number(insertFolder(rootA, rootAOwner).lastInsertRowid);
  childFolderId = Number(insertFolder(childB, childOwner).lastInsertRowid);
  rootCFolderId = Number(insertFolder(rootC, rootCOwner).lastInsertRowid);
});

after(() => {
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('case 1: deleteUser leaves a root-equal allowed root on disk', () => {
  const result = deleteUser(rootAOwner);
  assert.equal(result.changes, 1, 'user deletion succeeds');

  assert.ok(fs.existsSync(rootA), 'allowed root must stay on disk');
  assert.ok(fs.existsSync(path.join(rootA, 'sentinel.txt')), 'sentinel inside the root must survive');
  assert.equal(count('SELECT COUNT(*) AS n FROM folders WHERE id = ?', rootAFolderId), 0, 'folder row is still deleted');
});

test('case 2: deleteUser removes a strict child of an allowed root', () => {
  const result = deleteUser(childOwner);
  assert.equal(result.changes, 1, 'user deletion succeeds');

  assert.ok(!fs.existsSync(childB), 'strict child folder is removed');
  assert.equal(count('SELECT COUNT(*) AS n FROM folders WHERE id = ?', childFolderId), 0, 'folder row is deleted');
});

test('case 3: owner folder deletion leaves a root-equal allowed root on disk', () => {
  const req = {
    user: { id: rootCOwner },
    params: { id: String(rootCFolderId) },
  };
  let statusCode = 200;
  let body;
  const res = {
    status(code) { statusCode = code; return this; },
    json(payload) { body = payload; return this; },
  };

  deleteFolderHandler(req, res);

  assert.equal(statusCode, 200, 'handler succeeds');
  assert.deepEqual(body, { success: true });
  assert.ok(fs.existsSync(rootC), 'allowed root must stay on disk');
  assert.ok(fs.existsSync(path.join(rootC, 'sentinel.txt')), 'sentinel inside the root must survive');
  assert.equal(count('SELECT COUNT(*) AS n FROM folders WHERE id = ?', rootCFolderId), 0, 'folder row is still deleted');
});
