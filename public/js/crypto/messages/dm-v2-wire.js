// public/js/crypto/messages/dm-v2-wire.js
//
// STEP 1B glue for DM text envelope v2. Everything CRYPTOGRAPHIC lives in
// dm-v2.js (1A) and is called from here unmodified. What is here is POLICY and
// STORAGE, which the design doc deliberately keeps out of the crypto module:
//
//   - the iv replay store               doc 4.3  (bounded, per conversation)
//
// DM envelope v1 and the layer-2 "version pin" that existed to refuse a v1
// downgrade were deleted in roadmap step 05. There is no version to choose:
// this client only reads and writes v2, and the server refuses v1 outright.
// The v1 row-replay/replay-store reasoning below is unchanged. See tag
// docs-archive-2026-12: docs/archive/DM_V2_WIRE.md for the history.

import { getServerEndpoint } from '../../core/server.js';
import { getCurrentUser } from '../../core/auth.js';
import { getCurrentIdentity } from '../identity-service.js';
import { bytesToBase64, base64ToBytes } from '../keys/peer-trust.js';
import {
    DM_V2_VERSION,
    DM_V3_VERSION,
    DM_V2_IV_LENGTH,
    deriveDmV2Key,
    senderKeyFingerprint,
    encryptDmV2,
    decryptDmV2,
    encryptDmAttachmentV2,
    decryptDmAttachmentV2,
    encryptDmV3,
    encryptDmAttachmentV3,
    decryptDmV3,
    decryptDmAttachmentV3,
    validateDmV2Envelope,
    validateDmV3Envelope,
    isDmV3KnownScheme,
    DmV3Error
} from './dm-v2.js';

/* =========================================================
 * Tunables (doc DM_V2_WIRE.md in tag docs-archive-2026-12, "Replay store sizing")
 * ========================================================= */

/**
 * Most msgIds remembered per conversation.
 *
 * One entry is `{"0123456789abcdef":1234}` = 16 (msgId) + ~8 (row id) + the JSON
 * quotes and colon = ~50 bytes of JSON string. 2000 of those is ~100 KB, or
 * ~200 KB if the browser counts localStorage in UTF-16 code units, against a
 * ~5 MB per-origin budget that also holds the pins and everything else in the
 * app. FIFO eviction, so an old message falls out of the window rather than the
 * store growing without bound - the server chooses how many messages arrive, so
 * an unbounded store would be an attacker-controlled memory leak.
 */
export const DM_V2_REPLAY_PER_CONV_MAX = 2000;

/**
 * Most conversations with a replay store at once. Above this the oldest
 * conversation's entries are dropped wholesale.
 */
export const DM_V2_REPLAY_MAX_CONVERSATIONS = 50;

/**
 * Roadmap 12.1: revision store bounds, mirroring the replay store. One entry
 * is `{"text|<senderFpB64>|<msgIdHex>":revision}` — a few dozen bytes of
 * JSON; 2000 per conversation is ~100-200 KB against the ~5 MB origin
 * budget, and FIFO eviction keeps an attacker-controlled message count
 * from growing the store without bound (a rolled-back row older than the
 * window is accepted again — see docs/DM_ENVELOPE_V3.md).
 */
export const DM_V3_REVISION_PER_CONV_MAX = 2000;
export const DM_V3_REVISION_MAX_CONVERSATIONS = 50;

/**
 * The server rejects DM `content` above this many characters
 * (config/dm-stream.js DM_MAX_CONTENT_CHARS, shared with the v2 client guard by
 * tests/dm-attachments/dm-stream-constants.test.mjs).
 *
 * Sending an envelope that the server will reject produces a failed send, and
 * the old truncation produced a row that cannot be decrypted by anyone, ever.
 * buildDmV2Content() measures the REAL serialised envelope and refuses before
 * the request.
 */
export const DM_V2_MAX_CONTENT_CHARS = 2000;

