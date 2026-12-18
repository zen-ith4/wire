const KEY_ALGORITHM = {
    name: "X25519",
};

const PRIVATE_KEY_ALGORITHM = {
    name: "X25519",
};

import {
    deriveCredentials,
    KDF_ITERATIONS,
    KDF_NAME,
    IDENTITY_VERSION
} from "./credentials.js";

const KDF_HASH = "SHA-256";
const AES_KEY_LENGTH = 256;
const AES_IV_LENGTH = 12;


function ensureWebCrypto() {
    if (!globalThis.crypto?.subtle) {
        throw new Error("Web Crypto API is not available");
    }
}


function validatePassword(password) {
    if (
        typeof password !== "string" ||
        password.length === 0
    ) {
        throw new Error("Password is required");
    }
}


function arrayBufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer);

    let binary = "";

    for (const byte of bytes) {
        binary += String.fromCharCode(byte);
    }

    return btoa(binary);
}


function base64ToArrayBuffer(base64) {
    if (
        typeof base64 !== "string" ||
        !base64
    ) {
        throw new Error("Invalid Base64 data");
    }

    let binary;

    try {
        binary = atob(base64);
    } catch {
        throw new Error("Invalid Base64 data");
    }

    const bytes =
        new Uint8Array(binary.length);

    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }

    return bytes.buffer;
}


export async function generateIdentityKeyPair() {
    ensureWebCrypto();

    return crypto.subtle.generateKey(
        KEY_ALGORITHM,
        true,
        ["deriveBits"]
    );
}


export async function exportPublicKey(keyPair) {
    ensureWebCrypto();

    if (!keyPair?.publicKey) {
        throw new Error("Invalid identity key pair");
    }

    const raw =
        await crypto.subtle.exportKey(
            "raw",
            keyPair.publicKey
        );

    const bytes =
        new Uint8Array(raw);

    if (bytes.length !== 32) {
        throw new Error(
            "Invalid X25519 public key"
        );
    }

    return arrayBufferToBase64(raw);
}


export async function exportPrivateKey(keyPair) {
    ensureWebCrypto();

    if (!keyPair?.privateKey) {
        throw new Error(
            "Invalid identity key pair"
        );
    }

    return crypto.subtle.exportKey(
        "pkcs8",
        keyPair.privateKey
    );
}


export async function importPrivateKey(pkcs8) {
    ensureWebCrypto();

    if (!(pkcs8 instanceof ArrayBuffer)) {
        throw new Error(
            "Invalid PKCS#8 private key"
        );
    }

    return crypto.subtle.importKey(
        "pkcs8",
        pkcs8,
        PRIVATE_KEY_ALGORITHM,
        false,
        ["deriveBits"]
    );
}


async function importAesGcmKey(
    rawKeyBits,
    extractable
) {
    ensureWebCrypto();

    return crypto.subtle.importKey(
        "raw",
        rawKeyBits,
        {
            name: "AES-GCM",
            length: AES_KEY_LENGTH
        },
        extractable,
        [
            "encrypt",
            "decrypt"
        ]
    );
}


/*
 * Scheme 3 wrapper: the identity is encrypted with the wrapKey that the
 * password (and, when on, the Secret Key slot) derives together with the
 * authKey (credentials.js). The salt and iteration count are the ACCOUNT's
 * (the server enforces that they match users.kdf_salt), so any device
 * re-derives the same wrapKey from the password + slot. The wrapKey is never
 * sent anywhere; the authKey cannot be turned into it.
 */
async function deriveWrapKey(
    password,
    saltB64,
    iterations,
    secretKeyBytes = null
) {
    validatePassword(password);

    const { wrapKeyBytes } =
        await deriveCredentials(
            password,
            saltB64,
            iterations,
            secretKeyBytes
        );

    try {
        return await importAesGcmKey(wrapKeyBytes, false);
    } finally {
        wrapKeyBytes.fill(0);
    }
}


/*
 * Wrap an already-exported PKCS#8 buffer (v3). The password-change, recovery
 * and initial-upload paths use this so the identity never has to be imported
 * as an extractable CryptoKey.
 */
