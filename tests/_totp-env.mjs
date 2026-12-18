// tests/_totp-env.mjs
//
// MUST be the first import in totp.test.mjs: config/constants.js binds
// DB_PATH at require time, and _server.mjs (imported by the test file)
// loads utils/credentials.js — which loads constants — during the hoisted
// import phase. Setting DB_PATH here, in the first-imported module, makes
// the in-process database singleton open a fresh scheme-3 DB created here
// instead of the repo-root default data.db.
//
// The legacy fixture (scheme 1/2) is no longer booted by any active test:
// the scheme-3 startup guard refuses pre-scheme-3 databases.

import fs from 'node:fs';
import path from 'node:path';
import { assertFixtureUntouched, cleanupTmp, Database, tmpDir } from './credentials/_fixture.mjs';
import { ensureSchema } from '../database/schema.js';

const dir = tmpDir();
const dbPath = path.join(dir, 'totp.db');
const db = new Database(dbPath, { readonly: false });
ensureSchema(db);
db.close();

export const copiedForProcess = { dir, dbPath };
process.env.DB_PATH = copiedForProcess.dbPath;
process.env.KDF_FAKE_SALT_SECRET = process.env.KDF_FAKE_SALT_SECRET || 'k'.repeat(48);
process.env.TOTP_ENC_KEY = process.env.TOTP_ENC_KEY || 't'.repeat(48);
