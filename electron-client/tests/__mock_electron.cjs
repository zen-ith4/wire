// Mock electron module for testing main.js wiring.
// Loaded via require.cache interception, not real require().
// SafeStorage encryption prefix is controlled by process.env.MOCK_V10_ENCRYPTION:
//   unset    → 'enc:' prefix (normal protected storage)
//   '1'      → 'v10' prefix (unprotected storage, triggers linux code path)
'use strict';

const handlers = new Map();

function noop() {}
function promiseResolve() { return Promise.resolve(); }

let v10Mode = false;

function setV10Mode(enabled) {
  v10Mode = enabled;
}

const mockElectron = {
  app: {
    getPath: (name) => '/tmp/fake-user-data',
    getVersion: () => '1.0.0-test',
    getName: () => 'Wire',
    isPackaged: false,
    requestSingleInstanceLock: () => true,
    whenReady: promiseResolve,
    disableHardwareAcceleration: noop,
    quit: noop,
    // Recorded process-lifecycle calls: a saved/changed/removed pin restarts
    // the app once to discard Chromium's per-process verification cache.
    exitCalls: [],
    relaunchCalls: [],
    exit: function exit(code) { this.exitCalls.push(code); },
    relaunch: function relaunch(opts) { this.relaunchCalls.push(opts); },
    on: noop,
    once: noop,
    removeListener: noop,
    removeAllListeners: noop,
    emit: noop,
    listeners: () => [],
    listenerCount: () => 0,
  },
  Menu: { buildFromTemplate: noop, setApplicationMenu: noop },
  safeStorage: {
    getSelectedStorageBackend: () => 'basic_text',
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (plain) => Buffer.from('enc:' + String(plain)),
    decryptStringAsync: async (buf) => ({ result: Buffer.from(String(buf).slice(4)), shouldReEncrypt: false }),
  },
  BrowserWindow: class {
    constructor(opts) {
      this.opts = opts;
      this.loadFileCalls = [];
      this.loadURLCalls = [];
      this.webContents = {
        send: noop,
        setWindowOpenHandler: noop,
        on: noop,
        loadURL: (...a) => this.loadURLCalls.push(a),
      };
      mockElectron.BrowserWindow.instances.push(this);
    }
    loadFile(...a) { this.loadFileCalls.push(a); return promiseResolve(); }
    loadURL(...a) { this.loadURLCalls.push(a); return promiseResolve(); }
    static getAllWindows() { return mockElectron.BrowserWindow.instances; }
    on() { return this; }
    once() { return this; }
    removeListener() { return this; }
    destroy() {}
    close() {}
    focus() {}
    show() {}
    hide() {}
    setTitle() {}
    setMenu() {}
    removeMenu() {}
    setAutoHideMenuBar() {}
    isMenuBarAutoHide() { return false; }
    isDestroyed() { return false; }
    setProgressBar() {}
    setRepresentedFilename() {}
    setDocumentEdited() {}
    focusOnWebView() {}
    blurWebView() {}
    capturePage() { return promiseResolve(); }
  },
  ipcMain: {
    handle: (channel, handler) => { handlers.set(channel, handler); },
    handleOnce: (channel, handler) => { handlers.set(channel, handler); },
    removeHandler: (channel) => { handlers.delete(channel); },
    on: noop,
    once: noop,
    removeListener: noop,
    removeAllListeners: noop,
    emit: noop,
    listeners: () => [],
    listenerCount: () => 0,
  },
  net: {
    // Test knobs for the certificate-pinning wiring tests:
    //  - requests: every ClientRequestConstructorOptions passed to net.request
    //  - autoVerify: when set, the mock plays back certificate verification
    //    through the session's installed verify proc before answering.
    requests: [],
    _autoVerify: null,
    request: (options) => {
      mockElectron.net.requests.push(options);
      const handlers = {};
      const req = {
        on: (ev, cb) => { handlers[ev] = cb; return req; },
        abort: noop,
        followRedirect: noop,
        end: () => {
          setImmediate(() => {
            const auto = mockElectron.net._autoVerify;
            let verifyResult = null;
            if (auto && options && options.session && typeof options.session.verifyProc === 'function') {
              options.session.verifyProc({
                hostname: auto.hostname,
                certificate: {
                  data: auto.certificatePem,
                  fingerprint: 'mock-fingerprint',
                },
                verificationResult:
                  auto.verificationResult ||
                  (auto.trustedByDefault ? 'net::OK' : 'net::ERR_CERT_AUTHORITY_INVALID'),
                errorCode: auto.errorCode || 0,
              }, (result) => { verifyResult = result; });
            }
            const defaultRejects = !!(auto && auto.defaultRejects);
            const rejected =
              verifyResult === -2 ||
              (verifyResult === -3 && defaultRejects) ||
              (verifyResult === null && defaultRejects);
            if (rejected) {
              if (handlers.error) {
                const err = new Error('certificate verification failed');
                err.code = auto && auto.errorCodeString
                  ? auto.errorCodeString
                  : 'net::ERR_CERT_AUTHORITY_INVALID';
                err.errno = -202;
                handlers.error(err);
              }
              return;
            }
            const res = {
              statusCode: 200,
              on: (ev, cb) => { if (ev === 'end') setImmediate(cb); return res; },
            };
            if (handlers.response) handlers.response(res);
          });
        },
      };
      return req;
    },
  },
  protocol: {
    registerSchemesAsPrivileged: noop,
    handle: (scheme, handler) => { mockElectron.protocol.handlers.set(scheme, handler); },
    handlers: new Map(),
  },
  Notification: {},
  session: {
    defaultSession: {
      setPermissionRequestHandler: noop,
      setPermissionCheckHandler: noop,
      setCertificateVerifyProc: (proc) => {
        mockElectron.session._verifyProcCalls.push({ session: 'default', proc });
      },
      closeAllConnections: async () => {},
      protocol: { handle: noop, handlers: new Map() },
    },
    setPermissionRequestHandler: noop,
    setPermissionCheckHandler: noop,
    fromPartition: (name) => {
      // Real Electron returns the same Session object for the same partition.
      const existing = mockElectron.session._fromPartitionData.sessions.get(name);
      if (existing) return existing;
      const sess = {
        setPermissionRequestHandler: noop,
        setPermissionCheckHandler: noop,
        setCertificateVerifyProc: (proc) => {
          sess.verifyProc = proc;
          mockElectron.session._verifyProcCalls.push({ session: name, proc });
        },
        closeAllConnections: async () => {
          sess.closeAllConnectionsCalls = (sess.closeAllConnectionsCalls || 0) + 1;
        },
        clearStorageData: async () => {
          sess.clearStorageDataCalls = (sess.clearStorageDataCalls || 0) + 1;
        },
        clearCache: async () => {
          sess.clearCacheCalls = (sess.clearCacheCalls || 0) + 1;
        },
        protocol: {
          handle: (scheme, handler) => {
            sess.protocol.handlers.set(scheme, handler);
            mockElectron.session._fromPartitionData.handlers.set(scheme, handler);
            const resolver = mockElectron.session._fromPartitionData.readyResolvers.get(sess.partitionName);
            if (resolver) resolver();
          },
          handlers: new Map(),
        },
        partitionName: name,
      };
      mockElectron.session._fromPartitionData.sessions.set(name, sess);
      mockElectron.session._fromPartitionData.readyPromises.set(name, new Promise((resolve) => {
        mockElectron.session._fromPartitionData.readyResolvers.set(name, resolve);
      }));
      return sess;
    },
    _fromPartitionData: {
      sessions: new Map(),
      handlers: new Map(),
      readyPromises: new Map(),
      readyResolvers: new Map(),
    },
    /** Every setCertificateVerifyProc call: {session, proc}. */
    _verifyProcCalls: [],
    resetSessions() {
      this._verifyProcCalls.length = 0;
      this._fromPartitionData.sessions.clear();
      this._fromPartitionData.handlers.clear();
      this._fromPartitionData.readyPromises.clear();
      this._fromPartitionData.readyResolvers.clear();
    },
  },
};

mockElectron.ipcMain.handlers = handlers;
mockElectron.BrowserWindow.instances = [];
mockElectron.setV10Mode = setV10Mode;

module.exports = mockElectron;
module.exports.__handlers = handlers;