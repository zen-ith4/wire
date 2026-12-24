// ============================================================
// Peer identity-key availability (roadmap R0.2, F-001)
// ============================================================
//
// A registered account only gets an identity_keys row when its owner
// first signs in and the client creates the identity. Until then
// GET /api/me/identity-key/:userId answers 404 "Identity key not
// found", and every encryption gate for that peer fails with
// PEER_KEY_UNAVAILABLE. The DM used to surface that as the generic
// "Send failed — Retry" row, which tells the sender nothing about why
// their words vanished.
//
// This module answers one question the DM thread needs: does this peer
// have an identity key AS FAR AS THIS SESSION KNOWS?
//
//   - 'ok'      the key endpoint served a key
//   - 'no-key'  the endpoint answered 404 (peer never signed in)
//   - 'checking' a lookup is in flight (another open is running)
//   - absent    not looked up / a transient failure — retry next time
//
// Only a definitive 404 is cached. A network error or a 5xx is NOT
// evidence of a missing key, so it leaves the entry absent and the next
// open retries. The cache is per session on purpose: a peer who signs
// in mid-session gets a fresh lookup on the next conversation open
// (there is no "user signed in" socket event to invalidate on), and a
// page reload starts clean.
//
// The send path does NOT consult this cache: the encryption gate runs
// the real pin check on every send (see crypto/keys/peer-key-gate.js).
// A cache hit here only drives the explanatory banner; a cache miss
// never blocks or fakes a send.

import { t } from '../core/i18n.js';
import { getPeerPublicKeyBase64 } from '../crypto/keys/peer-keys.js';

const statusByPeer = new Map();

/**
 * Look up (or reuse) whether the peer has an identity key.
 *
 * @param {number|string} peerId
 * @returns {Promise<'ok'|'no-key'|'checking'|'unknown'>}
 *   'checking' means another concurrent lookup is in flight; the
 *   caller should wait on that one rather than start a second.
 */
export async function ensurePeerKeyKnown(peerId) {
  const id = Number(peerId);
  if (!Number.isInteger(id) || id <= 0) return 'unknown';

  const cached = statusByPeer.get(id);
  if (cached === 'ok' || cached === 'no-key') return cached;
  if (cached === 'checking') return 'checking';

  statusByPeer.set(id, 'checking');

  try {
    await getPeerPublicKeyBase64(id);
    statusByPeer.set(id, 'ok');
    return 'ok';
  } catch (error) {
    // A definitive "no such identity key" from THIS endpoint is the
    // only 404 this module may read as no-key. Both checks carry the
    // same fact: err.status is attached by core/api.js, and the server
    // message is the fallback for any client that reached a build
    // without it.
    const missingKey =
      error?.status === 404 ||
      /Identity key not found/.test(error?.message || '');

    if (missingKey) {
      statusByPeer.set(id, 'no-key');
      return 'no-key';
    }

    // Transient: drop the marker so the next open retries.
    statusByPeer.delete(id);
    return 'unknown';
  }
}

/** Test hook: forget every cached peer status (session is over). */
export function resetPeerKeyStatusCache() {
  statusByPeer.clear();
}

// The catalog sentence carries the name slot; the sentence is split
// around it so the username lands in its own <bdi dir="auto"> node
// instead of being spliced into one text run (R5.4 bidi isolation).
// Form feed is a control character no catalog value can contain, so
// the split is unambiguous; anything unexpected falls back to one
// whole sentence with the name appended (still textContent-only).
const NAME_SLOT = '\u2418';

/**
 * Paint the "hasn't signed in yet" banner into the thread's banner
 * slot. The peer name is user-controlled and this module must never
 * build markup from it: everything goes in through textContent and a
 * single <bdi> element (the dm-key-trust banner is held to the same
 * rule, tests/peer-trust-xss.test.mjs).
 *
 * @param {HTMLElement|null} host an element with role="alert"
 * @param {string} name the peer's username (plain text)
 */
export function renderNoKeyBanner(host, name) {
  if (!host) return;

  const sentence = t('chat.dm.no_key_banner', { name: NAME_SLOT });
  const parts = sentence.split(NAME_SLOT);

  host.textContent = '';
  host.hidden = false;

  if (parts.length === 2) {
    host.append(document.createTextNode(parts[0]));
    const slot = document.createElement('bdi');
    slot.dir = 'auto';
    slot.textContent = String(name || '');
    host.append(slot);
    host.append(document.createTextNode(parts[1]));
  } else {
    // Unexpected slot count: show the sentence with the name filling
    // every slot occurrence, still without markup.
    host.textContent = sentence.replaceAll(NAME_SLOT, String(name || ''));
  }
}

/** Hide and empty the banner slot (a fresh open starts hidden). */
export function clearNoKeyBanner(host) {
  if (!host) return;
  host.textContent = '';
  host.hidden = true;
}