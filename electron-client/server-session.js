'use strict';

/**
 * Server session management for bundled mode (D3).
 *
 * Each server gets its own persistent session partition. The partition name
 * is derived from the normalized server origin using SHA-256. This isolates
 * localStorage, IndexedDB, cookies, and other storage between different servers.
 *
 * Certificate pinning (roadmap 10.2) lives here too: every bundled per-server
 * session gets a `setCertificateVerifyProc` that enforces the store's SPKI pin
 * for that server's host and defers to Chromium's own verification for
 * everything else. The decision itself is in pin-decision.js (pure and unit
 * tested); this file only maps it onto Electron's callback values:
 *
 *   accept  -> callback(0)
 *   reject  -> callback(-2)   (hard failure, no CA fallback)
 *   default -> callback(-3)   (use Chromium's verification result)
 *
 * The session partition is STABLE per server origin (partitionNameForServer),
 * independent of the pin: re-pinning or forgetting a server must never move or
 * abandon localStorage/IndexedDB (peer-trust pins, account KDF parameters,
 * sender keys, tokens). A changed pin is probed on a throwaway non-persistent
 * session, and the app restarts once after the pin is saved so Chromium's
 * certificate-verification cache (unclearable per session) cannot survive the
 * change. See docs/TLS_PINNING_DESIGN.md.
 *
 * The default session NEVER gets a verify proc: default (server-loaded) mode
 * keeps strict, normal CA validation and ignores any stored pin.
 */

const crypto = require('crypto');
const { validateServerEndpoint } = require('./server-endpoint.js');
const { buildCsp } = require('./csp.js');
const { isPermissionAllowed } = require('./security-policy.js');
const {
  ACTION_ACCEPT,
  ACTION_REJECT,
  PIN_SOURCE_MANUAL,
  spkiPinFromCertificatePem,
  decidePin,
} = require('./pin-decision.js');

/**
 * Derive a stable partition name from a normalized server origin.
 *
 * @param {string} serverOrigin - Normalized bare origin (e.g., "https://server.example.com")
 * @returns {string} Partition name like "persist:wire-server:100680ad546ce6a5"
 */
function partitionNameForServer(serverOrigin) {
  const hash = crypto.createHash('sha256').update(serverOrigin).digest('hex').slice(0, 16);
  return `persist:wire-server:${hash}`;
}

/** Prefix for throwaway, non-persistent pin-probe sessions. */
const PIN_PROBE_PARTITION_PREFIX = 'wire-pin-probe:';

/**
 * Random, non-persistent partition name for one certificate-pin probe.
 *
 * There is deliberately no "persist:" prefix: Electron keeps this session in
 * memory only, so probing a candidate pin cannot write cookies/storage/cache
 * to disk and cannot touch the server's real (stable, persistent) partition.
 * A fresh random name per attempt also means one probe can never reuse a
 * Chromium verification decision cached by an earlier probe.
 *
 * @returns {string} e.g. "wire-pin-probe:9f0c…"
 */
function pinProbePartitionName() {
  return PIN_PROBE_PARTITION_PREFIX + crypto.randomBytes(16).toString('hex');
}

/**
 * Create a throwaway session that verifies the server exactly as if
 * `candidatePin` were the saved pin.
 *
 * Used by the connect flow to check a pasted/new fingerprint BEFORE the pin is
 * stored: only a probe that sees the candidate key as the presented SPKI may
 * lead to saving the pin. The probe never runs on the real server session, so
 * a wrong pin leaves the stored pin and the real session's cache untouched.
 *
 * @param {string} serverOrigin
 * @param {string} candidatePin - Validated sha256/<base64> SPKI pin
 * @param {{onVerification?: (info: object) => void}} [opts]
 * @returns {{session: Electron.Session, partition: string, destroy: () => Promise<void>}}
 */
