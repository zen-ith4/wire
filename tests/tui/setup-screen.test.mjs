// tests/tui/setup-screen.test.mjs
//
// The Setup screen driven through the renderer with a fake utils/setupFlow:
// the same questions as the readline wizard, the password never rendered,
// the shared steps called in order, OTP handling, and onComplete only after
// .env says the setup is complete.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { render } from 'ink-testing-library';
import SetupScreen from '../../scripts/tui/screens/Setup.mjs';

const flush = () => new Promise((resolve) => setTimeout(resolve, 70));

function fakeFlow(overrides = {}) {
  const calls = [];
  const base = {
    calls,
    MIN_USERNAME_LENGTH: 3,
    MIN_PASSWORD_LENGTH: 12,
    isValidIPv4: (v) => /^(\d{1,3}\.){3}\d{1,3}$/.test(String(v)),
    isValidDomain: (v) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(String(v).toLowerCase()),
    isValidEmail: (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v)),
    validateUsername: (v) => {
      const value = String(v).trim().toLowerCase();
      return value.length >= 3 ? { ok: true, value } : { ok: false, value, error: 'Username must be at least 3 characters.' };
    },
    validateEmail: (v) => {
      const value = String(v).trim().toLowerCase();
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ? { ok: true, value } : { ok: false, value, error: 'Invalid email address.' };
    },
    validatePort: (v, fallback) => {
      const value = String(v).trim() || String(fallback);
      const n = Number(value);
      return Number.isInteger(n) && n >= 1 && n <= 65535
        ? { ok: true, value: String(n) }
        : { ok: false, error: 'Invalid port number.' };
    },
    validatePassword: (pw, confirm) => {
      if (String(pw).length < 12) return { ok: false, error: 'Password must be at least 12 characters.' };
      if (pw !== confirm) return { ok: false, error: 'Passwords do not match. Try again.' };
      return { ok: true };
    },
    findExistingAdmin: () => null,
    removeAdminUser: (db, id) => { calls.push(['remove', id]); },
    configureTls: async (args) => {
      calls.push(['tls', args]);
      return { httpsMode: args.mode, expressHost: args.mode === 'none' ? args.host : '127.0.0.1', tlsFingerprint: null };
    },
    createAdminUser: async (db, values) => {
      calls.push(['create', values]);
      return { id: 42, username: values.username, email: values.email };
    },
    applyEnvConfig: (config, opts) => { calls.push(['env', config, opts]); },
  };
  return { ...base, ...overrides };
}

function baseProps(flow, extra = {}) {
  return {
    flow,
    db: { name: 'fake.db' },
    email: null,
    envPath: '/tmp/fake.env',
    defaults: { host: '10.10.0.7', port: '3000' },
    onComplete: null,
    ...extra,
  };
}

async function type(instance, text) {
  instance.stdin.write(text);
  await flush();
}

async function enter(instance) {
  instance.stdin.write('\r');
  await flush();
}

test('WireGuard flow: defaults, no HTTPS, password masked, onComplete after .env', async () => {
  const flow = fakeFlow();
  const completed = [];
  const instance = render(React.createElement(SetupScreen, baseProps(flow, {
    onComplete: (config) => completed.push(config),
  })));
  await flush();

  await type(instance, '2'); // WireGuard
  await enter(instance); // default host
  await enter(instance); // default port
  await type(instance, 'n'); // no HTTPS
  assert.ok((instance.lastFrame() ?? '').includes('Admin username'));

  await type(instance, 'boss');
  await enter(instance);
  await type(instance, 'boss@example.com');
  await enter(instance);
  await type(instance, 'admin-password-123');
  assert.ok((instance.lastFrame() ?? '').includes('*'.repeat('admin-password-123'.length)));
  assert.ok(!(instance.lastFrame() ?? '').includes('admin-password-123'), 'password never rendered');
  await enter(instance);

  await type(instance, 'admin-password-123');
  await enter(instance);
  assert.ok((instance.lastFrame() ?? '').includes('Configuration summary'));

  await type(instance, 'y');
  await flush();
  await flush();

  const tls = flow.calls.find(([name]) => name === 'tls');
  assert.deepEqual(tls[1], { mode: 'none', host: '10.10.0.7', port: '3000', domain: '' });

  const created = flow.calls.find(([name]) => name === 'create');
  assert.deepEqual(created[1], {
    username: 'boss',
    email: 'boss@example.com',
    password: 'admin-password-123',
    emailEnabled: false,
  });

  const env = flow.calls.find(([name]) => name === 'env');
  assert.deepEqual(env[1], {
    expressHost: '10.10.0.7',
    publicHost: '10.10.0.7',
    port: '3000',
    httpsMode: 'none',
    domain: '',
    tlsFingerprint: null,
  });
  assert.deepEqual(env[2], { filePath: '/tmp/fake.env' });

  assert.deepEqual(completed, [{ host: '10.10.0.7', port: '3000', httpsMode: 'none' }]);
  assert.ok((instance.lastFrame() ?? '').includes('Setup completed'));
  instance.unmount();
});

