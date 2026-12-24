// tests/tui/logstream.test.mjs
//
// Ring-buffer limit, chunk reassembly, redaction-at-capture and file
// rotation — the four behaviours the Logs screen depends on.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LogStream, ROTATED_SUFFIX } from '../../scripts/tui/lib/logstream.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-tui-log-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('the ring buffer keeps only the newest `capacity` lines', () => {
  const stream = new LogStream({ capacity: 3 });
  for (const line of ['a', 'b', 'c', 'd', 'e']) stream.push(line);
  assert.deepEqual(stream.all().map((e) => e.raw), ['c', 'd', 'e']);
  assert.equal(stream.tail(2).length, 2);
  assert.equal(stream.tail(10).length, 3);
  stream.stop();
});

test('lines are redacted before they are stored, not at render time', () => {
  const stream = new LogStream({ capacity: 10 });
  stream.push('password=hunter2secret');
  stream.push('Bearer abcdefghijklmnop.token.here.xz');
  const raws = stream.all().map((e) => e.raw);
  assert.ok(raws.some((r) => r === 'password=***'));
  assert.ok(raws.some((r) => r.includes('Bearer ***')));
  assert.ok(!raws.some((r) => r.includes('hunter2secret')));
  assert.ok(!raws.some((r) => r.includes('abcdefghijklmnop')));
  stream.stop();
});

test('chunks split across data events are reassembled', () => {
  const stream = new LogStream({ capacity: 10 });
  stream.pushChunk('one\ntw');
  stream.pushChunk('o\nthree');
  stream.flushPending();
  assert.deepEqual(stream.all().map((e) => e.raw), ['one', 'two', 'three']);
  stream.stop();
});

test('parsed request rows are attached to logger lines', () => {
  const stream = new LogStream({ capacity: 5 });
  const entry = stream.push('[2026-12-11T10:00:00Z] 1.2.3.4 USER:1 GET /api/me 200 3ms');
  assert.equal(entry.parsed.method, 'GET');
  assert.equal(entry.parsed.status, 200);
  assert.equal(entry.parsed.ms, 3);
  assert.equal(stream.push('free text').parsed, null);
  stream.stop();
});

test('the file gets a rotating .old generation when it crosses maxBytes', () => {
  const file = path.join(tmp, 'server.log');
  const stream = new LogStream({ capacity: 1000, filePath: file, maxBytes: 60 });
  for (let i = 0; i < 40; i++) stream.push(`line ${i} with some padding characters`);
  stream.stop();

  assert.ok(fs.existsSync(file), 'the live file keeps being written');
  assert.ok(fs.existsSync(file + ROTATED_SUFFIX), 'the full generation was rotated away');
  const rotated = fs.readFileSync(file + ROTATED_SUFFIX, 'utf8');
  assert.ok(rotated.split('\n').filter(Boolean).length > 1);
});

test('export writes the captured lines to a file and returns its path', () => {
  const stream = new LogStream({ capacity: 10 });
  stream.push('alpha');
  stream.push('beta');
  const target = path.join(tmp, 'export.log');
  const written = stream.export(stream.all(), target);
  assert.equal(written, target);
  assert.equal(fs.readFileSync(target, 'utf8'), 'alpha\nbeta\n');
  stream.stop();
});

test('stop() closes the stream; later pushes do not throw', () => {
  const file = path.join(tmp, 'closed.log');
  const stream = new LogStream({ capacity: 10, filePath: file });
  stream.push('still open');
  stream.stop();
  stream.push('after close');
  assert.equal(stream.all().at(-1).raw, 'after close');
});