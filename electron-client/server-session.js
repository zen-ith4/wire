'use strict';

/**
 * Server session management for bundled mode (D3).
 *
 * Each server gets its own persistent session partition. The partition name
 * is derived from the normalized server origin using SHA-256. This isolates
 * localStorage, IndexedDB, cookies, and other storage between different servers.
 */

const crypto = require('crypto');
const { validateServerEndpoint } = require('./server-endpoint.js');
const { buildCsp } = require('./csp.js');
const { isPermissionAllowed } = require('./security-policy.js');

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

/**
 * Configuration registry: partition name -> { serverOrigin, configured }.
 * Prevents double-configuration of the same partition.
 */
const sessionRegistry = new Map();

/**
 * Configure a session for a specific server origin.
 * Registers the protocol handler, CSP, and permission handlers on that session.
 *
 * @param {Electron.Session} ses - The session to configure
 * @param {string} serverOrigin - The server origin this session belongs to
 * @param {boolean} isPackaged - Whether the app is packaged
 * @returns {{ serverOrigin: string, configured: boolean }}
 */
function configureServerSession(ses, serverOrigin, isPackaged) {
  const key = partitionNameForServer(serverOrigin);
  const existing = sessionRegistry.get(key);
  if (existing && existing.configured) {
    return { serverOrigin, configured: true };
  }

  // Register the wire-bundled:// protocol handler with per-server CSP.
  // The CSP is built once per server and passed as a function to the handler.
  const csp = buildCsp(serverOrigin, { isPackaged });
  const cspFn = () => csp;

  const { createProtocolHandler } = require('./protocol-handler.js');
  const publicDir = require('path').join(__dirname, 'public');
  ses.protocol.handle('wire-bundled', createProtocolHandler(publicDir, cspFn));

  // Permission request handler (D6): microphone, clipboard-write, fullscreen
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

  sessionRegistry.set(key, { serverOrigin, configured: true });
  return { serverOrigin, configured: true };
}

/**
 * Get the session for a server origin (creates if needed).
 * Uses the default session for server-loaded mode (no partition).
 * In bundled mode, returns a partitioned session.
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
  const partition = partitionNameForServer(serverOrigin);
  return session.fromPartition(partition);
}

/**
 * Clear the registry (for testing).
 */
function clearSessionRegistry() {
  sessionRegistry.clear();
}

module.exports = {
  partitionNameForServer,
  configureServerSession,
  getServerSession,
  clearSessionRegistry,
  sessionRegistry,
};