function createPinProbeSession(serverOrigin, candidatePin, opts = {}) {
  if (typeof candidatePin !== 'string' || !candidatePin) {
    throw new Error('a candidate pin is required for a pin probe session');
  }
  const { session } = require('electron');
  const partition = pinProbePartitionName();
  const ses = session.fromPartition(partition);
  const candidateStore = {
    get(origin) {
      if (origin !== serverOrigin) return null;
      return { spki: candidatePin, pinnedAt: null, source: PIN_SOURCE_MANUAL };
    },
  };
  installCertificatePinning(ses, serverOrigin, {
    pinStore: candidateStore,
    onVerification: opts.onVerification || null,
  });
  const destroy = async () => {
    try {
      if (typeof ses.setCertificateVerifyProc === 'function') ses.setCertificateVerifyProc(null);
      if (typeof ses.closeAllConnections === 'function') await ses.closeAllConnections();
      if (typeof ses.clearStorageData === 'function') await ses.clearStorageData();
    } catch {
      // in-memory session is discarded when the process exits; best effort only
    }
  };
  return { session: ses, partition, destroy };
}

/**
 * Configuration registry: partition name -> { serverOrigin, configured }.
 * Prevents double-configuration of the same partition.
 */
const sessionRegistry = new Map();

/** Pinning options per partition, so the proc can be re-installed later. */
const pinningOptionsByPartition = new Map();

function presentedPinOf(certificate) {
  try {
    if (!certificate || typeof certificate.data !== 'string') return '';
    return spkiPinFromCertificatePem(certificate.data);
  } catch {
    return '';
  }
}

/**
 * Install (or re-install) the certificate verify proc on one bundled session.
 *
 * The proc reads the pin store on every verification, so re-pinning takes
 * effect for subsequent handshakes without touching this closure. It is a
 * separate exported function so the "no proc on the default session" invariant
 * is easy to audit and to test.
 *
 * @param {Electron.Session} ses
 * @param {string} serverOrigin
 * @param {{pinStore?: object|null, onVerification?: (info: object) => void}} [opts]
 */
function installCertificatePinning(ses, serverOrigin, { pinStore = null, onVerification = null } = {}) {
  if (!ses || typeof ses.setCertificateVerifyProc !== 'function') {
    throw new Error('session does not support certificate verification');
  }
  ses.setCertificateVerifyProc((request, callback) => {
    const presentedPin = presentedPinOf(request && request.certificate);
    const pinned = pinStore ? pinStore.get(serverOrigin) : null;
    const decision = decidePin({
      hostname: request && request.hostname,
      presentedPin,
      pinnedPin: pinned ? pinned.spki : null,
      serverOrigin,
    });

    if (typeof onVerification === 'function') {
      try {
        onVerification({
          serverOrigin,
          hostname: request && request.hostname,
          presentedPin,
          pinnedPin: pinned ? pinned.spki : null,
          decision,
          verificationResult: request && request.verificationResult,
          errorCode: request && request.errorCode,
        });
      } catch {
        // Observability must never change the security decision.
      }
    }

    if (decision.action === ACTION_ACCEPT) {
      callback(0);
      return;
    }
    if (decision.action === ACTION_REJECT) {
      callback(-2);
      return;
    }
    callback(-3);
  });
  return true;
}

/**
 * Configure a session for a specific server origin.
 * Registers the protocol handler, CSP, permission handlers and (bundled mode)
 * the certificate pinning verify proc on that session.
 *
 * @param {Electron.Session} ses - The session to configure
 * @param {string} serverOrigin - The server origin this session belongs to
 * @param {boolean} isPackaged - Whether the app is packaged
 * @param {{pinStore?: object|null, onVerification?: (info: object) => void, partition?: string}} [opts]
 * @returns {{ serverOrigin: string, configured: boolean, pinningInstalled: boolean }}
 */
