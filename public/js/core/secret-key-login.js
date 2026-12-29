// public/js/core/secret-key-login.js
//
// ROADMAP 13.3b: the Secret Key login surface (web + bundled Electron).
//
// This module owns the login-form field behaviour, local parsing, the
// session-only "was a real Secret Key used?" marker and the bundled-only
// saved-key IPC calls. It deliberately does NOT send anything to the server:
// auth.js keeps the slot in memory and passes it to the existing 13.2a/13.2b
// credentials, identity and verification paths. The server wire format and
// schema are unchanged.
//
// Copy: docs/SECRET_KEY_DESIGN.md §11.3 / §11.5. The parser and the
// "WSK1-..." format live in crypto/secret-key.js; this module only formats
// and parses locally, never logs key material and never persists it on the
// web. Bundled mode stores the canonical text through the 13.3a
// electronAPI store/clear methods only after a complete login succeeded.
//
// Pure top-level: no window/document access at import time, so Node tests and
// auth.js's import-graph test can load it without a DOM. DOM access happens
// only inside createLoginSecretKeyController().

import {
    parseSecretKey,
    formatSecretKey,
    generateSecretKey,
    SECRET_KEY_SLOT_BYTES
} from '../crypto/secret-key.js';

/* =========================================================
 * Copy (docs/SECRET_KEY_DESIGN.md §11.3 / §11.5)
 * ========================================================= */

export const LOGIN_SECRET_KEY_LABEL = 'Secret Key (optional)';
export const LOGIN_SECRET_KEY_PLACEHOLDER = 'WSK1-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XX';
export const LOGIN_SECRET_KEY_HINT = 'Only enter a Secret Key if you turned one on for this account.';
export const WEB_SECRET_KEY_WARNING = 'This page is supplied by the server, so the server can see the Secret Key you type here. It protects your account data in a database dump; it does not protect you from a malicious server.';
export const WEB_SECRET_KEY_NEVER_STORE = 'This browser never stores your Secret Key. You must type it at every sign-in.';
export const SAVED_SECRET_KEY_INDICATOR = 'Using the Secret Key saved for this username on this device';
export const USE_DIFFERENT_SECRET_KEY = 'Use a different Secret Key';
export const FORGET_SAVED_SECRET_KEY = 'Forget saved Secret Key';
export const SIGN_IN_WITHOUT_SAVED_SECRET_KEY = 'Sign in without the saved Secret Key';
export const CLEAR_SAVED_SECRET_KEY_NOTE = 'This removes the saved Secret Key for this username from this device.';
export const NOTHING_SAVED_NOTE = 'Nothing is saved for this username on this device.';
export const CLEAR_SAVED_KEY_FAILED_NOTE = 'We could not remove the saved Secret Key for this username from this device. Try again.';
export const SAVED_KEY_UNREADABLE_ERROR = 'The saved Secret Key could not be read. Enter your Secret Key again.';
export const STALE_USERNAME_ERROR = 'The username changed. Please try again.';

/* =========================================================
 * Local parsing / zeroing
 * ========================================================= */

/**
 * Parse the login form's Secret Key field locally, before any network call.
 * Empty input is the zero slot (no Secret Key); a valid WSK1 key is the real
 * 16-byte slot; anything else is a local error and must not reach the server.
 *
 * Caller owns `slot` and must zero it with zeroSecretKeySlot() when done.
 */
export function parseLoginSecretKey(raw) {
    const text = typeof raw === 'string' ? raw.trim() : '';

    if (!text) {
        return {
            slot: new Uint8Array(SECRET_KEY_SLOT_BYTES),
            usedRealKey: false,
            error: null
        };
    }

    try {
        const slot = parseSecretKey(text);
        return {
            slot,
            usedRealKey: true,
            error: null
        };
    } catch (error) {
        return {
            slot: null,
            usedRealKey: false,
            error: error?.message ||
                'That does not look like a Secret Key. Check it for typos and try again.'
        };
    }
}

/** Zero a Secret Key slot (safe on null/undefined). */
export function zeroSecretKeySlot(slot) {
    if (slot && typeof slot.fill === 'function') {
        try {
            slot.fill(0);
        } catch {
            // A locked/foreign buffer is left alone; callers drop their ref.
        }
    }
}

