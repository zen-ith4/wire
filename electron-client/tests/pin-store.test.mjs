// Unit tests for pin-store.js (roadmap 10.2).
//
// The security-relevant promises, each tested explicitly:
//   * a missing file = no pins (normal first run),
//   * a corrupt / unreadable / non-map file = NO pins, never permissive,
//   * invalid entries are dropped, not repaired,
//   * writes are atomic (temp file + rename) and leave no partial file,
//   * pins are keyed by the normalized server origin,
//   * forgetting a server removes its pin.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const CLIENT_ROOT = path.resolve(import.meta.dirname, '..');

const {
  PINS_FILE_NAME,
  PINS_FILE_MODE,
  ERROR_INVALID_ORIGIN,
  ERROR_INSECURE_ORIGIN,
  ERROR_INVALID_SPKI,
  ERROR_WRITE_FAILED,
  PinStoreError,
  createPinStore,
} = require(path.join(CLIENT_ROOT, 'pin-store.js'));

const PIN_A = 'sha256/' + Buffer.alloc(32, 0xaa).toString('base64');
const PIN_B = 'sha256/' + Buffer.alloc(32, 0xbb).toString('base64');
const NOW = '2026-05-01T10:00:00.000Z';

function tempPinsPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-pins-'));
  return { dir, filePath: path.join(dir, PINS_FILE_NAME) };
}

function makeStore(filePath, { now = () => NOW, log } = {}) {
  const logged = [];
  const store = createPinStore({
    filePath,
    now,
    log: log || ((line) => logged.push(line)),
  });
  return { store, logged };
}

function writeRaw(filePath, data) {
  fs.writeFileSync(filePath, data);
}

// ---------------------------------------------------------------------------
// Load semantics
// ---------------------------------------------------------------------------

