// public/js/crypto/account-kdf.js
//
// Fetches the (non-secret) KDF parameters the browser needs BEFORE it can derive
// anything from the password. Scheme 3 is the only accepted login scheme (ROADMAP
// 13.2a clean break): there is no raw-password path left for a
// hostile server to downgrade the client into. The derivation itself lives in
// credentials.js.

import { api } from '../core/api.js';
import { deriveCredentials, KDF_ITERATIONS } from './credentials.js';

// Client-side policy (the server cannot enforce it: it never sees a password).
export const MIN_PASSWORD_LENGTH = 12;

/* ---------- parameter fetching ---------- */

function check(p) {
    if (!p || p.scheme !== 3 || typeof p.salt !== 'string' || !Number.isInteger(p.iterations)) {
        throw new Error('Invalid KDF parameters from server');
    }
    // The server cannot talk the client into a cheaper KDF (credentials.js
    // enforces the same floor again at derivation time).
    if (p.iterations < KDF_ITERATIONS) {
        throw new Error('Server proposed a KDF weaker than the client minimum');
    }
    return { scheme: 3, salt: p.salt, iterations: p.iterations };
}

/**
 * Before login: unauthenticated. Always returns { scheme: 3, salt, iterations };
 * unknown/inactive names get a fake salt with the same shape.
 */
export async function fetchPublicKdfParams(username) {
    return check(await api(`/api/auth/kdf-params?username=${encodeURIComponent(String(username || '').trim())}`));
}

/** Signed in: the caller's own account parameters ({scheme:3,salt,iterations}). */
export async function fetchOwnKdfParams() {
    return check(await api('/api/me/kdf-params'));
}

/** authKey for a password the user just typed, with their own account salt. */
export async function deriveOwnAuthKey(password, secretKeyBytes = null) {
    const kdf = await fetchOwnKdfParams();

    const { authKey, wrapKeyBytes } = await deriveCredentials(
        password,
        kdf.salt,
        kdf.iterations,
        secretKeyBytes
    );
    wrapKeyBytes.fill(0);
    return authKey;
}
