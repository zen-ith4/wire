// tests/groups/group-attachment-forget.test.mjs
//
// Regression test for invalidating a deleted group message's attachment
// state.
//
// A group message's attachment leaves THREE pieces of client state behind
// (group-attachments.js): the staged metadata (staged map, set at decorate
// time), the row (rows map, keyed by message id - it holds the DECRYPTED
// bytes once loaded) and the blob URL of the rendered file. When the
// message is deleted, thread.js's removeMessage() drops the message from
// the thread cache and revokes the media blob URLs of its DOM node, but
// nothing else touched the rows map - the decrypted bytes used to outlive
// the message until the thread was torn down or the user logged out.
// forgetGroupAttachmentRow(id) is the group-side equivalent of dm.js's
// forgetAttachmentSecret(); group.js wires it through thread.js's
// onMessageRemoved hook.
//
// Pinned here:
//   - forget deletes the row, the staged metadata AND revokes the blob URL;
//   - it is idempotent (no double-revoke, no throw on a second call);
//   - a forgotten id cannot be resurrected by re-registering the row
//     without re-staging it;
//   - an in-flight download is aborted and never renders after a forget.
//
// The thread.js side of the wiring (the hook fires on removeMessage, with
// or without a DOM node for the message) is pinned in
// tests/groups/thread-blob-cleanup.test.mjs.

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { seedEnglish } from '../_i18n-seed.mjs';

seedEnglish();

const js = (rel) => pathToFileURL(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'public', 'js', rel)
).href;

// The same mocks as tests/groups/group-attachment-lazy.test.mjs: the
// modules group-attachments.js pulls in, stubbed so nothing needs a
// network or a DOM.
mock.module(js('core/auth.js'), {
    namedExports: {
        getCurrentUser: () => null,
        getToken: () => 'fake-token',
        logout: () => {},
    },
});

mock.module(js('core/server.js'), {
    namedExports: {
        isNativeApp: () => false,
        normalizeServerAddress: (raw) => String(raw || ''),
        getServerEndpoint: () => 'http://127.0.0.1:1',
        setServerEndpoint: () => {},
        clearServerEndpoint: () => {},
        resolveServerUrl: (p) => `http://127.0.0.1:1${String(p).startsWith('/') ? '' : '/'}${p}`,
    },
});

mock.module(js('core/api.js'), {
    namedExports: {
        api: async () => ({ upload_max_mb: 50 }),
    },
});

const ga = await import(js('chat/group-attachments.js'));

/** A rendered row: the attachment element and the message node holding it. */
function rendered(id) {
    const el = { isConnected: true, innerHTML: '' };
    const node = { querySelector: (sel) => (sel.includes(`"${id}"`) ? el : null) };
    return { el, node };
}

/** Stages + registers a row the way decorate and the paint do. */
function stageAndRender(id, { mime = 'application/pdf', size = 1024 } = {}) {
    ga.stageGroupAttachment({
        id,
        groupId: 7,
        raw: { id, attachment_iv: 'AAAAAAAAAAAAAAAA' },
        binding: { iv: 'AAAAAAAAAAAAAAAA', ctHash: 'x', len: size },
        senderKeyId: 'k',
        meta: { text: '', file: { name: 'doc.pdf', mime } },
        size,
    });
    const r = rendered(id);
    ga.registerGroupAttachmentRow({ id }, r.node);
    return r;
}

/** Spies on URL.createObjectURL / revokeObjectURL and restores them. */
function spyObjectUrls() {
    const created = [];
    const revoked = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = (b) => { const u = origCreate(b); created.push(u); return u; };
    URL.revokeObjectURL = (u) => { revoked.push(u); return origRevoke(u); };
    return {
        created,
        revoked,
        restore: () => {
            URL.createObjectURL = origCreate;
            URL.revokeObjectURL = origRevoke;
        },
    };
}

