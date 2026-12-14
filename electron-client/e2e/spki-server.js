// HTTPS + socket.io test server for the SPKI-pinning acceptance suite.
//
// Serves just enough for the bundled client:
//   * GET /             — tiny HTML page
//   * GET /api/version  — JSON version (the client's non-fatal probe)
// and accepts Engine.IO/WebSocket upgrades through socket.io, so "wss
// connected" is a real observable.
'use strict';

const http = require('http');
const https = require('https');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const { Server } = require(path.join(REPO_ROOT, 'node_modules', 'socket.io'));

function handlerFor(state) {
  return (req, res) => {
    state.requests.push(req.url);
    // The bundled app's origin is wire-bundled://app, so every call it makes to
    // the server is cross-origin. A real server allows the bundled origin; the
    // test server allows everything (no credentials are involved).
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url === '/api/version') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ version: '0.0.1-test' }));
      return;
    }
    if (req.url === '/' || req.url === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!DOCTYPE html><title>wire spki test server</title><p>ok</p>');
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  };
}

/**
 * @param {{cert?: string, key?: string, port?: number, host?: string}} opts
 * @returns {Promise<{port: number, origin: string, requests: string[], socketConnections: number, close: () => Promise<void>}>}
 */
function startPinServer({ cert, key, port = 0, host = '127.0.0.1' }) {
  const state = { requests: [], socketConnections: 0, sockets: new Set() };
  const server =
    cert && key
      ? https.createServer({ cert, key }, handlerFor(state))
      : http.createServer(handlerFor(state));
  const io = new Server(server, { serveClient: false, maxHttpBufferSize: 1e6 });
  io.on('connection', (socket) => {
    state.socketConnections += 1;
    state.sockets.add(socket);
    socket.on('disconnect', () => state.sockets.delete(socket));
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, host, () => {
      const actualPort = server.address().port;
      resolve({
        port: actualPort,
        origin: 'https://' + host + ':' + actualPort,
        get requests() { return state.requests; },
        get socketConnections() { return state.socketConnections; },
        close: () =>
          new Promise((done) => {
            for (const socket of state.sockets) {
              try { socket.disconnect(true); } catch { /* ignore */ }
            }
            io.close(() => {
              try { server.close(() => done()); } catch { done(); }
            });
          }),
      });
    });
  });
}

module.exports = { startPinServer };
