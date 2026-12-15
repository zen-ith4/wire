// public/js/crypto/messages/message-crypto.js
//
// DM envelopes v2 (send) and v2+v3 (receive). The v1 envelope (AES-GCM under
// a per-peer session key, no AAD) was deleted in roadmap step 05: a server
// can relabel or reflect a v1 row, and nothing on the receiving side can
// tell. Every outgoing DM text, reply, edit, attachment meta and caption is
// still built as v2 in 12.1; received envelopes may be v2 (old path,
// unchanged) or v3 (docs/DM_ENVELOPE_V3.md).
//
// The v2 envelope, its AAD, its HKDF labels and its key schedule live in
// dm-v2.js and are NOT changed here.

import {
    buildDmV2Content,
    buildDmV2AttachmentMetaContent,
    openDmV2Envelope,
    openDmV2AttachmentEnvelope,
    assertDmPeerKeyUsable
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
 * The attachment meta gets the v2 envelope under its own AAD label
 * ('dm-att-v2'); the caption is TEXT and uses the v2 text path. Both are v2
 * unconditionally.
 * ========================================================= */

/**
 * Run the peer-key gate BEFORE any file is read, decoded or encrypted (STEP 2A
 * D5). There is no version choice any more - v2 is the only envelope this
 * client can produce - but the gate must still run while the upload has nothing
 * on disk and nothing in memory.
 *
 * @param {number} recipientId
 * @returns {Promise<{version: number}>}
 */
export async function resolveDmAttachmentVersion(recipientId) {
    await assertDmPeerKeyUsable(recipientId);
    return { version: 2 };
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

/**
 * Decrypt a received v2 attachment-meta envelope.
 *
 * The caller MUST supply the stored row's `reply_to_id` and id, exactly like
 * decryptDmTextV2: the AAD binds replyToId and the replay check needs the row id.
 *
 * @param {object} payload
 * @param {number} peerId
 * @param {{replyToId?: number, rowId?: number}} [ctx]
 * @returns {Promise<string>}
 */
export async function decryptDmAttachmentMetaV2(payload, peerId, ctx = {}) {
    const { plaintext } = await openDmV2AttachmentEnvelope({
        payload,
        peerId: Number(peerId),
        ownUserId: Number(getCurrentUser()?.id),
        replyToId: Number((ctx && ctx.replyToId) || 0),
        rowId: ctx ? ctx.rowId : null,
        // Roadmap 12.1: for a v3 meta, the caption's payload msgId (hex) the
        // wire layer must match before the row may render.
        expectedMsgIdBytes: ctx && ctx.expectedMsgIdHex
            ? hexToBytesLower(ctx.expectedMsgIdHex)
            : null
    });
    return plaintext;
}