/* =========================================================
 * Session-only marker: was a real Secret Key used for the session?
 *
 * Tri-state: 'unknown' on page load / after logout / after a server switch,
 * 'used' when a real key was used, 'not-used' when the login explicitly used
 * the zero slot. This is memory only, never written to web storage.
 * ========================================================= */

const SESSION_UNKNOWN = 'unknown';
const SESSION_USED = 'used';
const SESSION_NOT_USED = 'not-used';

let sessionState = SESSION_UNKNOWN;

export function setSessionSecretKeyUsed(used) {
    sessionState = used === true ? SESSION_USED : SESSION_NOT_USED;
}

export function getSessionSecretKeyState() {
    return sessionState;
}

/** True only when a real Secret Key was used in this session. */
export function sessionUsedRealSecretKey() {
    return sessionState === SESSION_USED;
}

/** True when the login explicitly used the zero slot. */
export function sessionUsedZeroSecretKey() {
    return sessionState === SESSION_NOT_USED;
}

export function resetSessionSecretKeyState() {
    sessionState = SESSION_UNKNOWN;
}

/* =========================================================
 * Bundled-only saved Secret Key storage helpers
 *
 * Only these helpers may call electronAPI.storeSecretKey / getSecretKey /
 * clearSecretKey in public/. The main process independently refuses callers
 * that are not the bundled top frame, so a server-loaded page that somehow
 * supplies window.electronAPI gets no protected storage.
 * ========================================================= */

function resolveElectronAPI(electronAPI) {
    if (electronAPI !== undefined) return electronAPI;
    if (typeof window !== 'undefined' && window.electronAPI) {
        return window.electronAPI;
    }
    return null;
}

function normalizeUsername(username) {
    return String(username == null ? '' : username).trim().toLowerCase();
}

function isElectronStorageAPI(api) {
    return Boolean(api && api.isElectron === true);
}

/**
 * Read the saved key for an origin + username. Returns the canonical key text
 * or null. Never throws; a malformed record is treated as no record.
 */
export async function getSavedSecretKeyText({
    electronAPI,
    origin,
    username
} = {}) {
    const api = resolveElectronAPI(electronAPI);

    if (
        !isElectronStorageAPI(api) ||
        typeof api.getSecretKey !== 'function' ||
        !normalizeUsername(username)
    ) {
        return null;
    }

    try {
        const record = await api.getSecretKey(origin, username);

        if (typeof record === 'string') return record;
        if (record && typeof record.secretKey === 'string') {
            return record.secretKey;
        }
        return null;
    } catch {
        return null;
    }
}

/**
 * Store the canonical Secret Key text for an origin + username. Returns true
 * only when the main process confirmed the write. Never throws and never logs
 * the key.
 */
export async function storeSavedSecretKey({
    electronAPI,
    origin,
    username,
    slot
} = {}) {
    const api = resolveElectronAPI(electronAPI);

    if (
        !isElectronStorageAPI(api) ||
        typeof api.storeSecretKey !== 'function' ||
        !normalizeUsername(username) ||
        !(slot instanceof Uint8Array) ||
        slot.length !== SECRET_KEY_SLOT_BYTES
    ) {
        return false;
    }

    try {
        const text = formatSecretKey(slot);
        const result = await api.storeSecretKey(origin, username, text);
        return result === true || result?.success === true;
    } catch {
        return false;
    }
}

/**
 * Remove the saved key for an origin + username. Returns true only when the
 * main process confirmed it (including "no record existed"). Never throws.
 */
export async function clearSavedSecretKey({
    electronAPI,
    origin,
    username
} = {}) {
    const api = resolveElectronAPI(electronAPI);

    if (
        !isElectronStorageAPI(api) ||
        typeof api.clearSecretKey !== 'function' ||
        !normalizeUsername(username)
    ) {
        return false;
    }

    try {
        const result = await api.clearSecretKey(origin, username);
        return result === true || result?.success === true;
    } catch {
        return false;
    }
}

/**
 * Final step after the WHOLE login succeeded (including 2FA / email
 * verification and identity initialization). Stores a typed key only in
 * bundled mode for the successful username, records the session marker and
 * zeroes the slot. A saved key is not written again. Never throws.
 */