/**
 * Pure guard used by buildDmV2Content. Throws DmV2TooLargeError when the
 * serialised envelope would exceed the server's content cap.
 */
export function assertDmV2ContentFits(contentChars) {
    if (!Number.isInteger(Number(contentChars)) || Number(contentChars) < 0) {
        throw new DmV2TooLargeError(contentChars);
    }
    if (Number(contentChars) > DM_V2_MAX_CONTENT_CHARS) {
        throw new DmV2TooLargeError(contentChars);
    }
    return Number(contentChars);
}

// v2 = keyed by the AAD-bound iv. The old `wire.dm.v2.replay` key holds
// msgId -> row entries and must never be misread as iv -> row entries.
const REPLAY_STORAGE_KEY = 'wire.dm.v2.replay.v2';
// v3 revisions: kind|senderFp|msgIdHex -> highest accepted revision.
const REVISION_STORAGE_KEY = 'wire.dm.v3.revisions.v1';

/* =========================================================
 * Errors
 * ========================================================= */

/** The envelope would exceed the server's content cap, so it would arrive truncated. */
export class DmV2TooLargeError extends Error {
    constructor(length) {
        super(
            `Message is too long: the encrypted envelope is ${length} ` +
            `characters and the server stores at most ${DM_V2_MAX_CONTENT_CHARS}. ` +
            'Shorten the message.'
        );
        this.name = 'DmV2TooLargeError';
        this.code = 'DM_V2_TOO_LARGE';
        this.length = Number(length);
    }
}

/* =========================================================
 * Storage keying
 *
 * `${serverEndpoint}|${localUserId}|${peerUserId}` - the same shape
 * account-kdf.js keys its scheme-2 pins with, so two accounts in one browser,
 * or one account against two servers, cannot see each other's state. It keys
 * the iv replay store only now; the version pin was deleted with DM v1.
 * ========================================================= */

/**
 * The storage key for one conversation's iv replay store.
 *
 * Pure, and exported so the collision property can be asserted directly rather
 * than inferred: two accounts on one server, or one account on two servers, must
 * never share a store.
 */
export function dmScopeKey(endpoint, ownUserId, peerId) {
    return `${String(endpoint ?? '')}|${String(Number(ownUserId) || '')}|${String(Number(peerId))}`;
}

function scopeKey(peerId) {
    let endpoint = '';
    try { endpoint = String(getServerEndpoint() || ''); } catch { /* not configured */ }
    let own = null;
    try { own = Number(getCurrentUser()?.id); } catch { /* not logged in */ }
    if (!Number.isInteger(own) || own <= 0) own = null;
    return dmScopeKey(endpoint, own, peerId);
}

function readJsonStore(key) {
    try {
        const raw = localStorage.getItem(key);
        const obj = raw ? JSON.parse(raw) : {};
        return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
    } catch {
        return {};
    }
}

/**
 * Write, and never throw into the UI.
 *
 * A full localStorage (QuotaExceededError) must not turn a message that was
 * perfectly encryptable into a send failure, so the write is best-effort: the
 * caller loses the replay record, not the message.
 */
function writeJsonStore(key, value) {
    try {
        localStorage.setItem(key, JSON.stringify(value));
        return true;
    } catch {
        return false;
    }
}

/* =========================================================
 * iv replay store (doc 4.3; STEP 2A D3)
 *
 * A replay is the same iv on a DIFFERENT server row id. The iv is random per
 * message AND bound into the AAD, so unlike msgId the server cannot change it
 * without breaking decryption - that is what makes it the right replay key.
 * msgId stays in the envelope (format unchanged, existing rows stay readable)
 * but is no longer used for replay accounting: it is not in the AAD and the
 * server can swap it freely.
 *
 * The same row opened again - a reload, a scroll back, a held row released
 * after accepting a changed key, or an edit re-render (which carries a NEW iv,
 * so it is simply new) - is NOT a replay, and treating it as one is the bug
 * this shape exists to avoid.
 * ========================================================= */

