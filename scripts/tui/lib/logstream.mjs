// scripts/tui/lib/logstream.mjs
//
// Captures the server child's stdout/stderr into two destinations:
//
//   1. an in-memory ring buffer (default 5000 lines) the Logs screen scrolls
//      over without re-reading the disk, and
//   2. a rotating file at logs/server.log (gitignored), so a long session
//      keeps a history even if the TUI is closed.
//
// Every line is REDACTED before it is stored — the ring and the file never
// contain credentials. Rotation moves the file to server.log.old (one
// generation) when it crosses maxBytes.
//
// Unit-tested in tests/tui/logstream.test.mjs.

import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { redactLine } from './redact.mjs';
import { parseServerLine } from './log-parse.mjs';

export const DEFAULT_RING_CAPACITY = 5000;
export const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const ROTATED_SUFFIX = '.old';

function safeSize(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

export class LogStream extends EventEmitter {
  constructor({
    capacity = DEFAULT_RING_CAPACITY,
    filePath = null,
    maxBytes = DEFAULT_MAX_FILE_BYTES,
  } = {}) {
    super();
    this.capacity = capacity;
    this.filePath = filePath;
    this.maxBytes = maxBytes;
    this.ring = [];
    this.seq = 0;
    this.pending = '';
    this.fd = null;
    this.fileBytes = 0;
    this.open();
  }

  open() {
    if (!this.filePath) return;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    this.fd = fs.openSync(this.filePath, 'a');
    this.fileBytes = safeSize(this.filePath);
  }

  // Synchronous writes keep rotation deterministic: there is never a window
  // where buffered bytes have not yet landed and statSync disagrees.
  #writeToFile(text) {
    if (this.fd === null) return;
    try {
      fs.writeSync(this.fd, text);
      this.fileBytes += Buffer.byteLength(text);
    } catch {
      // Disk gone / fd closed: the ring buffer still has the data.
      this.fd = null;
    }
  }

  // A chunk may split lines across events; buffer the remainder.
  pushChunk(chunk) {
    const text = this.pending + String(chunk ?? '');
    const lines = text.split('\n');
    this.pending = lines.pop() ?? '';
    for (const line of lines) this.push(line);
  }

  push(raw) {
    const line = redactLine(raw).replace(/\r$/, '');
    if (line === '') return null;

    const entry = {
      seq: ++this.seq,
      at: new Date().toISOString(),
      raw: line,
      parsed: parseServerLine(line),
    };

    this.ring.push(entry);
    if (this.ring.length > this.capacity) this.ring.shift();

    this.#writeToFile(line + '\n');
    this.maybeRotate();

    this.emit('line', entry);
    return entry;
  }

  maybeRotate() {
    if (!this.filePath) return;
    if (this.fileBytes > this.maxBytes) this.rotate();
  }

  rotate() {
    if (!this.filePath) return;
    const rotated = this.filePath + ROTATED_SUFFIX;
    try {
      if (this.fd !== null) {
        fs.closeSync(this.fd);
        this.fd = null;
      }
      fs.rmSync(rotated, { force: true });
      fs.renameSync(this.filePath, rotated);
      this.fd = fs.openSync(this.filePath, 'a');
      this.fileBytes = 0;
    } catch {
      this.fd = null;
    }
  }

  all() {
    return this.ring;
  }

  tail(count) {
    if (count >= this.ring.length) return this.ring;
    return this.ring.slice(this.ring.length - count);
  }

  // Write the given lines (as captured, already redacted) to a file and
  // return its path. Used by the Logs screen's `e` export.
  export(lines, targetPath) {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, lines.map((l) => l.raw).join('\n') + '\n');
    return targetPath;
  }

  stop() {
    this.flushPending();
    if (this.fd !== null) {
      try {
        fs.closeSync(this.fd);
      } catch {
        /* already closed */
      }
      this.fd = null;
    }
  }

  flushPending() {
    if (this.pending) {
      this.push(this.pending);
      this.pending = '';
    }
  }
}