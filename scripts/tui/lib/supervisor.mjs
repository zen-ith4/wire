// scripts/tui/lib/supervisor.mjs
//
// Runs the Wire server as a child process and reports its life cycle:
// starting / running / stopped / crashed, uptime while running, exit code and
// signal on exit, and the tail of output when a child dies badly. The TUI is
// the only thing that starts the server from here on, so a crashed child is a
// first-class state (the Overview shows it) rather than a silent death.
//
// Child output is handed out as raw chunks ('data' events); the caller decides
// what to do with them (the TUI feeds them to LogStream).
//
// Unit-tested in tests/tui/supervisor.test.mjs with tiny fake child scripts.

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';

export class ServerSupervisor extends EventEmitter {
  constructor({
    cwd = process.cwd(),
    serverScript = 'server.js',
    nodePath = process.execPath,
    killGraceMs = 5000,
  } = {}) {
    super();
    this.cwd = cwd;
    this.serverScript = serverScript;
    this.nodePath = nodePath;
    this.killGraceMs = killGraceMs;

    this.child = null;
    this.status = 'stopped';
    this.startedAt = null;
    this.exitInfo = null;
    this.lastLines = [];
  }

  get running() {
    return Boolean(this.child) && this.child.exitCode === null && !this.child.killed;
  }

  get host() {
    return process.env.HOST || '10.10.0.7';
  }

  get port() {
    return process.env.PORT || '3000';
  }

  uptimeMs() {
    return this.startedAt ? Date.now() - this.startedAt : 0;
  }

  start() {
    if (this.running) return false;

    this.exitInfo = null;
    this.status = 'starting';

    let child;
    try {
      child = spawn(this.nodePath, [this.serverScript], {
        cwd: this.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env },
      });
    } catch (error) {
      this.status = 'crashed';
      this.exitInfo = { error: String(error?.message ?? error) };
      this.emit('exit', this.exitInfo);
      this.emit('state', this);
      return false;
    }

    this.child = child;
    this.startedAt = Date.now();
    this.status = 'running';
    this.emit('state', this);

    child.stdout.on('data', (chunk) => this.#onData('stdout', chunk));
    child.stderr.on('data', (chunk) => this.#onData('stderr', chunk));

    child.on('error', (error) => {
      this.status = 'crashed';
      this.exitInfo = { error: String(error?.message ?? error) };
      this.startedAt = null;
      this.emit('exit', this.exitInfo);
      this.emit('state', this);
    });

    child.on('exit', (code, signal) => {
      this.child = null;
      this.startedAt = null;
      // A clean exit is a stop; anything else is a crash the operator must see.
      this.status = code === 0 && !signal ? 'stopped' : 'crashed';
      this.exitInfo = { code, signal };
      this.emit('exit', this.exitInfo);
      this.emit('state', this);
    });

    return true;
  }

  #onData(stream, chunk) {
    const text = String(chunk ?? '');
    if (!text) return;
    this.lastLines.push({ stream, text });
    if (this.lastLines.length > 50) this.lastLines.shift();
    this.emit('data', { stream, text });
  }

  async stop() {
    if (!this.child) return false;
    const child = this.child;

    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          resolve();
        }
      }, this.killGraceMs);

      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });

      try {
        child.kill('SIGTERM');
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });

    return true;
  }

  async restart() {
    await this.stop();
    return this.start();
  }

  destroy() {
    this.stop();
  }
}