export const DM_V2_IV_NEW = 'new';
export const DM_V2_IV_SAME_ROW = 'same-row';
export const DM_V2_IV_REPLAY = 'replay';

function normaliseRowId(rowId) {
    const n = Number(rowId);
    if (!Number.isInteger(n) || n <= 0) return null;
    return n;
}

/**
 * The canonical base64 spelling of a 12-byte iv, or null when `iv` cannot be
 * one. Canonical so two spellings of the same nonce cannot occupy two entries.
 */
function canonicalIvBase64(iv) {
    if (typeof iv !== 'string' || !iv.length) return null;
    let bytes;
    try {
        bytes = base64ToBytes(iv);
    } catch {
        return null;
    }
    if (bytes.length !== DM_V2_IV_LENGTH) return null;
    return bytesToBase64(bytes);
}

/**
 * Classify an incoming (iv, rowId) pair and record it.
 *
 * Runs BEFORE any key is derived (doc 4.3 step 1), so a replayed message costs
 * no key derivation and cannot be opened even if every key is available.
 *
 * @param {number} peerId
 * @param {string} iv base64 of the 12-byte AAD-bound nonce
 * @param {number} rowId the stored row's id
 * @returns {'new'|'same-row'|'replay'}
 */
export function classifyDmV2Iv(peerId, iv, rowId) {
    const row = normaliseRowId(rowId);
    const nonce = canonicalIvBase64(iv);

    // No usable nonce or row id means the caller cannot distinguish a replay
    // from a re-read (a conversation-list preview has no row id of its own).
    // Refusing to account for it is the honest choice; the thread view, which
    // does have both, is where the check actually runs.
    if (!nonce || row === null) {
        return DM_V2_IV_NEW;
    }

    const storeKey = REPLAY_STORAGE_KEY;
    let store;
    try {
        store = readJsonStore(storeKey);
    } catch {
        return DM_V2_IV_NEW;
    }

    const k = scopeKey(peerId);
    let entries = store[k] && typeof store[k] === 'object' && !Array.isArray(store[k]) ? store[k] : null;
    if (!entries) {
        entries = {};
        store[k] = entries;
    }

    const known = entries[nonce];
    if (known !== undefined && known !== null) {
        return Number(known) === row ? DM_V2_IV_SAME_ROW : DM_V2_IV_REPLAY;
    }

    // Record, newest last so eviction is insertion-ordered FIFO.
    delete entries[nonce];
    entries[nonce] = row;

    const names = Object.keys(entries);
    while (names.length > DM_V2_REPLAY_PER_CONV_MAX) {
        delete entries[names.shift()];
    }

    // Bound the number of conversations too. Object key order is insertion order
    // for string keys, which is what makes this the oldest-conversation-first.
    const scopes = Object.keys(store);
    while (scopes.length > DM_V2_REPLAY_MAX_CONVERSATIONS) {
        const oldest = scopes.shift();
        if (oldest !== k) delete store[oldest];
        else break;
    }

    writeJsonStore(storeKey, store);
    return DM_V2_IV_NEW;
}

/* =========================================================
 * v3 revision store (roadmap 12.1)
 *
 * Device-local high-water marks per (conversation, kind, senderFp, msgId),
 * same keying/bounds/tolerance as the IV replay store above. Kind is part
 * of the key: a caption and its metadata share one msgId, so without it
 * the second envelope of the same message would look like an
 * equal-revision fork. Corrupt storage reads as empty and never throws.
 * ========================================================= */

function msgIdHex(msgIdBytes) {
    let hex = '';
    for (const byte of msgIdBytes) hex += byte.toString(16).padStart(2, '0');
    return hex;
}

function revisionEntryKey(kind, senderFpB64, msgIdBytes) {
    return `${kind}|${senderFpB64}|${msgIdHex(msgIdBytes)}`;
}

function readRevisionStore() {
    try {
        const raw = localStorage.getItem(REVISION_STORAGE_KEY);
        const obj = raw ? JSON.parse(raw) : {};
        return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
    } catch {
        return {};
    }
}

