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
    getPath: () => '/tmp/fake-user-data',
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
  BrowserWindow: class {
    constructor() {}
    loadFile() { return promiseResolve(); }
    loadURL() { return promiseResolve(); }
    webContents = { send: noop, setWindowOpenHandler: noop, on: noop }
    static getAllWindows() { return [] }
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
  net: {},
  shell: {},
  Menu: { buildFromTemplate: noop, setApplicationMenu: noop },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (plain) => {
      const payload = v10Mode
        ? Buffer.from('v10|' + String(plain), 'utf8')
        : Buffer.from('enc:' + String(plain), 'utf8');
      return payload;
    },
    decryptStringAsync: async (buf) => {
      const s = String(buf);
      const sep = s.indexOf(':');
      return { result: Buffer.from(s.slice(sep + 1)), shouldReEncrypt: false };
    },
    getSelectedStorageBackend: () => 'basic_text',
  },
  Notification: {},
  session: {
    defaultSession: {
      setPermissionRequestHandler: noop,
      setPermissionCheckHandler: noop,
    },
    setPermissionRequestHandler: noop,
    setPermissionCheckHandler: noop,
    fromPartition: () => ({ setPermissionRequestHandler: noop, setPermissionCheckHandler: noop }),
  },
};

mockElectron.ipcMain.handlers = handlers;
mockElectron.setV10Mode = setV10Mode;

module.exports = mockElectron;
module.exports.__handlers = handlers;
