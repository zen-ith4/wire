// tests/dm-attachments/_harness.mjs
//
// Real Express + Socket.IO + SQLite server WITH the /api/dm routes
// mounted (tests/groups/_test-server.mjs does not mount them), plus real
// jsdom client actors that run the unmodified public/js code (the same
// actor harness the group tests use). Import ./_env.mjs FIRST.
import { createRequire } from 'node:module';
import { listenEphemeral } from '../_port.mjs';
import { createBrowserActor } from '../groups/_browser-actor.mjs';
import { signUpAndUnlock } from '../groups/_roundtrip-helpers.mjs';

const require = createRequire(import.meta.url);

globalThis.__nodeFetch = globalThis.__nodeFetch || globalThis.fetch;

// Every console line the server (and test process) prints while a test
// runs, so a test can prove a marker never reaches the logs.
export const capturedLogs = [];
for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const original = console[level].bind(console);
    console[level] = (...args) => {
        try {
            capturedLogs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a, (_k, v) => (typeof v === 'bigint' ? String(v) : v)))).join(' '));
        } catch { /* unserialisable */ }
        original(...args);
    };
}

export async function startDmServer() {
    const express = require('express');
    const http = require('node:http');
    const { initDatabase, getDb } = require('../../config/database');
    const { setupSocketIO } = require('../../config/socket');
    const { errorHandler } = require('../../middleware/errorHandler');

    initDatabase();

    const app = express();
    app.use(express.json({ limit: '10mb' }));
    app.use('/api/auth', require('../../routes/auth.routes'));
    app.use('/api/me', require('../../routes/me.routes'));
    app.use('/api/dm', require('../../routes/dm.routes'));
    app.use((req, res) => res.status(404).json({ error: 'Not found' }));
    app.use(errorHandler);

    const server = http.createServer(app);
    const io = setupSocketIO(server);
    await listenEphemeral(server);

    const origin = `http://127.0.0.1:${server.address().port}`;
    return {
        origin,
        db: getDb(),
        async stop() {
            await new Promise((resolve) => io.close(() => resolve()));
            // Close the SQLite handle before the test's after() hook calls
            // fs.rmSync. On Windows an open database file cannot be unlinked
            // (EBUSY); on Linux it would silently leak a descriptor instead.
            try {
                getDb().close();
            } catch { /* already closed, or never opened */ }
        },
    };
}

let seq = 0;

// Every actor this harness created, so a test file can release their
// private copies of public/js in its after() hook (see disposeActors).
const actors = [];

/**
 * Disposes every actor this harness created. Each actor holds a private
 * copy of public/js on disk; without this they stay in os.tmpdir().
 * Errors are ignored on purpose: teardown must not mask a test failure.
 */
export async function disposeActors() {
    while (actors.length) {
        const actor = actors.pop();
        try { await actor.dispose(); } catch { /* ignore */ }
    }
}

export async function createUser(server, name) {
    const n = `${name}${seq++}`;
    const actor = createBrowserActor(n, server.origin);
    actors.push(actor);
    const password = `pw-${n}-long-enough-passphrase`;
    const ident = await signUpAndUnlock(actor, { username: n, email: `${n}@example.test`, password });
    return { name, n, actor, ident, id: ident.id, token: ident.token };
}

/** Runs the real client upload preparation as `sender` (their own module graph). */
export async function prepareAsClient(sender, peer, { bytes, name = 'file.bin', mime = 'application/octet-stream', caption = '', isVoice = false }) {
    sender.actor.use();
    const mod = await sender.actor.importModule('media/attachment-e2ee.js');
    const file = new File([bytes], name, { type: mime });
    return mod.prepareDmAttachmentUpload({
        file,
        caption,
        isVoice,
        senderId: sender.id,
        recipientId: peer.id,
    });
}

/**
 * Roadmap 12.2: decrypt a row's caption envelope as `recipient` and return the
 * authenticated {version, msgIdHex, revision} dm.js records for the row.
 * Returns null when there is no caption or it cannot be opened.
 */
export async function captionEnvelopeInfoForRow(recipient, peerId, row) {
    if (!row || typeof row.content !== 'string' || !row.content) return null;
    recipient.actor.use();
    const crypto = await recipient.actor.importModule('crypto/messages/message-crypto.js');
    let info = null;
    try {
        await crypto.decryptDmTextV2(JSON.parse(row.content), Number(peerId), {
            replyToId: row.reply_to_id == null ? 0 : Number(row.reply_to_id),
            rowId: row.id,
            onEnvelopeInfo: (v) => { info = v; },
        });
    } catch {
        return null;
    }
    return info;
}

/**
 * The binding object the receiver passes to applyAttachmentMeta, derived from
 * the row's own caption exactly as dm.js does. A v3 meta then legitimately
 * renders as "Attachment unavailable" when the caption is absent/unreadable;
 * legacy v2 meta still opens.
 */
export async function captionBindingForRow(recipient, peerId, row) {
    const info = await captionEnvelopeInfoForRow(recipient, peerId, row);
    return info
        ? { captionVersion: info.version, expectedMsgIdHex: info.msgIdHex }
        : null;
}

/** Posts a prepared upload exactly like the browser's xhrUpload would. */
export async function postUpload(server, user, peerId, prepared, extra = {}) {
    const form = new FormData();
    form.append('file', prepared.file, prepared.file.name);
    form.append('recipient_id', String(peerId));
    for (const [k, v] of Object.entries({ ...prepared.fields, ...extra })) {
        if (v !== undefined && v !== null) form.append(k, v);
    }
    const res = await globalThis.__nodeFetch(`${server.origin}/api/dm/upload`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.token}` },
        body: form,
    });
    const text = await res.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    return { status: res.status, body };
}

export function authGet(server, user, path, headers = {}) {
    return globalThis.__nodeFetch(`${server.origin}${path}`, {
        headers: { Authorization: `Bearer ${user.token}`, ...headers },
    });
}