function revisionScopeEntries(store, scope) {
    const entries = store[scope];
    return entries && typeof entries === 'object' && !Array.isArray(entries) ? entries : null;
}

/**
 * Accept-or-throw for one opened v3 payload. `sameRowReopen` is the replay
 * verdict for this open ('same-row' when the IV was already recorded for
 * this very row): an equal revision is accepted only then, so a page
 * reload re-reading the same row never flags itself, while an equal
 * revision under a fresh IV (a fork) or any lower revision is stale.
 * Records nothing; call recordDmV3Revision after every check has passed.
 */
export function checkDmV3Revision(peerId, kind, senderFpB64, msgIdBytes, revision, sameRowReopen) {
    const store = readRevisionStore();
    const entries = revisionScopeEntries(store, scopeKey(peerId));
    const raw = entries ? entries[revisionEntryKey(kind, senderFpB64, msgIdBytes)] : undefined;
    const stored = Number.isInteger(raw) && raw >= 0 ? raw : undefined;
    if (stored === undefined) return;
    if (revision > stored) return;
    if (revision === stored && sameRowReopen) return;
    const err = new Error('Stale v3 revision: this device has already seen a newer revision of this message.');
    err.code = 'DM_V3_STALE_REVISION';
    throw err;
}

/** Record a successfully opened revision. FIFO eviction mirrors the replay store. */
export function recordDmV3Revision(peerId, kind, senderFpB64, msgIdBytes, revision) {
    const store = readRevisionStore();
    const k = scopeKey(peerId);
    let entries = revisionScopeEntries(store, k);
    if (!entries) {
        entries = {};
        store[k] = entries;
    }
    const key = revisionEntryKey(kind, senderFpB64, msgIdBytes);
    delete entries[key];
    entries[key] = revision;

    const names = Object.keys(entries);
    while (names.length > DM_V3_REVISION_PER_CONV_MAX) {
        delete entries[names.shift()];
    }
    const scopes = Object.keys(store);
    while (scopes.length > DM_V3_REVISION_MAX_CONVERSATIONS) {
        const oldest = scopes.shift();
        if (oldest !== k) delete store[oldest];
        else break;
    }
    writeJsonStore(REVISION_STORAGE_KEY, store);
}

function v3MsgIdEqual(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
    return diff === 0;
}

/* =========================================================
 * Peer keys, through the gate
 *
 * Every key below comes from keys/peer-key-gate.js and none is fetched here. It is
 * loaded lazily for the same reason keys/session.js loads it lazily: the gate reaches
 * core/api.js -> core/auth.js, and this keeps it out of auth.js's static graph.
 * ========================================================= */

async function importX25519(publicKeyB64) {
    return crypto.subtle.importKey(
        'raw',
        base64ToBytes(publicKeyB64),
        { name: 'X25519' },
        false,
        []
    );
}

/**
 * Refuse now if this peer's current key may not be encrypted to.
 *
 * For a caller about to do expensive work (encrypting a file). It does not replace
 * the gate at the point of use, which is what the encryption actually derives from.
 *
 * @throws PeerKeyChangedError, PeerKeyUnavailableError (keys/peer-key-gate.js)
 */
export async function assertDmPeerKeyUsable(peerId) {
    const { resolveDmPeerKey } = await import('../keys/peer-key-gate.js');
    await resolveDmPeerKey(peerId);
}

/** The recipient's key to ENCRYPT to: the exact bytes the gate just evaluated. */
async function peerKeyToEncryptTo(recipientId) {
    const { resolveDmPeerKey } = await import('../keys/peer-key-gate.js');
    const { publicKey } = await resolveDmPeerKey(recipientId);
    return importX25519(publicKey);
}

/** Every key of this peer in the pin, `current` first, for choosing how to DECRYPT. */
async function peerKeysToDecryptWith(peerId) {
    const { getTrustedPeerKeys } = await import('../keys/peer-key-gate.js');
    return getTrustedPeerKeys(peerId);
}

