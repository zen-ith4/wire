'use strict';

const fs = require('fs');
const path = require('path');

// MIME type map for common web assets
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.webm': 'video/webm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json',
  '.map': 'application/json',
};

/**
 * Create the wire-bundled:// protocol handler.
 *
 * @param {string} publicDir - Absolute path to the public/ directory
 * @param {string} cspHeader - CSP header value to set on responses
 * @returns {function} Handler function for protocol.handle()
 */
function createProtocolHandler(publicDir, cspHeader) {
  const resolvedPublicDir = path.resolve(publicDir);
  // cspHeader may be a string or a function returning the current header
  // (bundled mode rebuilds it when the server changes).
  const cspFor = () => (typeof cspHeader === 'function' ? cspHeader() : cspHeader);

  return async function handleProtocol(request) {
    // Every response, including 4xx/5xx, carries the current app CSP.
    const csp = cspFor();
    const baseHeaders = csp ? { 'Content-Security-Policy': csp } : {};
    const url = new URL(request.url);

    // Only serve from wire-bundled://app
    if (url.host !== 'app') {
      return new Response('Not found', { status: 404, headers: baseHeaders });
    }

    // Check raw URL for traversal before URL normalization
    const rawPath = request.url.replace(/^wire-bundled:\/\/[^/]+/, '');
    if (rawPath.includes('..') || rawPath.includes('\\') || rawPath.includes('%2e') || rawPath.includes('%2E')) {
      return new Response('Path traversal blocked', { status: 403, headers: baseHeaders });
    }

    let filePath = url.pathname;
    // Remove leading slash
    if (filePath.startsWith('/')) {
      filePath = filePath.slice(1);
    }
    // Default to index.html for root
    if (filePath === '' || filePath === '/') {
      filePath = 'index.html';
    }

    // Decode URI components
    try {
      filePath = decodeURIComponent(filePath);
    } catch {
      return new Response('Bad request', { status: 400, headers: baseHeaders });
    }

    // Path traversal protection
    // Normalize and check for traversal attempts
    const normalized = path.normalize(filePath);

    // Reject any path that tries to escape
    if (
      normalized.startsWith('..') ||
      path.isAbsolute(normalized) ||
      normalized.includes('\0') ||
      normalized.split(path.sep).some(seg => seg === '..') ||
      normalized.split('/').some(seg => seg === '..')
    ) {
      return new Response('Path traversal blocked', { status: 403, headers: baseHeaders });
    }

    // Also check the raw filePath for encoded traversal
    if (filePath.includes('..') || filePath.includes('\\')) {
      return new Response('Path traversal blocked', { status: 403, headers: baseHeaders });
    }

    const fullPath = path.resolve(resolvedPublicDir, normalized);

    // Ensure the resolved path is within publicDir
    if (!fullPath.startsWith(resolvedPublicDir + path.sep) && fullPath !== resolvedPublicDir) {
      return new Response('Path traversal blocked', { status: 403, headers: baseHeaders });
    }

    // Check if file exists and is a file
    let stats;
    try {
      stats = fs.statSync(fullPath);
    } catch {
      return new Response('Not found', { status: 404, headers: baseHeaders });
    }

    if (!stats.isFile()) {
      return new Response('Not found', { status: 404, headers: baseHeaders });
    }

    // Read and serve the file
    try {
      const content = fs.readFileSync(fullPath);
      const ext = path.extname(fullPath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';

      const headers = {
        'Content-Type': contentType,
        ...baseHeaders,
      };

      return new Response(content, { status: 200, headers });
    } catch {
      return new Response('Internal error', { status: 500, headers: baseHeaders });
    }
  };
}

module.exports = { createProtocolHandler, MIME_TYPES };