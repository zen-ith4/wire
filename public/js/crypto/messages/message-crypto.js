// public/js/crypto/messages/message-crypto.js
//
// DM envelopes (roadmap 12.2): every outgoing DM text, reply, edit,
// attachment meta and caption is built as v3; received envelopes may be v2
// (old path, unchanged) or v3 (docs/DM_ENVELOPE_V3.md). The v2 send
// functions stay exported for tests and legacy fixtures only; no production
// path calls them (pinned by tests/dm-v3.test.mjs).
//
// The v2 envelope, its AAD, its HKDF labels and its key schedule live in
// dm-v2.js and are NOT changed here.

import {
    buildDmV2Content,
    buildDmV2AttachmentMetaContent,
    buildDmV3Content,
    buildDmV3AttachmentMetaContent,
    openDmV2Envelope,
    openDmV2AttachmentEnvelope,
    assertDmPeerKeyUsable,
    envelopeVersion
} from './dm-v2-wire.js';

import { getCurrentUser } from '../../core/auth.js';


/**
 * A DM row carries an envelope this client does not implement (v1, or a
 * future/unknown version). The row must render as the fixed placeholder and
 * never as a message.
 *
 * Deliberately NOT a downgrade path: there is nothing to fall back to.
 */
export class UnsupportedDmEnvelopeError extends Error {
    constructor(version) {
        super(
            `Unsupported DM envelope version: ${JSON.stringify(version)}. ` +
            'This client only reads DM envelope v2 and v3.'
        );
        this.name = 'UnsupportedDmEnvelopeError';
        this.code = 'DM_ENVELOPE_UNSUPPORTED';
        this.version = version;
    }
}


/* =========================================================
 * Send
 * ========================================================= */

/**
 * Encrypt one DM text message as a v2 envelope.
 *
 * @param {string} plaintext
 * @param {number} senderId
 * @param {number} recipientId
 * @param {number} [replyToId] 0 when absent - MUST be the value the server keeps
 * @returns {Promise<{version: number, content: string, msgId: string}>}
 */
export async function encryptDmTextV2(plaintext, senderId, recipientId, replyToId = 0) {
    if (
        typeof plaintext !== 'string' ||
        !plaintext.length
    ) {
        throw new Error(
            'Message cannot be empty'
        );
    }

    if (
        !Number.isInteger(Number(senderId)) ||
        Number(senderId) <= 0
    ) {
        throw new Error(
            'Invalid sender ID'
        );
    }

    if (
        !Number.isInteger(Number(recipientId)) ||
        Number(recipientId) <= 0
    ) {
        throw new Error(
            'Invalid recipient ID'
        );
    }

    const { content, msgId } = await buildDmV2Content({
        plaintext,
        senderId: Number(senderId),
        recipientId: Number(recipientId),
        replyToId: Number(replyToId) || 0
    });

    return {
        version: 2,
        content,
        msgId
    };
}


/* =========================================================
 * Send: v3 (roadmap 12.2, the only production sender)
 * ========================================================= */

function requireDmUserIds(senderId, recipientId) {
    if (
        !Number.isInteger(Number(senderId)) ||
        Number(senderId) <= 0
    ) {
        throw new Error(
            'Invalid sender ID'
        );
    }

    if (
        !Number.isInteger(Number(recipientId)) ||
        Number(recipientId) <= 0
    ) {
        throw new Error(
            'Invalid recipient ID'
        );
    }
}

function v3SenderOptions(options = {}) {
    const revision = options.revision === undefined ? 0 : options.revision;

    if (
        !Number.isInteger(revision) ||
        revision < 0 ||
        revision > 0xffffffff
    ) {
        throw new Error(
            'Invalid v3 revision'
        );
    }

    const msgIdHex = options.msgIdHex === undefined || options.msgIdHex === null
        ? null
        : options.msgIdHex;

    if (msgIdHex === null) {
        if (revision !== 0) {
            throw new Error(
                'A fresh v3 message must start at revision 0'
            );
        }
        return { msgIdBytes: null, revision: 0 };
    }

    const msgIdBytes = hexToBytesLower(msgIdHex);

    if (!msgIdBytes || msgIdBytes.length !== 16) {
        throw new Error(
            'Invalid v3 message ID'
        );
    }

    return { msgIdBytes, revision };
}