export async function finalizeLoginSecretKey({
    electronApp = false,
    electronAPI = undefined,
    origin,
    username,
    slot = null,
    usedRealKey = false,
    fromSaved = false
} = {}) {
    let stored = false;

    try {
        if (
            electronApp === true &&
            usedRealKey === true &&
            fromSaved !== true &&
            slot instanceof Uint8Array
        ) {
            stored = await storeSavedSecretKey({
                electronAPI,
                origin,
                username,
                slot
            });
        }
    } catch {
        stored = false;
    } finally {
        setSessionSecretKeyUsed(usedRealKey === true);
        zeroSecretKeySlot(slot);
    }

    return stored;
}

/* =========================================================
 * Forced new Secret Key on recovery (ROADMAP 13.3d, §11.4)
 *
 * The recovery screen shows a freshly generated key and requires the user
 * to re-type three randomly chosen groups before the retry `/complete` may
 * be sent. These helpers keep the format/check logic in the allowlisted
 * Secret Key caller module; auth.js only renders the screen and passes the
 * slot to prepareRecoveryLogin()/initializeIdentity().
 * ========================================================= */

const SECRET_KEY_DISPLAY_RE =
    /^WSK1(?:-[0-9A-HJKMNP-TV-Z]{4}){7}-[0-9A-HJKMNP-TV-Z]{2}$/;
const SECRET_KEY_CHECK_GROUP_COUNT = 3;

function secretKeyGroups(keyText) {
    const text = typeof keyText === 'string' ? keyText.trim().toUpperCase() : '';
    if (!SECRET_KEY_DISPLAY_RE.test(text)) return null;
    return text.split('-').slice(1);
}

function normalizeCheckValue(value) {
    return String(value == null ? '' : value)
        .replace(/[- \t\n\r\f\v]/g, '')
        .replace(/[a-z]/g, (c) => c.toUpperCase());
}

function randomBelow(bound) {
    if (typeof crypto === 'undefined' || typeof crypto.getRandomValues !== 'function') {
        throw new Error('Secure random is unavailable');
    }
    const limit = 256 - (256 % bound);
    const bytes = new Uint8Array(1);
    for (;;) {
        crypto.getRandomValues(bytes);
        if (bytes[0] < limit) return bytes[0] % bound;
    }
}

/**
 * Allocate a fresh 16-byte Secret Key slot for the forced recovery screen.
 * The caller owns the returned buffer and must zero it. Never returns the
 * all-zero "no Secret Key" slot.
 */
export function generateNewSecretKeySlot() {
    return generateSecretKey();
}

/**
 * Canonical display text for a 16-byte Secret Key slot. Throws for a
 * malformed or all-zero slot.
 */
export function formatSecretKeySlotText(slot) {
    return formatSecretKey(slot);
}

/**
 * Pick three distinct groups to re-type. Group numbers are 1-based over the
 * eight payload groups after the WSK1 prefix (Group 1 is the first four
 * characters after WSK1; Group 8 is the final two characters).
 */
export function pickSecretKeyCheckGroups(keyText) {
    const groups = secretKeyGroups(keyText);
    if (!groups) return [];

    const chosen = [];
    while (chosen.length < SECRET_KEY_CHECK_GROUP_COUNT) {
        const index = randomBelow(groups.length);
        if (!chosen.includes(index)) chosen.push(index);
    }
    chosen.sort((a, b) => a - b);

    return chosen.map((index) => ({
        index,
        label: `Group ${index + 1}`,
        length: groups[index].length
    }));
}

/**
 * Verify all three re-typed groups. Returns false unless every selected group
 * is present exactly once and matches after the same loose normalisation the
 * Secret Key parser uses (spaces, dashes and lower-case are fine).
 */
export function verifySecretKeyCheckGroups(keyText, selections) {
    const groups = secretKeyGroups(keyText);

    if (
        !groups ||
        !Array.isArray(selections) ||
        selections.length !== SECRET_KEY_CHECK_GROUP_COUNT
    ) {
        return false;
    }

    const seen = new Set();
    for (const selection of selections) {
        if (!selection || typeof selection !== 'object') return false;
        const index = selection.index;
        if (
            !Number.isInteger(index) ||
            index < 0 ||
            index >= groups.length ||
            seen.has(index)
        ) {
            return false;
        }
        seen.add(index);
        if (normalizeCheckValue(selection.value) !== groups[index]) {
            return false;
        }
    }

    return true;
}