/**
 * Which of the sender's keys opens this envelope, and the fingerprint it had.
 *
 * For a peer's message: the key in this device's PIN whose fingerprint the envelope
 * names. The server is not asked which keys are the peer's, because it could answer
 * "the attacker's" and a row it forged under that key would then open as a message
 * from the peer. A row sealed to any other key has no match, and is refused until
 * the user accepts that key.
 *
 * For our OWN message: our own CURRENT key. An own rotation therefore makes our
 * older v2 rows unreadable - doc 4.4, and docs/TEST_BASELINE_2026-12.md, say so, and
 * adding escrow for it is out of scope.
 */
async function selectSenderKey(payload, peerId, ownUserId) {
    const identity = getCurrentIdentity();
    if (!identity || !identity.privateKey) {
        throw new Error('Identity is not unlocked');
    }

    const wantFp = payload.senderFp;

    if (Number(payload.senderId) === Number(ownUserId)) {
        const ownBytes = base64ToBytes(identity.publicKey);
        return {
            rawPublicKey: identity.publicKey,
            fingerprint: bytesToBase64(await senderKeyFingerprint(ownBytes)),
            imported: await importX25519(identity.publicKey)
        };
    }

    const match = (await peerKeysToDecryptWith(peerId)).find((k) => k.fingerprint === wantFp);

    if (match) {
        return {
            rawPublicKey: match.publicKey,
            fingerprint: match.fingerprint,
            imported: await importX25519(match.publicKey)
        };
    }

    const err = new Error(
        'No usable sender key for this message: the key it was encrypted to is ' +
        'not one this device has accepted for this peer.'
    );
    err.code = 'DM_V2_NO_SENDER_KEY';
    throw err;
}

/* =========================================================
 * Send
 * ========================================================= */

/**
 * Encrypt one DM text message as a v2 envelope, ready for `content`.
 *
 * @param {object} o
 * @param {string} o.plaintext
 * @param {number} o.senderId
 * @param {number} o.recipientId
 * @param {number} [o.replyToId] 0 when absent; MUST be the value the server will keep
 * @returns {Promise<{envelope: object, msgId: string, contentChars: number}>}
 */
export async function buildDmV2Content({ plaintext, senderId, recipientId, replyToId = 0 } = {}) {
    const identity = getCurrentIdentity();
    if (!identity || !identity.privateKey) {
        throw new Error('Identity is not unlocked');
    }

    const senderFp = await senderKeyFingerprint(base64ToBytes(identity.publicKey));
    const peerPublicKey = await peerKeyToEncryptTo(recipientId);
    const key = await deriveDmV2Key(senderId, recipientId, identity.privateKey, peerPublicKey);

    const { envelope, msgId } = await encryptDmV2({
        plaintext,
        fromUserId: senderId,
        toUserId: recipientId,
        senderKeyFp: senderFp,
        key,
        replyToId
    });

    const content = JSON.stringify(envelope);
    // Refuse rather than send something the server will truncate: a truncated
    // envelope is undecryptable by anyone, forever.
    assertDmV2ContentFits(content.length);

    return { envelope, msgId, content, contentChars: content.length };
}

/**
 * Encrypt one attachment-meta JSON string as a v2 envelope, ready for
 * `attachment_meta`.
 *
 * Same directional key and same envelope shape as buildDmV2Content; the AAD is
 * built under the attachment label ('dm-att-v2'). No size guard here: the meta
 * cap (8 KB) is a REJECTION server-side, not a silent truncation, so unlike
 * `content` there is no undecryptable-by-anyone row to prevent.
 *
 * @param {object} o
 * @param {string} o.plaintext the meta JSON
 * @param {number} o.senderId
 * @param {number} o.recipientId
 * @param {number} [o.replyToId] 0 when absent; MUST be the value the server keeps
 * @returns {Promise<{envelope: object, msgId: string, content: string, contentChars: number}>}
 */