async function encryptDmV3TextCommon(plaintext, senderId, recipientId, replyToId, options, allowEmpty) {
    if (typeof plaintext !== 'string') {
        throw new Error(
            allowEmpty ? 'Caption must be text' : 'Message cannot be empty'
        );
    }

    if (plaintext.length === 0 && !allowEmpty) {
        throw new Error(
            'Message cannot be empty'
        );
    }

    requireDmUserIds(senderId, recipientId);

    const v3Options = v3SenderOptions(options);
    const result = await buildDmV3Content({
        plaintext,
        senderId: Number(senderId),
        recipientId: Number(recipientId),
        replyToId: Number(replyToId) || 0,
        msgIdBytes: v3Options.msgIdBytes,
        revision: v3Options.revision,
        allowEmpty
    });

    return {
        version: 3,
        content: result.content,
        msgIdHex: bytesToHexLower(result.msgIdBytes),
        msgIdBytes: result.msgIdBytes,
        revision: result.revision
    };
}

/**
 * Encrypt one DM text message, reply or edit as a v3 envelope.
 *
 * `options.msgIdHex` + `options.revision` continue an existing message
 * chain (an edit); omitting them mints one fresh 16-byte msgId at revision 0.
 * Empty plaintext is refused here; only encryptDmCaptionV3 allows it.
 *
 * @param {string} plaintext
 * @param {number} senderId
 * @param {number} recipientId
 * @param {number} [replyToId] 0 when absent - MUST be the value the server keeps
 * @param {{msgIdHex?: string, revision?: number}} [options]
 * @returns {Promise<{version: number, content: string, msgIdHex: string, msgIdBytes: Uint8Array, revision: number}>}
 */
export async function encryptDmTextV3(plaintext, senderId, recipientId, replyToId = 0, options = {}) {
    return encryptDmV3TextCommon(plaintext, senderId, recipientId, replyToId, options, false);
}

/**
 * Encrypt the mandatory v3 attachment caption envelope. The caption body may
 * be empty (no visible text), but the envelope itself must still exist and
 * carry the same msgId as the attachment metadata.
 *
 * @returns {Promise<{version: number, content: string, msgIdHex: string, msgIdBytes: Uint8Array, revision: number}>}
 */
export async function encryptDmCaptionV3(caption, senderId, recipientId, replyToId = 0, options = {}) {
    return encryptDmV3TextCommon(caption, senderId, recipientId, replyToId, options, true);
}

/**
 * Encrypt one attachment-meta JSON string as a v3 envelope.
 *
 * @returns {Promise<{version: number, content: string, msgIdHex: string, msgIdBytes: Uint8Array, revision: number}>}
 */
export async function encryptDmAttachmentMetaV3(metaPlain, senderId, recipientId, replyToId = 0, options = {}) {
    if (typeof metaPlain !== 'string' || !metaPlain.length) {
        throw new Error(
            'Attachment metadata cannot be empty'
        );
    }

    requireDmUserIds(senderId, recipientId);

    const v3Options = v3SenderOptions(options);
    const result = await buildDmV3AttachmentMetaContent({
        plaintext: metaPlain,
        senderId: Number(senderId),
        recipientId: Number(recipientId),
        replyToId: Number(replyToId) || 0,
        msgIdBytes: v3Options.msgIdBytes,
        revision: v3Options.revision
    });

    return {
        version: 3,
        content: result.content,
        msgIdHex: bytesToHexLower(result.msgIdBytes),
        msgIdBytes: result.msgIdBytes,
        revision: result.revision
    };
}


/* =========================================================
 * Receive
 * ========================================================= */

function bytesToHexLower(bytes) {
    let hex = '';
    for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
    return hex;
}

function hexToBytesLower(hex) {
    if (typeof hex !== 'string' || !/^[0-9a-f]*$/.test(hex) || hex.length % 2 !== 0) return null;
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
}

/**
 * Decrypt a received DM text envelope.
 *
 * A non-{v2,v3} envelope is refused BEFORE any key is derived: it is not a
 * message this client can verify, so the caller renders the fixed
 * placeholder.
 *
 * On a v2 envelope the caller MUST supply the stored row's reply_to_id and id
 * (via `rowId`) - the AAD binds replyToId, and the msgId replay check needs the
 * row id to tell a re-read from a replay.
 *
 * `ctx.onEnvelopeInfo({version, msgIdHex, revision})`, when supplied, runs
 * after a successful open (roadmap 12.1: the attachment path needs the
 * caption's v3 msgId to bind it to the metadata envelope). v2 reports its
 * header msgId with revision null; v3 reports the payload msgId as hex.
 *
 * @param {object} payload
 * @param {number} peerId
 * @param {{replyToId?: number, rowId?: number, onEnvelopeInfo?: Function}} [ctx]
 * @returns {Promise<string>}
 */
