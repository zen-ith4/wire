// Boots the REAL server.js on a given database file (always a copy or a fresh
// file, never the committed fixture) and gives tests a tiny HTTP client plus the
// Node twin of the browser's credential derivation.

import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { ROOT } from './_fixture.mjs';
import { makeServerDirs, serverEnv } from '../_acceptance-harness.mjs';

// Same secrets in this process and in the spawned server, so the fake-salt HMAC matches.
const JWT_SECRET = 'x'.repeat(48);
process.env.JWT_SECRET = JWT_SECRET;
process.env.KDF_FAKE_SALT_SECRET = 'k'.repeat(48);
process.env.TOTP_ENC_KEY = 't'.repeat(48);
const require = createRequire(import.meta.url);
export const cred = require(path.join(ROOT, 'utils', 'credentials.js'));

export async function bootServer(dbPath, dir, extraEnv = {}) {
    for (let attempt = 0; attempt < 5; attempt++) {
        const port = 39000 + Math.floor(Math.random() * 900);
        // All eight dir vars point inside `dir`. Without them the server creates
        // empty avatars/, banners/, chat-uploads/, dm-uploads/, group-uploads/ in
        // the REPO ROOT, which is what broke acceptance-no-plaintext's control.
        const dirs = makeServerDirs(dir);
        const env = serverEnv({
            dirs,
            port,
            nodeEnv: 'test',
            jwtSecret: JWT_SECRET,
            extraEnv: {
                // `dir` is the caller's fixture dir and the db path is theirs.
                DB_PATH: dbPath,
                BCRYPT_ROUNDS: '4',
                IDENTITY_ROTATE_MAX_PER_HOUR: '100',
                ALLOWED_SUBNET: '127.0.0.0/8',
                ...extraEnv,
            },
        });
        const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { out += d; });
        const ok = await new Promise((resolve) => {
            const t = setTimeout(() => resolve(false), 30000);
            const iv = setInterval(() => { if (out.includes('started successfully')) { clearTimeout(t); clearInterval(iv); resolve(true); } }, 50);
            child.once('exit', () => { clearTimeout(t); clearInterval(iv); resolve(out.includes('started successfully')); });
        });
        const stop = () => new Promise((r) => {
            if (child.exitCode !== null) return r();
            child.once('exit', () => r());
            child.kill('SIGTERM');
            setTimeout(() => child.kill('SIGKILL'), 5000).unref();
        });
        if (ok) {
            const base = `http://127.0.0.1:${port}`;
            const call = async (method, url, { body, token, headers } = {}) => {
                const res = await fetch(base + url, {
                    method,
                    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
                    body: body === undefined ? undefined : JSON.stringify(body),
                });
                let json = null;
                try { json = await res.json(); } catch { /* empty */ }
                return { status: res.status, body: json };
            };
            return { base, call, stop, log: () => out };
        }
        await stop();
        if (!/EADDRINUSE/.test(out)) throw new Error('server did not start:\n' + out);
    }
    throw new Error('no free port');
}
