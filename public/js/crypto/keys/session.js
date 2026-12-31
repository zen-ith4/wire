// public/js/crypto/keys/session.js
//
// The ONLY key cached here is the group KDM wrap key (F2). Its derivation is
// separate from DM envelope v2: dm-v2.js derives the text/attachment envelope
// key directly with deriveDmV2Key() and never reads a cache from this module.
//
// DM envelope v1 (the per-peer AES session key with no AAD) was deleted in
// roadmap step 05. Nothing in this file decrypts or encrypts a DM envelope.

import {
    deriveSessionKeyFromPeer,
    GROUP_KDM_INFO
} from './key-derivation.js';


const kdmKeys = new Map();
const pendingKdmKeys = new Map();


/* =========================================================
 * Validation
 * ========================================================= */

function normalizeUserId(userId) {
    const id = Number(userId);

    if (
        !Number.isInteger(id) ||
        id <= 0
    ) {
        throw new Error(
            'Invalid user ID'
        );
    }

    return id;
}


/* =========================================================
 * Clear (logout / account switch)
 * ========================================================= */

export function clearSessionKeys() {
    kdmKeys.clear();
    pendingKdmKeys.clear();
}

/**
 * Forget every key derived for one peer.
 *
 * The name is historical: DM v1's per-peer session key is gone, but the DM key
 * trust UI still calls this after a pin moves so no cached pairwise key for
 * that peer can be reused. Today the only cached pairwise keys are group KDM
 * wrap keys, which are also keyed by peer, so dropping them here is the same
 * fail-closed forget.
 */
export function removeSessionKey(userId) {
    const id = normalizeUserId(userId);
    deleteKdmKeysForUser(id);
    pendingKdmKeys.delete(id);
}


/* =========================================================
 * Group KDM wrap key (F2)
 * ========================================================= */

function kdmCacheKey(id, publicKey) {
    return `${id}\u0000${publicKey}`;
}

function deleteKdmKeysForUser(id) {
    const prefix = `${id}\u0000`;

    for (const key of kdmKeys.keys()) {
        if (key.startsWith(prefix)) {
            kdmKeys.delete(key);
        }
    }
}

async function importX25519(base64) {
    return crypto.subtle.importKey(
        'raw',
        base64ToBytes(base64),
        { name: 'X25519' },
        false,
        []
    );
}

function base64ToBytes(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

async function createGroupKdmKey(id, resolvedPublicKey = null) {
    const { getCurrentIdentity } = await import('../identity-service.js');
    const identity = getCurrentIdentity();

    if (!identity || !identity.privateKey) {
        throw new Error('Identity is not unlocked');
    }

    // R1: the pin is consulted on EVERY creation round, before any key is
    // derived. The old code fetched the server key and cached the result for
    // the page lifetime, so a substituted key was only a risk at first use and
    // a real peer rotation was invisible until reload.
    //
    // resolveGroupPeerKey() returns the exact bytes it evaluated; we derive
    // from those bytes rather than fetching again (2.8 T). For the sender's own
    // user id it returns the LOCAL identity public key and never asks the
    // server (self-KDM, 2.8 S).
    //
    // The approval gate (groups/group-send-gate.js) resolves every recipient,
    // including self, and passes those EXACT bytes here. Derive from them
    // without a second pin check or fetch: the gate already checked them, and
    // a second fetch could be answered with a different key (TOCTOU). The
    // verification code path passes nothing and still uses the pin gate.
    //
    // Loaded lazily for the same acyclic-graph reason as before: auth.js
    // statically imports this module for clearSessionKeys(), and
    // peer-key-gate.js reaches core/api.js -> core/auth.js. The await is
    // required: no KDM may be derived before the gate has returned the bytes
    // it evaluated.
    let evaluatedPublicKey = resolvedPublicKey;

    if (!evaluatedPublicKey) {
        const { getOwnUserId, resolveGroupPeerKey } = await import('./peer-key-gate.js');
        const ownUserId = await getOwnUserId();
        const evaluated = await resolveGroupPeerKey(
            id,
            ownUserId,
            identity.publicKey
        );
        evaluatedPublicKey = evaluated.publicKey;
    }

    const cacheKey = kdmCacheKey(id, evaluatedPublicKey);
    const existing = kdmKeys.get(cacheKey);

    if (existing) {
        return existing;
    }

    const peerPublicKey = await importX25519(evaluatedPublicKey);
    const key = await deriveSessionKeyFromPeer(
        identity.privateKey,
        peerPublicKey,
        GROUP_KDM_INFO
    );

    kdmKeys.set(cacheKey, key);
    return key;
}

export async function getOrCreateGroupKdmKey(userId, { resolvedPublicKey = null } = {}) {
    const id = normalizeUserId(userId);

    // Gate-attested path: derive from the exact resolved bytes, bypassing both
    // the pin lookup and the per-peer pending map (a pending derivation for an
    // older key must not answer for these bytes).
    if (resolvedPublicKey) {
        return createGroupKdmKey(id, resolvedPublicKey);
    }

    // Deliberately no cache lookup here: the pin check must run even when a
    // derived key is cached. createGroupKdmKey() reuses a derived key only
    // AFTER the current public key has matched the pin, and keys the cache by
    // the public key itself so a rotation cannot be served a stale entry.
    const pending = pendingKdmKeys.get(id);
    if (pending) return pending;

    const creation = createGroupKdmKey(id).finally(() => {
        pendingKdmKeys.delete(id);
    });

    pendingKdmKeys.set(id, creation);
    return creation;
}