/**
 * Final step after the forced retry `/complete` succeeded: record the
 * session marker and, in bundled mode only, store the new Secret Key slot for
 * the successful username. On a store refusal, clear the old record for that
 * username (recovery success spent the old key), with one bounded retry for
 * a transient IPC failure. Never calls electronAPI on web, never throws,
 * never logs key material and does NOT zero `slot` — the caller still passes
 * it to initializeIdentity() and zeroes it afterwards.
 */
export async function finalizeRecoverySecretKey({
    electronApp = false,
    electronAPI = undefined,
    origin,
    username,
    slot = null
} = {}) {
    let stored = false;
    let cleared = false;

    try {
        if (
            electronApp === true &&
            normalizeUsername(username) &&
            typeof origin === 'string' &&
            origin.length > 0
        ) {
            const validSlot =
                slot instanceof Uint8Array &&
                slot.length === SECRET_KEY_SLOT_BYTES;

            if (validSlot) {
                try {
                    stored = await storeSavedSecretKey({
                        electronAPI,
                        origin,
                        username,
                        slot
                    });
                } catch {
                    stored = false;
                }
            }

            if (!stored) {
                try {
                    cleared = await clearSavedSecretKey({
                        electronAPI,
                        origin,
                        username
                    });
                    if (!cleared) {
                        cleared = await clearSavedSecretKey({
                            electronAPI,
                            origin,
                            username
                        });
                    }
                } catch {
                    cleared = false;
                }
            }
        }
    } finally {
        setSessionSecretKeyUsed(true);
    }

    return { stored, cleared, web: electronApp !== true };
}

/* =========================================================
 * Controller for the login card
 * ========================================================= */

/**
 * Wire the optional Secret Key field on the login card.
 *
 * - Web (`electronApp` false): renders the visible server-can-see warning and
 *   the never-stores label, never calls electronAPI.
 * - Bundled (`electronApp` true): loads the saved record once a username is
 *   known, shows the indicator / choices, ignores stale reads, and clears the
 *   record only on explicit user action.
 *
 * All new text is set through textContent / DOM properties; this module never
 * builds HTML and never writes key material into the DOM.
 */