export async function encryptIdentityPkcs8(
    privateKeyBytes,
    password,
    kdf,
    secretKeyBytes = null
) {
    ensureWebCrypto();
    validatePassword(password);

    if (
        !kdf ||
        typeof kdf.salt !== "string" ||
        !Number.isInteger(kdf.iterations)
    ) {
        throw new Error(
            "Account KDF parameters are required"
        );
    }

    const iv =
        crypto.getRandomValues(
            new Uint8Array(AES_IV_LENGTH)
        );

    const encryptionKey =
        await deriveWrapKey(
            password,
            kdf.salt,
            kdf.iterations,
            secretKeyBytes
        );

    const encrypted =
        await crypto.subtle.encrypt(
            {
                name: "AES-GCM",
                iv
            },
            encryptionKey,
            privateKeyBytes
        );

    return {
        encryptedPrivateKey:
            arrayBufferToBase64(encrypted),

        salt:
            kdf.salt,

        iv:
            arrayBufferToBase64(iv),

        kdf:
            KDF_NAME,

        kdfParams: {
            iterations:
                kdf.iterations,

            hash:
                KDF_HASH
        },

        version:
            IDENTITY_VERSION
    };
}


// kdf = { salt, iterations } of the account -> v3 wrapper.
export async function encryptIdentityPrivateKey(
    privateKey,
    password,
    kdf = null,
    secretKeyBytes = null
) {
    ensureWebCrypto();
    validatePassword(password);

    if (!privateKey) {
        throw new Error(
            "Private key is required"
        );
    }

    if (!kdf) {
        throw new Error(
            "Account KDF parameters are required"
        );
    }

    const privateKeyBytes =
        await crypto.subtle.exportKey(
            "pkcs8",
            privateKey
        );

    try {
        return await encryptIdentityPkcs8(
            privateKeyBytes,
            password,
            kdf,
            secretKeyBytes
        );
    } finally {
        new Uint8Array(privateKeyBytes).fill(0);
    }
}


/*
 * Decrypts to the raw PKCS#8 bytes (caller must zero them). Accepts only the
 * scheme-3 wrapper: account salt, PBKDF2 + HKDF mix over the Secret Key slot,
 * wrapKey under Wire-Identity-Wrap-v3.
 */
export async function decryptIdentityPkcs8(
    encryptedPrivateKey,
    password,
    salt,
    iv,
    kdfParams,
    version = IDENTITY_VERSION,
    secretKeyBytes = null
) {
    ensureWebCrypto();
    validatePassword(password);

    if (
        typeof encryptedPrivateKey !== "string" ||
        typeof salt !== "string" ||
        typeof iv !== "string"
    ) {
        throw new Error(
            "Invalid encrypted identity data"
        );
    }

    if (version !== IDENTITY_VERSION) {
        throw new Error(
            "Unsupported identity version"
        );
    }

    const params =
        kdfParams &&
        typeof kdfParams === "object"
            ? kdfParams
            : {};

    const iterations =
        params.iterations;

    const hash =
        params.hash;

    if (
        !Number.isInteger(iterations) ||
        iterations < KDF_ITERATIONS
    ) {
        throw new Error(
            "Invalid PBKDF2 iterations"
        );
    }

    if (hash !== KDF_HASH) {
        throw new Error(
            "Unsupported KDF hash"
        );
    }

    const ivBytes =
        new Uint8Array(
            base64ToArrayBuffer(iv)
        );

    const encryptedBytes =
        base64ToArrayBuffer(
            encryptedPrivateKey
        );

    if (
        ivBytes.length !== AES_IV_LENGTH
    ) {
        throw new Error(
            "Invalid IV length"
        );
    }

    const encryptionKey =
        await deriveWrapKey(
            password,
            salt,
            iterations,
            secretKeyBytes
        );

    try {
        return await crypto.subtle.decrypt(
            {
                name: "AES-GCM",
                iv: ivBytes
            },
            encryptionKey,
            encryptedBytes
        );
    } catch {
        throw new Error(
            "Unable to decrypt identity key"
        );
    }
}


export async function decryptIdentityPrivateKey(
    encryptedPrivateKey,
    password,
    salt,
    iv,
    kdfParams,
    version = IDENTITY_VERSION,
    secretKeyBytes = null
) {
    const decrypted =
        await decryptIdentityPkcs8(
            encryptedPrivateKey,
            password,
            salt,
            iv,
            kdfParams,
            version,
            secretKeyBytes
        );

    try {
        return await importPrivateKey(
            decrypted
        );
    } finally {
        new Uint8Array(decrypted).fill(0);
    }
}


export async function createEncryptedIdentity(
    password,
    kdf = null,
    secretKeyBytes = null
) {
    validatePassword(password);

    const keyPair =
        await generateIdentityKeyPair();

    const publicKey =
        await exportPublicKey(
            keyPair
        );

    const encrypted =
        await encryptIdentityPrivateKey(
            keyPair.privateKey,
            password,
            kdf,
            secretKeyBytes
        );

    return {
        keyPair,
        publicKey,
        ...encrypted
    };
}