function configureServerSession(ses, serverOrigin, isPackaged, opts = {}) {
  const key = opts.partition || partitionNameForServer(serverOrigin);
  const existing = sessionRegistry.get(key);
  if (existing && existing.configured) {
    return { serverOrigin, configured: true, pinningInstalled: !!existing.pinningInstalled };
  }

  // Register the wire-bundled:// protocol handler with per-server CSP.
  // The CSP is built once per server and passed as a function to the handler.
  const csp = buildCsp(serverOrigin, { isPackaged });
  const cspFn = () => csp;

  const { createProtocolHandler } = require('./protocol-handler.js');
  const publicDir = require('path').join(__dirname, 'public');
  ses.protocol.handle('wire-bundled', createProtocolHandler(publicDir, cspFn));

  // Permission request handler (D6): microphone, clipboard-write, fullscreen.
  ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const allowed = isPermissionAllowed(permission, details, serverOrigin, 'wire-bundled://app');
    callback(!!allowed);
  });

  // Permission check handler (D6)
  ses.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
    if (!serverOrigin) return false;
    try {
      const origin = new URL(requestingOrigin);
      const isBundledApp = origin.protocol === 'wire-bundled:' && origin.host === 'app';
      if (isBundledApp) {
        // Bundled app: only the exact app origin is trusted
        if (origin.protocol + '//' + origin.host !== 'wire-bundled://app') return false;
      } else {
        // In bundled mode, server origin pages never load
        return false;
      }
      if (details && details.isMainFrame === false) return false;

      if (permission === 'media') {
        const mediaType = details.mediaType;
        return mediaType === 'audio';
      }
      if (
        permission === 'clipboard-write' ||
        permission === 'clipboard-sanitized-write' ||
        permission === 'fullscreen'
      ) {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  });

  // Certificate pinning (roadmap 10.2): installed on EVERY configured
  // bundled per-server session, including sessions where no pin exists yet
  // (the proc then simply defers to Chromium's default verification).
  const pinningOptions = {
    pinStore: opts.pinStore || null,
    onVerification: opts.onVerification || null,
  };
  const pinningInstalled = existing && existing.pinningInstalled
    ? true
    : installCertificatePinning(ses, serverOrigin, pinningOptions);
  pinningOptionsByPartition.set(key, pinningOptions);

  sessionRegistry.set(key, { serverOrigin, configured: true, pinningInstalled });
  return { serverOrigin, configured: true, pinningInstalled };
}

/**
 * Re-install the verify proc on every session currently registered for an
 * origin (the pin store is read live by the proc, so this is defense in depth
 * against a session somehow running without the proc).
 *
 * @param {string} serverOrigin
 * @returns {boolean} whether any configured session was found
 */
function reinstallCertificatePinning(serverOrigin) {
  const { session } = require('electron');
  let found = false;
  for (const [partition, existing] of sessionRegistry) {
    if (existing.serverOrigin !== serverOrigin) continue;
    const ses = session.fromPartition(partition);
    installCertificatePinning(ses, serverOrigin, pinningOptionsByPartition.get(partition) || {});
    existing.pinningInstalled = true;
    found = true;
  }
  return found;
}

/**
 * Drop pooled/keep-alive sockets (and in-flight requests) on the server's
 * stable session and re-install the verify proc so the next connection reads
 * the live pin store.
 *
 * Note that certificate verification results are cached by Chromium's network
 * service and there is no API to clear that cache. Closing connections alone
 * is therefore NOT the guarantee for a pin change: main.js restarts the app
 * once after a pin is saved/removed, which discards the network service's
 * in-memory cache. This helper only cuts sockets and refreshes the proc.
 *
 * @param {string} serverOrigin
 */
async function resetCertificateTrustForSession(serverOrigin) {
  const { session } = require('electron');
  for (const partition of [...sessionRegistry.keys()]) {
    if (sessionRegistry.get(partition).serverOrigin !== serverOrigin) continue;
    const ses = session.fromPartition(partition);
    installCertificatePinning(ses, serverOrigin, pinningOptionsByPartition.get(partition) || {});
    if (typeof ses.closeAllConnections === 'function') {
      try {
        await ses.closeAllConnections();
      } catch {
        // ignore: the partition is no longer selected for new connections
      }
    }
  }
}

/**
 * Get the session for a server origin (creates if needed).
 * Uses the default session for server-loaded mode (no partition).
 * In bundled mode, returns the STABLE per-server partition. The partition is
 * independent of any pin on purpose: a pin change must never move storage.
 *
 * @param {string} serverOrigin - The server origin
 * @param {boolean} isBundledMode - Whether we're in bundled mode
 * @returns {Electron.Session}
 */
function getServerSession(serverOrigin, isBundledMode) {
  const { session } = require('electron');
  if (!isBundledMode) {
    return session.defaultSession;
  }
  return session.fromPartition(partitionNameForServer(serverOrigin));
}

/**
 * Clear the registry (for testing).
 */
function clearSessionRegistry() {
  sessionRegistry.clear();
  pinningOptionsByPartition.clear();
}

module.exports = {
  partitionNameForServer,
  pinProbePartitionName,
  createPinProbeSession,
  configureServerSession,
  installCertificatePinning,
  reinstallCertificatePinning,
  resetCertificateTrustForSession,
  getServerSession,
  clearSessionRegistry,
  sessionRegistry,
};
