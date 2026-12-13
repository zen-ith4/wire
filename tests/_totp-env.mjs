// tests/_totp-env.mjs
//
// MUST be the first import in totp.test.mjs: config/constants.js binds
// DB_PATH at require time, and _server.mjs (imported by the test file)
// loads utils/credentials.js — which loads constants — during the hoisted
// import phase. Setting DB_PATH here, in the first-imported module, makes
// the in-process database singleton open the fixture copy created here
// instead of the repo-root default data.db.

import { copyLegacyFixture } from './credentials/_fixture.mjs';

export const copiedForProcess = copyLegacyFixture();
process.env.DB_PATH = copiedForProcess.dbPath;
process.env.KDF_FAKE_SALT_SECRET = process.env.KDF_FAKE_SALT_SECRET || 'k'.repeat(48);
process.env.TOTP_ENC_KEY = process.env.TOTP_ENC_KEY || 't'.repeat(48);