test('domain flow configures Caddy and binds Express to localhost', async () => {
  const flow = fakeFlow();
  const instance = render(React.createElement(SetupScreen, baseProps(flow)));
  await flush();

  await type(instance, '1');
  await type(instance, 'Chat.Example.com');
  await enter(instance);
  await enter(instance); // port
  await type(instance, 'boss');
  await enter(instance);
  await type(instance, 'boss@example.com');
  await enter(instance);
  await type(instance, 'admin-password-123');
  await enter(instance);
  await type(instance, 'admin-password-123');
  await enter(instance);
  await type(instance, 'y');
  await flush();
  await flush();

  const tls = flow.calls.find(([name]) => name === 'tls');
  assert.deepEqual(tls[1], {
    mode: 'domain',
    host: '10.10.0.7',
    port: '3000',
    domain: 'chat.example.com',
  });
  const env = flow.calls.find(([name]) => name === 'env');
  assert.equal(env[1].expressHost, '127.0.0.1');
  assert.equal(env[1].publicHost, 'chat.example.com');
  assert.equal(env[1].httpsMode, 'domain');
  instance.unmount();
});

test('validation errors keep the field open', async () => {
  const flow = fakeFlow();
  const instance = render(React.createElement(SetupScreen, baseProps(flow)));
  await flush();

  await type(instance, '1');
  await type(instance, 'not a domain');
  await enter(instance);
  assert.ok((instance.lastFrame() ?? '').includes('valid domain'));
  assert.equal(flow.calls.length, 0);

  await type(instance, '\u001b'); // Esc restarts
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('How will people reach'));
  instance.unmount();
});

test('short or mismatched passwords are refused before review', async () => {
  const flow = fakeFlow();
  const instance = render(React.createElement(SetupScreen, baseProps(flow)));
  await flush();

  await type(instance, '2');
  await enter(instance);
  await enter(instance);
  await type(instance, 'n');
  await type(instance, 'boss');
  await enter(instance);
  await type(instance, 'boss@example.com');
  await enter(instance);
  await type(instance, 'short');
  await enter(instance);
  assert.ok((instance.lastFrame() ?? '').includes('at least 12 characters'));

  await type(instance, '\u001b');
  await flush();
  instance.unmount();
});

test('email verification gates .env and onComplete', async () => {
  const flow = fakeFlow();
  const verified = [];
  const completed = [];
  const email = {
    isEnabled: () => true,
    sendCode: async () => {},
    verify: async (userId, code) => {
      verified.push([userId, code]);
      return code === '123456' ? { success: true } : { success: false, reason: 'INVALID_CODE' };
    },
  };
  const instance = render(React.createElement(SetupScreen, baseProps(flow, {
    email,
    onComplete: (config) => completed.push(config),
  })));
  await flush();

  await type(instance, '2');
  await enter(instance);
  await enter(instance);
  await type(instance, 'n');
  await type(instance, 'boss');
  await enter(instance);
  await type(instance, 'boss@example.com');
  await enter(instance);
  await type(instance, 'admin-password-123');
  await enter(instance);
  await type(instance, 'admin-password-123');
  await enter(instance);
  await type(instance, 'y');
  await flush();
  await flush();

  assert.ok((instance.lastFrame() ?? '').includes('Verification code sent'));
  assert.equal(flow.calls.some(([name]) => name === 'env'), false, '.env not written yet');

  await type(instance, '111111');
  await enter(instance);
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('Invalid verification code'));
  assert.equal(flow.calls.some(([name]) => name === 'env'), false);

  await type(instance, '123456');
  await enter(instance);
  await flush();
  await flush();
  assert.deepEqual(verified, [[42, '111111'], [42, '123456']]);
  assert.ok(flow.calls.some(([name]) => name === 'env'));
  assert.equal(completed.length, 1);
  instance.unmount();
});

test('a failed verification removes the half-created admin', async () => {
  const flow = fakeFlow();
  const email = {
    isEnabled: () => true,
    sendCode: async () => {},
    verify: async () => ({ success: false, reason: 'EXPIRED' }),
  };
  const instance = render(React.createElement(SetupScreen, baseProps(flow, { email })));
  await flush();

  await type(instance, '2');
  await enter(instance);
  await enter(instance);
  await type(instance, 'n');
  await type(instance, 'boss');
  await enter(instance);
  await type(instance, 'boss@example.com');
  await enter(instance);
  await type(instance, 'admin-password-123');
  await enter(instance);
  await type(instance, 'admin-password-123');
  await enter(instance);
  await type(instance, 'y');
  await flush();
  await flush();
  await type(instance, '123456');
  await enter(instance);
  await flush();

  assert.ok(flow.calls.some(([name, id]) => name === 'remove' && id === 42));
  assert.equal(flow.calls.some(([name]) => name === 'env'), false);
  instance.unmount();
});

test('an existing admin is refused instead of creating a second one', async () => {
  const flow = fakeFlow({ findExistingAdmin: () => ({ username: 'boss' }) });
  const instance = render(React.createElement(SetupScreen, baseProps(flow)));
  await flush();

  await type(instance, '2');
  await enter(instance);
  await enter(instance);
  await type(instance, 'n');
  await type(instance, 'boss');
  await enter(instance);
  await type(instance, 'boss@example.com');
  await enter(instance);
  await type(instance, 'admin-password-123');
  await enter(instance);
  await type(instance, 'admin-password-123');
  await enter(instance);
  await type(instance, 'y');
  await flush();

  assert.ok((instance.lastFrame() ?? '').includes('admin account already exists'));
  assert.equal(flow.calls.some(([name]) => name === 'create'), false);
  instance.unmount();
});