export async function decryptDmTextV2(payload, peerId, ctx = {}) {
    const version = payload && payload.encryption ? Number(payload.encryption.version) : null;

    if (version !== 2 && version !== 3) {
        throw new UnsupportedDmEnvelopeError(version);
    }

    const opened = await openDmV2Envelope({
        payload,
        peerId: Number(peerId),
        ownUserId: Number(getCurrentUser()?.id),
        replyToId: Number((ctx && ctx.replyToId) || 0),
        rowId: ctx ? ctx.rowId : null
    });

    if (ctx && typeof ctx.onEnvelopeInfo === 'function') {
        ctx.onEnvelopeInfo({
            version,
            msgIdHex: version === 3 && opened.msgIdBytes
                ? bytesToHexLower(opened.msgIdBytes)
                : opened.msgId,
            revision: version === 3 ? opened.revision : null,
        });
    }

    return opened.plaintext;
}

/* =========================================================
 * DM attachments
 *
 * The attachment meta gets the v3 envelope under its own AAD label
 * ('dm-att-v3'); the caption is TEXT and uses the v3 text path, with the
 * same msgId/revision (0) as the meta. Legacy v2 receive stays unchanged.
 * ========================================================= */

/**
 * Run the peer-key gate BEFORE any file is read, decoded or encrypted (STEP 2A
 * D5). There is no version choice any more - v3 is the only envelope this
 * client can produce - but the gate must still run while the upload has nothing
 * on disk and nothing in memory.
 *
 * @param {number} recipientId
 * @returns {Promise<{version: number}>}
 */
export async function resolveDmAttachmentVersion(recipientId) {
    await assertDmPeerKeyUsable(recipientId);
    return { version: 3 };
}

/**
 * Encrypt one attachment-meta JSON string as a v2 envelope (label 'dm-att-v2').
 *
 * @returns {Promise<{version: number, content: string, msgId: string}>}
 */
export async function encryptDmAttachmentMetaV2(metaPlain, senderId, recipientId, replyToId = 0) {
    const { content, msgId } = await buildDmV2AttachmentMetaContent({
        plaintext: metaPlain,
        senderId: Number(senderId),
        recipientId: Number(recipientId),
        replyToId: Number(replyToId) || 0
    });
    return { version: 2, content, msgId };
}

function dmV3BindingMismatch(message) {
    const err = new Error(message);
    err.code = 'DM_V3_BINDING_MISMATCH';
    return err;
}

/**
 * Decrypt a received attachment-meta envelope (v3 or legacy v2).
 *
 * The caller MUST supply the stored row's `reply_to_id` and id, exactly like
 * decryptDmTextV2: the AAD binds replyToId and the replay check needs the row id.
 *
 * Roadmap 12.2 binding rule (docs/DM_ENVELOPE_V3.md):
 *  - v3 meta requires the row's caption to be a v3 envelope, and the meta's
 *    payload msgId must equal the authenticated caption msgId;
 *  - v2 meta + v3 caption is refused;
 *  - v2 meta with no caption stays readable (legacy caption-less rows).
 * `ctx.captionVersion` is 2, 3 or null (no caption). A missing value is
 * treated as "no caption": a v3 meta can never open unbound.
 *
 * @param {object} payload
 * @param {number} peerId
 * @param {{replyToId?: number, rowId?: number, captionVersion?: 2|3|null, expectedMsgIdHex?: string|null}} [ctx]
 * @returns {Promise<string>}
 */
export async function decryptDmAttachmentMetaV2(payload, peerId, ctx = {}) {
    const metaVersion = envelopeVersion(payload);
    const captionVersion = ctx && (ctx.captionVersion === 2 || ctx.captionVersion === 3)
        ? ctx.captionVersion
        : null;

    if (metaVersion === 3) {
        if (captionVersion !== 3) {
            throw dmV3BindingMismatch('v3 attachment metadata requires its v3 caption.');
        }
        const expectedBytes = ctx && typeof ctx.expectedMsgIdHex === 'string'
            ? hexToBytesLower(ctx.expectedMsgIdHex)
            : null;
        if (!expectedBytes || expectedBytes.length !== 16) {
            throw dmV3BindingMismatch('v3 attachment metadata is missing its caption message ID.');
        }
        const { plaintext } = await openDmV2AttachmentEnvelope({
            payload,
            peerId: Number(peerId),
            ownUserId: Number(getCurrentUser()?.id),
            replyToId: Number((ctx && ctx.replyToId) || 0),
            rowId: ctx ? ctx.rowId : null,
            expectedMsgIdBytes: expectedBytes
        });
        return plaintext;
    }

    if (metaVersion === 2 && captionVersion === 3) {
        throw dmV3BindingMismatch('Caption and attachment metadata belong to different envelope versions.');
    }

    const { plaintext } = await openDmV2AttachmentEnvelope({
        payload,
        peerId: Number(peerId),
        ownUserId: Number(getCurrentUser()?.id),
        replyToId: Number((ctx && ctx.replyToId) || 0),
        rowId: ctx ? ctx.rowId : null,
        expectedMsgIdBytes: null
    });
    return plaintext;
}