export async function buildDmV2AttachmentMetaContent({ plaintext, senderId, recipientId, replyToId = 0 } = {}) {
    const identity = getCurrentIdentity();
    if (!identity || !identity.privateKey) {
        throw new Error('Identity is not unlocked');
    }

    const senderFp = await senderKeyFingerprint(base64ToBytes(identity.publicKey));
    const peerPublicKey = await peerKeyToEncryptTo(recipientId);
    const key = await deriveDmV2Key(senderId, recipientId, identity.privateKey, peerPublicKey);

    const { envelope, msgId } = await encryptDmAttachmentV2({
        plaintext,
        fromUserId: senderId,
        toUserId: recipientId,
        senderKeyFp: senderFp,
        key,
        replyToId
    });

    const content = JSON.stringify(envelope);
    return { envelope, msgId, content, contentChars: content.length };
}

/**
 * Encrypt one DM text message as a v3 envelope (roadmap 12.2 sender).
 * Mirrors buildDmV2Content through the peer gate. `allowEmpty` exists only
 * for the mandatory v3 attachment caption envelope, whose body may be empty.
 *
 * @returns {Promise<{envelope: object, msgIdBytes: Uint8Array, revision: number, content: string, contentChars: number}>}
 */
export async function buildDmV3Content({ plaintext, senderId, recipientId, replyToId = 0, msgIdBytes = null, revision = 0, allowEmpty = false } = {}) {
    const identity = getCurrentIdentity();
    if (!identity || !identity.privateKey) {
        throw new Error('Identity is not unlocked');
    }

    const senderFp = await senderKeyFingerprint(base64ToBytes(identity.publicKey));
    const peerPublicKey = await peerKeyToEncryptTo(recipientId);
    const key = await deriveDmV2Key(senderId, recipientId, identity.privateKey, peerPublicKey);

    const { envelope, msgIdBytes: mintedMsgId, revision: usedRevision } = await encryptDmV3({
        plaintext,
        fromUserId: senderId,
        toUserId: recipientId,
        senderKeyFp: senderFp,
        key,
        replyToId,
        msgIdBytes,
        revision,
        allowEmpty
    });

    const content = JSON.stringify(envelope);
    assertDmV2ContentFits(content.length);

    return { envelope, msgIdBytes: mintedMsgId, revision: usedRevision, content, contentChars: content.length };
}

/**
 * Encrypt one attachment-meta JSON string as a v3 envelope (roadmap 12.2
 * sender). Same gate and derivation as buildDmV2AttachmentMetaContent.
 */
export async function buildDmV3AttachmentMetaContent({ plaintext, senderId, recipientId, replyToId = 0, msgIdBytes = null, revision = 0 } = {}) {
    const identity = getCurrentIdentity();
    if (!identity || !identity.privateKey) {
        throw new Error('Identity is not unlocked');
    }

    const senderFp = await senderKeyFingerprint(base64ToBytes(identity.publicKey));
    const peerPublicKey = await peerKeyToEncryptTo(recipientId);
    const key = await deriveDmV2Key(senderId, recipientId, identity.privateKey, peerPublicKey);

    const { envelope, msgIdBytes: mintedMsgId, revision: usedRevision } = await encryptDmAttachmentV3({
        plaintext,
        fromUserId: senderId,
        toUserId: recipientId,
        senderKeyFp: senderFp,
        key,
        replyToId,
        msgIdBytes,
        revision
    });

    const content = JSON.stringify(envelope);
    return { envelope, msgIdBytes: mintedMsgId, revision: usedRevision, content, contentChars: content.length };
}

/* =========================================================
 * Receive
 * ========================================================= */

/**
 * Open a received v3 envelope. Receiver rules in docs/DM_ENVELOPE_V3.md,
 * in order: shape, known scheme (pre-derivation), IV replay, sender-key
 * selection, GCM open, payload parse (inside decrypt), revision rule,
 * caption/meta msgId binding. The revision store is updated only after
 * every check has passed.
 */