/** A fetch that never resolves until its signal is aborted. */
function stubHangingFetch() {
    const original = globalThis.fetch;
    globalThis.fetch = (url, opts = {}) => new Promise((resolve, reject) => {
        const signal = opts.signal;
        if (signal && signal.aborted) {
            const e = new Error('aborted');
            e.name = 'AbortError';
            reject(e);
            return;
        }
        if (signal) {
            signal.addEventListener('abort', () => {
                const e = new Error('aborted');
                e.name = 'AbortError';
                reject(e);
            });
        } else {
            // No signal at all: never resolves; the test ends by restoring.
        }
    });
    return { restore: () => { globalThis.fetch = original; } };
}

test('forgetGroupAttachmentRow deletes the row, the staged metadata and the blob URL, and is idempotent', () => {
    const spy = spyObjectUrls();
    try {
        const id = 901;
        stageAndRender(id);
        assert.equal(ga.groupAttachmentRowState(id), 'idle', 'a registered row is idle');

        // A rendered row holds its blob URL (this is what the renderers
        // store in the rows' blobUrls map via groupAttachmentContentHtml,
        // which embeds it in the download link it returns).
        ga.groupAttachmentContentHtml(id, { name: 'doc.pdf', bytes: new Uint8Array(8) });
        assert.equal(spy.created.length, 1, 'exactly one blob URL was created for the row');
        const url = spy.created[0];
        assert.equal(ga.groupAttachmentRowState(id), 'idle', 'rendering the content does not change the row state');

        ga.forgetGroupAttachmentRow(id);

        assert.equal(ga.groupAttachmentRowState(id), null, 'the row is gone');
        assert.ok(spy.revoked.includes(url), 'the blob URL was revoked');

        // Idempotent: a second forget is a no-op and must not double-revoke.
        const revokedCount = spy.revoked.length;
        assert.doesNotThrow(() => ga.forgetGroupAttachmentRow(id));
        assert.equal(ga.groupAttachmentRowState(id), null);
        assert.equal(spy.revoked.length, revokedCount, 'no second revoke');

        // The staged metadata is gone too: re-registering the row WITHOUT
        // re-staging must not resurrect it (a resurrected row could re-decrypt
        // the bytes of a message that no longer exists).
        stageAndRender(902);
        ga.forgetGroupAttachmentRow(902);
        const { node } = rendered(902);
        ga.registerGroupAttachmentRow({ id: 902 }, node);
        assert.equal(ga.groupAttachmentRowState(902), null, 'a forgotten id is not resurrected by a bare re-register');

        // A fresh stage of the SAME id works again (nothing was poisoned).
        stageAndRender(902);
        assert.equal(ga.groupAttachmentRowState(902), 'idle');
    } finally {
        spy.restore();
        ga.revokeAllGroupAttachments();
    }
});

test('forgetGroupAttachmentRow aborts an in-flight download and never renders it afterwards', async () => {
    const stub = stubHangingFetch();
    try {
        const id = 903;
        const { el } = stageAndRender(id);
        assert.equal(ga.downloadGroupAttachment(id), true);
        assert.equal(ga.groupAttachmentRowState(id), 'loading');
        assert.equal(ga.groupAttachmentQueueLength(), 0, 'the download is in flight, not queued');

        ga.forgetGroupAttachmentRow(id);

        assert.equal(ga.groupAttachmentRowState(id), null, 'the row is gone while the download is in flight');

        // Let the aborted download settle: its reject handler must not
        // resurrect the row or render into the (now detached) element, and
        // the in-flight slot must be released.
        await new Promise((r) => setTimeout(r, 50));
        assert.equal(ga.groupAttachmentDownloadsInFlight(), 0, 'the in-flight slot was released');
        assert.equal(ga.groupAttachmentRowState(id), null, 'the aborted download did not resurrect the row');
        assert.equal(el.innerHTML, '', 'nothing was rendered into the detached element');

        assert.doesNotThrow(() => ga.forgetGroupAttachmentRow(999), 'an unknown id is a no-op');
        assert.doesNotThrow(() => ga.forgetGroupAttachmentRow('no-such-row'));
    } finally {
        stub.restore();
    }
});