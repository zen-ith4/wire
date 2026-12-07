// Unit tests for the bundled-mode preload contract (design §5.5, Task A.3).
//
// Proves:
//   * window.wireHost is exposed only in bundled mode (wire-bundled: page +
//     --wire-server-endpoint= argument from main),
//   * it is frozen and cannot be replaced, mutated or deleted from the page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const PRELOAD = path.resolve(import.meta.dirname, '..', 'preload.js');

function loadPreload({ protocol, argv }) {
  const exposed = new Map();
  const electronMock = {
    contextBridge: {
      exposeInMainWorld: (key, value) => exposed.set(key, value),
    },
    ipcRenderer: {
      invoke: async () => null,
      send: () => {},
      on: () => {},
    },
  };
  const electronPath = require.resolve('electron', { paths: [path.dirname(PRELOAD)] });
  require.cache[electronPath] = {
    id: electronPath,
    filename: electronPath,
    loaded: true,
    exports: electronMock,
  };
  delete require.cache[PRELOAD];

  const prevWindow = global.window;
  const prevArgv = process.argv;
  global.window = { location: { protocol } };
  process.argv = argv;
  try {
    require(PRELOAD);
  } finally {
    process.argv = prevArgv;
    global.window = prevWindow;
    delete require.cache[electronPath];
    delete require.cache[PRELOAD];
  }
  return exposed;
}

test('preload: bundled page gets a frozen wireHost from the main-supplied argument', () => {
  const exposed = loadPreload({
    protocol: 'wire-bundled:',
    argv: ['electron', '--wire-server-endpoint=https://wire.example.com'],
  });
  assert.ok(exposed.has('wireHost'), 'wireHost must be exposed');
  const wireHost = exposed.get('wireHost');
  assert.equal(wireHost.serverEndpoint, 'https://wire.example.com');
  assert.equal(Object.isFrozen(wireHost), true, 'wireHost must be frozen');
});

test('preload: the page cannot replace, mutate or delete wireHost', () => {
  const exposed = loadPreload({
    protocol: 'wire-bundled:',
    argv: ['electron', '--wire-server-endpoint=https://wire.example.com'],
  });
  const wireHost = exposed.get('wireHost');

  // Assignment (strict mode throws on a frozen object).
  assert.throws(() => { 'use strict'; wireHost.serverEndpoint = 'https://evil.example'; }, TypeError);
  // defineProperty is refused.
  assert.throws(() => Object.defineProperty(wireHost, 'serverEndpoint', { value: 'https://evil.example' }), TypeError);
  // delete is refused.
  assert.throws(() => { 'use strict'; delete wireHost.serverEndpoint; }, TypeError);
  // The value is unchanged.
  assert.equal(wireHost.serverEndpoint, 'https://wire.example.com');
});

test('preload: no wireHost without the main-supplied argument', () => {
  const exposed = loadPreload({ protocol: 'wire-bundled:', argv: ['electron'] });
  assert.equal(exposed.has('wireHost'), false);
});

test('preload: no wireHost on a non-bundled page even with the argument', () => {
  const exposed = loadPreload({
    protocol: 'https:',
    argv: ['electron', '--wire-server-endpoint=https://wire.example.com'],
  });
  assert.equal(exposed.has('wireHost'), false);
});