// Only the scheme-3 wrapper is a known format.
export function assertKnownIdentityFormat(identity) {
    const v3 =
        identity?.version === IDENTITY_VERSION &&
        identity?.kdf === KDF_NAME;

    if (!v3) {
        throw new Error(
            "Unsupported identity version or KDF"
        );
    }
}


export async function restoreIdentityFromServer(
    identity,
    password,
    secretKeyBytes = null
) {
    if (
        !identity ||
        identity.exists !== true
    ) {
        throw new Error(
            "Identity key does not exist"
        );
    }

    assertKnownIdentityFormat(identity);

    const privateKey =
        await decryptIdentityPrivateKey(
            identity.encryptedPrivateKey,
            password,
            identity.salt,
            identity.iv,
            identity.kdfParams,
            identity.version,
            secretKeyBytes
        );

    return {
        privateKey,
        publicKey:
            identity.publicKey
    };
}


/*
 * =========================================================
 * Auto-unlock support (Electron)
 * =========================================================
 *
 * These two functions exist ONLY to let the Electron shell cache
 * the minimum secret needed to re-unlock the identity on the next
 * launch without asking for the password again. Neither one
 * touches the KDF parameters, the ciphertext format, or the
 * account password:
 *
 * - deriveIdentityUnlockKey() returns the raw wrapKey bytes
 *   (base64) - never the password, never the private key. It is
 *   meaningless without the corresponding encryptedPrivateKey/iv,
 *   which stay server-side.
 *
 * - decryptIdentityPrivateKeyWithDerivedKey() is the mirror of
 *   decryptIdentityPrivateKey(), except it takes an already-
 *   derived key instead of a password, so it can skip PBKDF2
 *   entirely on a cache hit.
 */

export async function deriveIdentityUnlockKey(
    password,
    salt,
    kdfParams,
    version = IDENTITY_VERSION,
    secretKeyBytes = null
) {
    ensureWebCrypto();
    validatePassword(password);

    if (typeof salt !== "string") {
        throw new Error("Invalid salt");
    }

    if (version !== IDENTITY_VERSION) {
        throw new Error("Unsupported identity version");
    }

    const params =
        kdfParams &&
        typeof kdfParams === "object"
            ? kdfParams
            : {};

    if (params.hash !== KDF_HASH) {
        throw new Error("Unsupported KDF hash");
    }

    if (
        !Number.isInteger(params.iterations) ||
        params.iterations < KDF_ITERATIONS
    ) {
        throw new Error("Invalid PBKDF2 iterations");
    }

    const { wrapKeyBytes } =
        await deriveCredentials(
            password,
            salt,
            params.iterations,
            secretKeyBytes
        );

    try {
        return arrayBufferToBase64(wrapKeyBytes);
    } finally {
        wrapKeyBytes.fill(0);
    }
}


export async function decryptIdentityPrivateKeyWithDerivedKey(
    encryptedPrivateKey,
    derivedKeyBase64,
    iv
) {
    ensureWebCrypto();

    if (
        typeof encryptedPrivateKey !== "string" ||
        typeof derivedKeyBase64 !== "string" ||
        typeof iv !== "string"
    ) {
        throw new Error(
            "Invalid encrypted identity data"
        );
    }

    const ivBytes =
        new Uint8Array(
            base64ToArrayBuffer(iv)
        );

    if (ivBytes.length !== AES_IV_LENGTH) {
        throw new Error(
            "Invalid IV length"
        );
    }

    const rawKeyBits =
        base64ToArrayBuffer(
            derivedKeyBase64
        );

    const encryptedBytes =
        base64ToArrayBuffer(
            encryptedPrivateKey
        );

    const encryptionKey =
        await importAesGcmKey(
            rawKeyBits,
            false
        );

    let decrypted;

    try {
        decrypted =
            await crypto.subtle.decrypt(
                {
                    name: "AES-GCM",
                    iv: ivBytes
                },
                encryptionKey,
                encryptedBytes
            );
    } catch {
        // Wrong/stale derived key, tampered ciphertext, or a
        // ciphertext produced under a different salt/password/slot
        // (e.g. the password or Secret Key changed elsewhere since
        // this key was cached) - AES-GCM's auth tag check fails
        // exactly the same way decryptIdentityPrivateKey() does on
        // a wrong password. Callers treat this identically: fall
        // back to prompting for the password.
        throw new Error(
            "Unable to decrypt identity key"
        );
    }

    return importPrivateKey(
        decrypted
    );
}


export {
    arrayBufferToBase64,
    base64ToArrayBuffer
};
