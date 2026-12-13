// tests/fail-closed-2fa.test.mjs
//
// Roadmap 07.2 Commit 1 (fail-open fix): an account with Email 2FA enabled
// must NEVER receive a session when the email subsystem is off and its 2FA
// method therefore cannot be performed. Login is refused (no token, no
// challenge) with a clear recovery message instead of silently skipping
// the second factor. Red on the old code (a token is issued), green after.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { copyLegacyFixture, assertFixtureUntouched, cleanupTmp, Database, META } from './credentials/_fixture.mjs';
import { bootServer, migrateLegacyUser } from './credentials/_server.mjs';

let srv = null;
let dir = null;
let dbPath = null;
let aliceAuthKey = null;

before(async () => {
    const copied = copyLegacyFixture();
    dir = copied.dir;
    dbPath = copied.dbPath;
    srv = await bootServer(dbPath, dir, { EMAIL_ENABLED: 'false' });
    const sess = await migrateLegacyUser(srv, META, 'alice');
    aliceAuthKey = sess.authKey;
    const db = new Database(dbPath, { readonly: false });
    db.prepare('UPDATE users SET email_2fa_enabled = 1, email_verified = 1 WHERE username = ?').run('alice');
    db.close();
});

after(async () => {
    if (srv) await srv.stop().catch(() => {});
    cleanupTmp();
    assertFixtureUntouched();
});

test('fail-closed: email-2FA account with email OFF gets no session token', async () => {
    const login = await srv.call('POST', '/api/auth/login', {
        body: { username: 'alice', auth_key: aliceAuthKey },
    });
    assert.ok(!login.body?.token, `login must not issue a session token (got ${login.status}: ${JSON.stringify(login.body)})`);
    assert.ok(!login.body?.requiresTwoFactor, 'no challenge can be performed either — this is a refusal, not a challenge');
});

test('fail-closed: the refusal names the recovery/admin path', async () => {
    const login = await srv.call('POST', '/api/auth/login', {
        body: { username: 'alice', auth_key: aliceAuthKey },
    });
    const text = JSON.stringify(login.body);
    assert.match(text, /two-factor|2FA|second factor/i, `refusal must explain the 2FA block: ${text}`);
    assert.match(text, /admin|recovery/i, `refusal must point at recovery/admin: ${text}`);
});