test('store: missing file means no pins', () => {
  const { dir, filePath } = tempPinsPath();
  try {
    const { store, logged } = makeStore(filePath);
    assert.equal(store.get('https://wire.example.com'), null);
    assert.equal(store.has('https://wire.example.com'), false);
    assert.deepEqual(store.list(), []);
    assert.deepEqual(logged, [], 'first run must not log an error');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: corrupt JSON means NO pins and is logged', () => {
  const { dir, filePath } = tempPinsPath();
  try {
    writeRaw(filePath, '{"https://wire.example.com": ');
    const { store, logged } = makeStore(filePath);
    assert.deepEqual(store.list(), []);
    assert.equal(store.get('https://wire.example.com'), null);
    assert.ok(logged.some((line) => /not valid JSON/.test(line)));
    assert.ok(logged.some((line) => /NO PINS/.test(line)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: readable but unparseable shapes mean NO pins', () => {
  const { dir, filePath } = tempPinsPath();
  try {
    for (const data of ['[]', '"string"', '42', 'null']) {
      writeRaw(filePath, data);
      const { store } = makeStore(filePath);
      assert.deepEqual(store.list(), [], 'shape ' + data + ' must yield no pins');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: unreadable file means NO pins and is logged', () => {
  const { dir, filePath } = tempPinsPath();
  try {
    fs.mkdirSync(filePath); // EISDIR on readFileSync
    const { store, logged } = makeStore(filePath);
    assert.deepEqual(store.list(), []);
    assert.ok(logged.some((line) => /could not read/.test(line)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: valid entries load; invalid entries are dropped individually', () => {
  const { dir, filePath } = tempPinsPath();
  const good = { spki: PIN_A, pinnedAt: NOW, source: 'manual' };
  const otherGood = { spki: PIN_B, pinnedAt: '2026-06-01T00:00:00.000Z', source: 'manual' };
  try {
    writeRaw(
      filePath,
      JSON.stringify({
        'https://wire.example.com': good,
        'https://second.example.com:8443': otherGood,
        // origin not normalized (uppercase / trailing slash) -> dropped
        'https://WIRE.example.COM': good,
        'https://third.example.com/': good,
        // malformed entries -> dropped
        'https://bad-spki.example.com': { ...good, spki: 'sha256/nope' },
        'https://bad-time.example.com': { ...good, pinnedAt: 'yesterday' },
        'https://bad-source.example.com': { ...good, source: 'tofu' },
        'https://not-an-object.example.com': 'sha256/...',
        'http://insecure.example.com': { ...good, spki: PIN_B },
      })
    );
    const { store, logged } = makeStore(filePath);
    assert.deepEqual(store.get('https://wire.example.com'), good);
    assert.deepEqual(store.get('https://second.example.com:8443'), otherGood);
    assert.equal(store.get('https://third.example.com'), null);
    assert.equal(store.get('https://bad-spki.example.com'), null);
    assert.equal(store.get('https://bad-time.example.com'), null);
    assert.equal(store.get('https://bad-source.example.com'), null);
    // The dropped entry count is visible in the log rather than silent.
    assert.ok(logged.filter((line) => /ignoring/.test(line)).length >= 5);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Write semantics
// ---------------------------------------------------------------------------

test('store: set() writes an atomic, mode-0644, normalized-origin entry', () => {
  const { dir, filePath } = tempPinsPath();
  try {
    const { store } = makeStore(filePath);
    store.set('https://WIRE.example.com:443/', PIN_A);
    const onDisk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.deepEqual(onDisk, {
      'https://wire.example.com': { spki: PIN_A, pinnedAt: NOW, source: 'manual' },
    });
    const mode = fs.statSync(filePath).mode & 0o777;
    assert.equal(mode, PINS_FILE_MODE, 'pins are public data: 0644');
    // No temp files left behind by the atomic write.
    assert.deepEqual(fs.readdirSync(dir), [PINS_FILE_NAME]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: per-origin keys coexist; re-pin replaces only its origin', () => {
  const { dir, filePath } = tempPinsPath();
  try {
    const { store } = makeStore(filePath);
    store.set('https://a.example.com', PIN_A);
    store.set('https://b.example.com:8443', PIN_B);
    store.set('https://a.example.com', PIN_B); // re-pin
    assert.equal(store.get('https://a.example.com').spki, PIN_B);
    assert.equal(store.get('https://b.example.com:8443').spki, PIN_B);
    assert.equal(store.list().length, 2);
    // A fresh store instance sees exactly the same data.
    const { store: reopened } = makeStore(filePath);
    assert.equal(reopened.get('https://a.example.com').spki, PIN_B);
    assert.equal(reopened.get('https://b.example.com:8443').spki, PIN_B);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: remove() forgets one origin and persists', () => {
  const { dir, filePath } = tempPinsPath();
  try {
    const { store } = makeStore(filePath);
    store.set('https://a.example.com', PIN_A);
    store.set('https://b.example.com', PIN_B);
    assert.equal(store.remove('https://a.example.com'), true);
    assert.equal(store.get('https://a.example.com'), null);
    assert.equal(store.get('https://b.example.com').spki, PIN_B);
    const { store: reopened } = makeStore(filePath);
    assert.equal(reopened.get('https://a.example.com'), null);
    assert.equal(reopened.get('https://b.example.com').spki, PIN_B);
    assert.equal(store.remove('https://never.example.com'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: set() rejects invalid origin, insecure origin and malformed pin', () => {
  const { dir, filePath } = tempPinsPath();
  try {
    const { store } = makeStore(filePath);
    assert.throws(() => store.set('not a url', PIN_A), (err) => err instanceof PinStoreError && err.code === ERROR_INVALID_ORIGIN);
    assert.throws(() => store.set('http://wire.example.com', PIN_A), (err) => err instanceof PinStoreError && err.code === ERROR_INSECURE_ORIGIN);
    assert.throws(() => store.set('https://wire.example.com', 'sha256/short'), (err) => err instanceof PinStoreError && err.code === ERROR_INVALID_SPKI);
    assert.equal(fs.existsSync(filePath), false, 'a rejected pin must not create the file');
    assert.deepEqual(store.list(), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: failed write throws, cleans the temp file, keeps the old file intact', () => {
  const { dir, filePath } = tempPinsPath();
  try {
    const { store } = makeStore(filePath);
    store.set('https://a.example.com', PIN_A);
    const before = fs.readFileSync(filePath, 'utf8');

    // Simulate a rename failure (e.g. disk full / permissions): the store must
    // not leave a partial or temp file, and must report the failure.
    const failingFs = {
      readFileSync: fs.readFileSync.bind(fs),
      mkdirSync: fs.mkdirSync.bind(fs),
      writeFileSync: fs.writeFileSync.bind(fs),
      chmodSync: fs.chmodSync.bind(fs),
      rmSync: fs.rmSync.bind(fs),
      renameSync: () => {
        const err = new Error('simulated rename failure');
        err.code = 'EACCES';
        throw err;
      },
    };
    const logged = [];
    // Re-open with the injected fs via a store constructed directly.
    const failingStore = createPinStore({
      filePath,
      fsImpl: failingFs,
      now: () => NOW,
      log: (line) => logged.push(line),
    });
    assert.throws(
      () => failingStore.set('https://b.example.com', PIN_B),
      (err) => err instanceof PinStoreError && err.code === ERROR_WRITE_FAILED
    );
    assert.equal(fs.readFileSync(filePath, 'utf8'), before, 'old file must be untouched');
    assert.deepEqual(fs.readdirSync(dir), [PINS_FILE_NAME], 'no temp file may be left behind');
    assert.ok(logged.some((line) => /could not save/.test(line)));
    assert.equal(failingStore.get('https://b.example.com').spki, PIN_B, 'in-memory pin kept for this run');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: reload() picks up external changes (used by tests and by callers)', () => {
  const { dir, filePath } = tempPinsPath();
  try {
    const { store } = makeStore(filePath);
    store.set('https://a.example.com', PIN_A);
    // Simulate another process / a manual edit replacing the pin.
    writeRaw(filePath, JSON.stringify({
      'https://a.example.com': { spki: PIN_B, pinnedAt: NOW, source: 'manual' },
    }));
    assert.equal(store.get('https://a.example.com').spki, PIN_A, 'cached until reload');
    store.reload();
    assert.equal(store.get('https://a.example.com').spki, PIN_B);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('store: constructor requires a file path', () => {
  assert.throws(() => createPinStore({}), /requires a file path/);
  assert.throws(() => createPinStore(), /requires a file path/);
});
