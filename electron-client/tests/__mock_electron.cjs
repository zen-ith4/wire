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
    exit: noop,
    relaunch: noop,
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
    request: () => {
      const handlers = {};
      const req = {
        on: (ev, cb) => { handlers[ev] = cb; return req; },
        abort: noop,
        followRedirect: noop,
        end: () => {
          setImmediate(() => {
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
      protocol: { handle: noop, handlers: new Map() },
    },
    setPermissionRequestHandler: noop,
    setPermissionCheckHandler: noop,
    fromPartition: (name) => {
      const sess = {
        setPermissionRequestHandler: noop,
        setPermissionCheckHandler: noop,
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
  },
};

mockElectron.ipcMain.handlers = handlers;
mockElectron.BrowserWindow.instances = [];
mockElectron.setV10Mode = setV10Mode;

module.exports = mockElectron;
module.exports.__handlers = handlers;