async function openDmV3Payload({ payload, peerId, ownUserId, replyToId = 0, rowId = null, attachment = false, expectedMsgIdBytes = null } = {}) {
    const validated = validateDmV3Envelope(payload);

    if (!isDmV3KnownScheme(validated.keyMaterial)) {
        throw new DmV3Error('DM_V3_UNSUPPORTED', 'Unsupported v3 key scheme');
    }

    const verdict = classifyDmV2Iv(peerId, validated.iv, rowId);
    if (verdict === DM_V2_IV_REPLAY) {
        const err = new Error(
            'Dropped as a replay: this iv already arrived on a different message.'
        );
        err.code = 'DM_V2_REPLAY';
        err.iv = validated.iv;
        throw err;
    }

    const sender = await selectSenderKey(validated, peerId, ownUserId);

    const peerPublicKeys = Number(validated.senderId) === Number(ownUserId)
        ? await Promise.all((await peerKeysToDecryptWith(peerId)).map((k) => importX25519(k.publicKey)))
        : [sender.imported];

    const kind = attachment ? 'meta' : 'text';
    let failure = null;

    for (const peerPublicKey of peerPublicKeys) {
        const key = await deriveDmV2Key(
            validated.senderId,
            validated.recipientId,
            getCurrentIdentity().privateKey,
            peerPublicKey
        );

        try {
            const opened = attachment
                ? await decryptDmAttachmentV3({
                    envelope: payload,
                    senderKeyFp: base64ToBytes(sender.fingerprint),
                    key,
                    replyToId
                })
                : await decryptDmV3({
                    envelope: payload,
                    senderKeyFp: base64ToBytes(sender.fingerprint),
                    key,
                    replyToId
                });

            checkDmV3Revision(
                peerId, kind, validated.senderFp, opened.msgIdBytes, opened.revision, verdict === DM_V2_IV_SAME_ROW,
            );

            if (attachment && expectedMsgIdBytes && !v3MsgIdEqual(opened.msgIdBytes, expectedMsgIdBytes)) {
                const err = new Error('Caption and attachment metadata belong to different messages.');
                err.code = 'DM_V3_BINDING_MISMATCH';
                throw err;
            }

            recordDmV3Revision(peerId, kind, validated.senderFp, opened.msgIdBytes, opened.revision);

            return {
                plaintext: opened.plaintext,
                msgId: null,
                msgIdBytes: opened.msgIdBytes,
                revision: opened.revision,
                replay: verdict,
                version: DM_V3_VERSION,
            };
        } catch (e) {
            if (e?.code === 'DM_V3_STALE_REVISION' || e?.code === 'DM_V3_BINDING_MISMATCH') throw e;
            failure = e;
        }
    }

    throw failure ?? new Error('No usable peer key for this message');
}

/**
 * Open a received v2 envelope.
 *
 * Order matters and follows doc 4.3: the msgId replay check happens BEFORE any
 * key is derived. Everything after that is the ordinary try-the-key path.
 *
 * @param {object} o
 * @param {object} o.payload the envelope as received
 * @param {number} o.peerId
 * @param {number} o.ownUserId
 * @param {number} [o.replyToId] the STORED row's reply_to_id, 0 when absent
 * @param {number} [o.rowId] the stored row's id, for replay accounting
 * @returns {Promise<{plaintext: string, msgId: string, replay: string}>}
 */