export function createLoginSecretKeyController({
    electronApp = false,
    electronAPI = undefined,
    origin = '',
    usernameInput = null,
    secretKeyInput = null,
    onSignInWithoutSaved = null,
    onForgetSaved = null,
    onUsernameChanged = null
} = {}) {
    const doc = typeof document !== 'undefined' ? document : null;

    if (!doc || !usernameInput || !secretKeyInput) {
        return createNoopController();
    }

    /*
     * The three inline actions are role=button spans rather than <button>
     * elements so the form's submit <button> stays the first button in the
     * login form. Keep keyboard activation equivalent.
     */
    const activateOnKeyboard = (element) => {
        if (!element) return;
        element.addEventListener('keydown', (event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            element.click();
        });
    };

    const byId = (id) => {
        try {
            return doc.getElementById(id) || null;
        } catch {
            return null;
        }
    };

    const labelEl = byId('auth-secret-key-label');
    const hintEl = byId('auth-secret-key-hint');
    const webBox = byId('auth-secret-key-web');
    const warningEl = byId('auth-secret-key-warning');
    const neverStoreEl = byId('auth-secret-key-never-store');
    const savedBox = byId('auth-secret-key-saved');
    const savedIndicatorEl = byId('auth-secret-key-saved-indicator');
    const differentButton = byId('auth-secret-key-different');
    const forgetButton = byId('auth-secret-key-forget');
    const failedBox = byId('auth-secret-key-failed');
    const withoutButton = byId('auth-secret-key-without');
    const withoutNoteEl = byId('auth-secret-key-without-note');
    const emptyNote = byId('auth-secret-key-empty');

    const bundled = electronApp === true;
    const api = resolveElectronAPI(electronAPI);

    let savedKeyText = null;
    let loadedFor = null;
    let pendingLoad = null;
    let requestSeq = 0;
    let lastAttemptFromSaved = false;
    let actionInFlight = false;

    /* ---- static copy via DOM APIs (never HTML) ---- */
    if (labelEl) labelEl.textContent = LOGIN_SECRET_KEY_LABEL;
    if (hintEl) hintEl.textContent = LOGIN_SECRET_KEY_HINT;
    if (secretKeyInput) {
        secretKeyInput.placeholder = LOGIN_SECRET_KEY_PLACEHOLDER;
        secretKeyInput.setAttribute(
            'aria-describedby',
            bundled
                ? 'auth-secret-key-hint'
                : 'auth-secret-key-hint auth-secret-key-warning auth-secret-key-never-store'
        );
    }

    if (webBox) {
        webBox.hidden = bundled;
        if (!bundled) {
            if (warningEl) warningEl.textContent = WEB_SECRET_KEY_WARNING;
            if (neverStoreEl) neverStoreEl.textContent = WEB_SECRET_KEY_NEVER_STORE;
        }
    }

    if (savedIndicatorEl) {
        savedIndicatorEl.textContent = SAVED_SECRET_KEY_INDICATOR;
    }
    if (differentButton) {
        differentButton.textContent = USE_DIFFERENT_SECRET_KEY;
    }
    if (forgetButton) {
        forgetButton.textContent = FORGET_SAVED_SECRET_KEY;
    }
    if (withoutButton) {
        withoutButton.textContent = SIGN_IN_WITHOUT_SAVED_SECRET_KEY;
    }
    if (withoutNoteEl) {
        withoutNoteEl.textContent = CLEAR_SAVED_SECRET_KEY_NOTE;
    }

    /* ---- visibility helpers ---- */
    function hideSavedArea() {
        if (savedBox) savedBox.hidden = true;
    }

    function hideFailureArea() {
        if (failedBox) failedBox.hidden = true;
    }

    function hideEmptyNote() {
        if (emptyNote) emptyNote.hidden = true;
    }

    function showSavedArea() {
        hideEmptyNote();
        if (savedBox) savedBox.hidden = false;
    }

    function showNothingSaved() {
        hideSavedArea();
        hideFailureArea();
        if (emptyNote) {
            emptyNote.textContent = NOTHING_SAVED_NOTE;
            emptyNote.hidden = false;
        }
    }

    function showClearFailed() {
        hideSavedArea();
        if (emptyNote) {
            emptyNote.textContent = CLEAR_SAVED_KEY_FAILED_NOTE;
            emptyNote.hidden = false;
        }
    }

    function clearTransientUI() {
        hideSavedArea();
        hideFailureArea();
        hideEmptyNote();
    }

    function currentNormalizedUsername() {
        return normalizeUsername(usernameInput.value || '');
    }

    function isCurrentUsername(normalized) {
        if (!normalized) return false;
        if (currentNormalizedUsername() !== normalized) return false;
        try {
            return usernameInput.isConnected !== false;
        } catch {
            return true;
        }
    }

    /**
     * Refresh the saved/empty hint after the user types or clears the field.
     * A non-empty typed key overrides the saved record, so the saved
     * indicator is hidden until the field is cleared again.
     */
    function refreshHintForField() {
        const typed = String(secretKeyInput.value || '').trim();

        if (typed) {
            hideSavedArea();
            hideEmptyNote();
            hideFailureArea();
            return;
        }

        if (!bundled) return;

        const normalized = currentNormalizedUsername();

        if (!normalized) {
            clearTransientUI();
            return;
        }

        if (loadedFor === normalized && savedKeyText) {
            showSavedArea();
        } else if (loadedFor === normalized && !savedKeyText) {
            showNothingSaved();
        }
    }

    /* ---- saved record loading (bundled only) ---- */
    function loadSavedForUsername(rawUsername) {
        const normalized = normalizeUsername(rawUsername);

        if (!bundled || !normalized) return Promise.resolve(null);

        const seq = ++requestSeq;

        const promise = (async () => {
            const text = await getSavedSecretKeyText({
                electronAPI: api,
                origin,
                username: rawUsername
            });

            /* Late read for a previous username / old sequence: ignore it. */
            if (seq !== requestSeq || !isCurrentUsername(normalized)) {
                return null;
            }

            let validText = null;
            if (typeof text === 'string' && text.trim()) {
                try {
                    const probe = parseSecretKey(text.trim());
                    zeroSecretKeySlot(probe);
                    validText = text.trim();
                } catch {
                    validText = null;
                }
            }

            if (seq !== requestSeq || !isCurrentUsername(normalized)) {
                return null;
            }

            savedKeyText = validText;
            loadedFor = normalized;
            pendingLoad = null;

            if (!String(secretKeyInput.value || '').trim()) {
                if (validText) {
                    showSavedArea();
                } else {
                    showNothingSaved();
                }
            }

            return validText;
        })();

        pendingLoad = { username: normalized, seq, promise };

        return promise.finally(() => {
            if (pendingLoad && pendingLoad.seq === seq) {
                pendingLoad = null;
            }
        });
    }

    function handleUsernameChange() {
        requestSeq++;
        pendingLoad = null;
        savedKeyText = null;
        loadedFor = null;
        lastAttemptFromSaved = false;

        clearTransientUI();

        if (typeof onUsernameChanged === 'function') {
            try {
                onUsernameChanged();
            } catch {
                // A caller callback must not break the field.
            }
        }

        const normalized = currentNormalizedUsername();
        if (bundled && normalized) {
            loadSavedForUsername(usernameInput.value);
        }
    }

    function handleTypedInput() {
        refreshHintForField();
    }

    /* ---- user actions ---- */
    async function clearForCurrentUsername() {
        const rawUsername = usernameInput.value || '';
        const normalized = normalizeUsername(rawUsername);

        if (!bundled || !normalized) return false;

        const ok = await clearSavedSecretKey({
            electronAPI: api,
            origin,
            username: rawUsername
        });

        if (!ok) {
            showClearFailed();
            return false;
        }

        requestSeq++;
        pendingLoad = null;
        savedKeyText = null;
        loadedFor = normalized;
        hideFailureArea();
        showNothingSaved();

        return true;
    }

    if (bundled) {
        usernameInput.addEventListener('input', handleUsernameChange);
        usernameInput.addEventListener('change', handleUsernameChange);
        secretKeyInput.addEventListener('input', handleTypedInput);

        if (differentButton) {
            activateOnKeyboard(differentButton);
            differentButton.addEventListener('click', () => {
                hideFailureArea();
                try {
                    secretKeyInput.focus();
                    secretKeyInput.select();
                } catch {
                    // Focus is cosmetic.
                }
            });
        }

        if (forgetButton) {
            activateOnKeyboard(forgetButton);
            forgetButton.addEventListener('click', async () => {
                if (actionInFlight) return;
                actionInFlight = true;
                if (forgetButton) forgetButton.disabled = true;
                try {
                    const ok = await clearForCurrentUsername();
                    if (ok && typeof onForgetSaved === 'function') {
                        try {
                            onForgetSaved();
                        } catch {
                            // Callback is best-effort; the record is already gone.
                        }
                    }
                } finally {
                    actionInFlight = false;
                    if (forgetButton) forgetButton.disabled = false;
                }
            });
        }

        if (withoutButton) {
            activateOnKeyboard(withoutButton);
            withoutButton.addEventListener('click', async () => {
                if (actionInFlight) return;
                actionInFlight = true;
                withoutButton.disabled = true;

                try {
                    /*
                     * The note explaining that this removes the saved key is
                     * already visible in the failure area before the click.
                     */
                    const ok = await clearForCurrentUsername();
                    if (!ok) return;

                    if (typeof onSignInWithoutSaved === 'function') {
                        await onSignInWithoutSaved();
                    }
                } finally {
                    actionInFlight = false;
                    if (withoutButton) withoutButton.disabled = false;
                }
            });
        }

        if (currentNormalizedUsername()) {
            loadSavedForUsername(usernameInput.value);
        }
    }

    /* ---- password manager / autofill can change the username without an event ---- */
    function syncUsernameIfChanged() {
        if (!bundled) return;
        const normalized = currentNormalizedUsername();
        if (!normalized) {
            if (loadedFor !== null) handleUsernameChange();
            return;
        }
        if (normalized !== loadedFor) {
            handleUsernameChange();
        }
    }

    /* ---- submit integration ---- */
    async function readForSubmit({ username, ignoreSaved = false } = {}) {
        const rawUsername = typeof username === 'string'
            ? username
            : (usernameInput.value || '');
        const normalized = normalizeUsername(rawUsername);
        const typedRaw = String(secretKeyInput.value || '');
        const typed = typedRaw.trim();

        /* Clear the field as soon as the user submits, even on a local error. */
        secretKeyInput.value = '';

        if (typed) {
            lastAttemptFromSaved = false;
            const parsed = parseLoginSecretKey(typed);
            refreshHintForField();
            return {
                slot: parsed.slot,
                usedRealKey: parsed.usedRealKey,
                fromSaved: false,
                error: parsed.error,
                stale: false
            };
        }

        if (!bundled || ignoreSaved || !normalized) {
            lastAttemptFromSaved = false;
            refreshHintForField();
            return {
                slot: new Uint8Array(SECRET_KEY_SLOT_BYTES),
                usedRealKey: false,
                fromSaved: false,
                error: null,
                stale: false
            };
        }

        /*
         * Bundled mode with an empty field: the saved record for this exact
         * username is the key to use. If a read for this username is already in
         * flight, wait for it; otherwise start one if it has not resolved yet.
         */
        if (pendingLoad && pendingLoad.username === normalized) {
            try {
                await pendingLoad.promise;
            } catch {
                // Treated as "no saved key" below.
            }
        } else if (loadedFor !== normalized) {
            await loadSavedForUsername(rawUsername);
        }

        if (!isCurrentUsername(normalized)) {
            return {
                slot: null,
                usedRealKey: false,
                fromSaved: false,
                error: STALE_USERNAME_ERROR,
                stale: true
            };
        }

        if (loadedFor === normalized && savedKeyText) {
            try {
                const slot = parseSecretKey(savedKeyText);
                lastAttemptFromSaved = true;
                return {
                    slot,
                    usedRealKey: true,
                    fromSaved: true,
                    error: null,
                    stale: false
                };
            } catch {
                savedKeyText = null;
                loadedFor = normalized;
                refreshHintForField();
                return {
                    slot: null,
                    usedRealKey: false,
                    fromSaved: false,
                    error: SAVED_KEY_UNREADABLE_ERROR,
                    stale: false
                };
            }
        }

        lastAttemptFromSaved = false;
        refreshHintForField();
        return {
            slot: new Uint8Array(SECRET_KEY_SLOT_BYTES),
            usedRealKey: false,
            fromSaved: false,
            error: null,
            stale: false
        };
    }

    function markLoginFailed({ usedSavedKey } = {}) {
        const fromSaved = usedSavedKey === undefined
            ? lastAttemptFromSaved
            : usedSavedKey === true;

        if (fromSaved && savedKeyText) {
            if (savedBox) savedBox.hidden = false;
            if (failedBox) failedBox.hidden = false;
            hideEmptyNote();
        } else {
            hideFailureArea();
        }
    }

    async function finishLogin({
        slot = null,
        usedRealKey = false,
        fromSaved = false,
        username = ''
    } = {}) {
        const stored = await finalizeLoginSecretKey({
            electronApp: bundled,
            electronAPI: api,
            origin,
            username,
            slot,
            usedRealKey: usedRealKey === true,
            fromSaved: fromSaved === true
        });

        requestSeq++;
        pendingLoad = null;
        savedKeyText = null;
        loadedFor = null;
        lastAttemptFromSaved = false;
        clearTransientUI();

        return { stored };
    }

    function resetForRetry() {
        lastAttemptFromSaved = false;
        hideFailureArea();
    }

    return {
        bundled,
        readForSubmit,
        markLoginFailed,
        finishLogin,
        resetForRetry,
        clearSavedKeyForCurrentUsername: clearForCurrentUsername,
        syncUsernameIfChanged,
        refreshHintForField
    };
}

function createNoopController() {
    return {
        bundled: false,
        async readForSubmit() {
            return {
                slot: new Uint8Array(SECRET_KEY_SLOT_BYTES),
                usedRealKey: false,
                fromSaved: false,
                error: null,
                stale: false
            };
        },
        markLoginFailed() {},
        async finishLogin() {
            return { stored: false };
        },
        resetForRetry() {},
        async clearSavedKeyForCurrentUsername() {
            return false;
        },
        syncUsernameIfChanged() {},
        refreshHintForField() {}
    };
}