async function openDmV2Payload({ payload, peerId, ownUserId, replyToId = 0, rowId = null, attachment = false, expectedMsgIdBytes = null } = {}) {
    if (envelopeVersion(payload) === DM_V3_VERSION) {
        return openDmV3Payload({ payload, peerId, ownUserId, replyToId, rowId, attachment, expectedMsgIdBytes });
    }
    const validated = validateDmV2Envelope(payload);

    // 1. replay check, before any key derivation. The key is the AAD-bound iv,
    //    not the msgId: the server controls msgId (it is not in the AAD) and can
    //    swap it freely, while changing the iv breaks decryption outright.
    const verdict = classifyDmV2Iv(peerId, validated.iv, rowId);
    if (verdict === DM_V2_IV_REPLAY) {
        const err = new Error(
            'Dropped as a replay: this iv already arrived on a different message.'
        );
        err.code = 'DM_V2_REPLAY';
        err.iv = validated.iv;
        throw err;
    }

    // 2. pick the sender key whose fingerprint the envelope names.
    const sender = await selectSenderKey(validated, peerId, ownUserId);

    // 3. derive the directional key for THIS direction and open it. A peer's row
    //    names its key, so there is one candidate. Our OWN row was sealed to the
    //    peer's key at the time and the envelope does not say which that was, so
    //    every key in the pin is tried. Never the server's answer: it could then
    //    forge a row that opens as something we sent.
    const peerPublicKeys = Number(validated.senderId) === Number(ownUserId)
        ? await Promise.all((await peerKeysToDecryptWith(peerId)).map((k) => importX25519(k.publicKey)))
        : [sender.imported];

    let failure = null;

    for (const peerPublicKey of peerPublicKeys) {
        const key = await deriveDmV2Key(
            validated.senderId,
            validated.recipientId,
            getCurrentIdentity().privateKey,
            peerPublicKey
        );

        // decryptDmV2() re-validates and expects the WIRE shape
        // ({encryption:{...}, senderId, recipientId}). `validated` is the
        // NORMALISED shape validateDmV2Envelope RETURNS, which is FLAT
        // ({version, iv, ciphertext, senderFp, msgId, senderId, recipientId}) and has
        // no `encryption` key - so passing it back in made the second validation
        // throw "Missing encryption payload" and EVERY real v2 decrypt failed.
        // Hand decryptDmV2 the ORIGINAL envelope and let it do its own check.
        // STEP 2A.2: same key, same replay check, same sender-key selection - the
        // ONLY difference is the AAD label, so a meta envelope cannot be opened as
        // text and a text envelope cannot be opened as a meta. Two branches rather
        // than a picked function reference on purpose: the text call below stays
        // byte-identical, which is what tests/dm-v2-seam.test.mjs pins (it greps
        // this call to prove the ORIGINAL envelope is passed, not the flat one).
        try {
            if (attachment) {
                const plaintext = await decryptDmAttachmentV2({
                    envelope: payload,
                    senderKeyFp: base64ToBytes(sender.fingerprint),
                    key,
                    replyToId
                });
                return { plaintext, msgId: validated.msgId, replay: verdict };
            }

            const plaintext = await decryptDmV2({
                envelope: payload,
                senderKeyFp: base64ToBytes(sender.fingerprint),
                key,
                replyToId
            });

            return { plaintext, msgId: validated.msgId, replay: verdict };
        } catch (e) {
            failure = e;
        }
    }

    throw failure ?? new Error('No usable peer key for this message');
}

/** Open a received v2 TEXT envelope (docs 4.3). Unchanged entry point. */
export async function openDmV2Envelope(options = {}) {
    return openDmV2Payload(options);
}

/**
 * Open a received v2 ATTACHMENT META envelope (STEP 2A).
 *
 * Identical to openDmV2Envelope except the AAD is built under 'dm-att-v2', so a
 * file's metadata can never be replayed as a message.
 */
export async function openDmV2AttachmentEnvelope(options = {}) {
    return openDmV2Payload({ ...options, attachment: true });
}

/* =========================================================
 * Introspection helpers used by the UI and the tests
 * ========================================================= */

export function envelopeVersion(payload) {
    const v = Number(payload?.encryption?.version);
    return Number.isInteger(v) ? v : null;
}

export function isDmV2Envelope(payload) {
    return envelopeVersion(payload) === DM_V2_VERSION;
}

export function isDmV3Envelope(payload) {
    return envelopeVersion(payload) === DM_V3_VERSION;
}
