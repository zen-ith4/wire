// scripts/tui/screens/Setup.mjs
//
// First-run setup inside the TUI. It asks exactly what utils/setupWizard.js
// asks — how people reach the server, domain or WireGuard IP, port, HTTPS,
// admin username/e-mail/password — and then runs the same shared,
// non-interactive steps (utils/setupFlow.js): HTTPS/Caddyfile generation,
// browser-compatible credential derivation, .env writing with
// SETUP_COMPLETED=true.
//
// The child server is never spawned while setup is pending (its readline
// wizard would fight this screen for stdin). onComplete() lets main start the
// supervisor after the last successful step.
//
// Password handling: the plaintext lives only in this component's state,
// masked on screen, is passed once to createAdminUser(), and is cleared
// before the "done" state. It is never shown, logged or audited.

import { useEffect, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { html } from '../lib/html.mjs';
import { palette } from '../lib/theme.mjs';
import { useKeyCapture } from '../lib/keyboard.mjs';

const TEXT_PHASES = ['domain', 'host', 'port', 'username', 'email', 'password', 'confirm', 'verify'];

const REACH_LABEL = {
  domain: 'domain with automatic HTTPS (Caddy + Let\'s Encrypt)',
  wireguard: 'WireGuard IP only (private network)',
};

function Field({ label, value }) {
  const p = palette();
  return html`<Box>
    <Box width=${18}><Text dimColor=${Boolean(p.dim)}>${label}</Text></Box>
    <Text>${value}</Text>
  </Box>`;
}

function Title({ children }) {
  const p = palette();
  return html`<Text bold=${true} color=${p.accent || undefined}>${children}</Text>`;
}

function mask(value) {
  return '*'.repeat(String(value ?? '').length);
}

export default function SetupScreen({
  flow,
  db = null,
  email = null,
  envPath = null,
  defaults = {},
  onComplete = null,
}) {
  const p = palette();
  const { setCapture, setCaptureTabs } = useKeyCapture();

  const [phase, setPhase] = useState('reach');
  const [config, setConfig] = useState({
    reach: null,
    domain: '',
    host: defaults.host ?? '',
    port: String(defaults.port ?? '3000'),
    https: true,
    username: '',
    email: '',
  });
  const [input, setInput] = useState(defaults.port ?? '3000');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState(null); // { user, tls } between create and OTP
  const [done, setDone] = useState(false);

  const emailEnabled = Boolean(email?.isEnabled?.());

  // A field is being edited (or a create is in flight): the shell must not
  // interpret letters/digits as tab shortcuts while we own the keyboard.
  // Choice phases only own digits/Tab, so q and ? keep working there.
  useEffect(() => {
    const textEntry = TEXT_PHASES.includes(phase) || phase === 'applying';
    setCapture(textEntry);
    setCaptureTabs(!textEntry);
    return () => {
      setCapture(false);
      setCaptureTabs(false);
    };
  }, [phase, setCapture, setCaptureTabs]);

  function reset() {
    setPhase('reach');
    setConfig({
      reach: null,
      domain: '',
      host: defaults.host ?? '',
      port: String(defaults.port ?? '3000'),
      https: true,
      username: '',
      email: '',
    });
    setInput(defaults.port ?? '3000');
    setPassword('');
    setPending(null);
    setError('');
    setNotice('');
  }

  function finish(user, tls) {
    const publicHost = config.reach === 'domain' ? config.domain : config.host;

    try {
      flow.applyEnvConfig({
        expressHost: tls.expressHost,
        publicHost,
        port: config.port,
        httpsMode: tls.httpsMode,
        domain: config.domain,
        tlsFingerprint: tls.tlsFingerprint,
      }, { filePath: envPath });
    } catch (err) {
      setError(`Could not write .env: ${err?.message ?? err}`);
      setPhase('review');
      return;
    }

    setPassword('');
    setPending(null);
    setDone(true);
    setPhase('done');
    setNotice(`Admin "${user.username}" created. Setup completed; starting the server.`);
    onComplete?.({ host: publicHost, port: config.port, httpsMode: tls.httpsMode });
  }

  async function apply() {
    if (!db) {
      setError('The database is not open; fix the database error and restart the TUI.');
      setPhase('review');
      return;
    }

    setError('');
    setPhase('applying');

    let created = null;

    try {
      if (flow.findExistingAdmin(db)) {
        throw new Error('An admin account already exists. To change it use: npm run admin -- set-admin <username>');
      }

      const mode = config.reach === 'domain'
        ? 'domain'
        : (config.https ? 'self-signed' : 'none');

      const tls = await flow.configureTls({
        mode,
        host: config.host,
        port: config.port,
        domain: config.domain,
      });

      created = await flow.createAdminUser(db, {
        username: config.username,
        email: config.email,
        password,
        emailEnabled,
      });

      if (emailEnabled) {
        await email.sendCode(created);
        setPending({ user: created, tls });
        setInput('');
        setPhase('verify');
        setNotice(`Verification code sent to ${created.email}.`);
        return;
      }

      finish(created, tls);
    } catch (err) {
      if (created) {
        try { flow.removeAdminUser(db, created.id); } catch { /* best effort */ }
      }
      setError(err?.message ?? String(err));
      setPhase('review');
    }
  }

  async function verify(code) {
    try {
      const result = await email.verify(pending.user.id, code);

      if (result?.success) {
        finish(pending.user, pending.tls);
        return;
      }

      if (result?.reason === 'EXPIRED' || result?.reason === 'TOO_MANY_ATTEMPTS') {
        flow.removeAdminUser(db, pending.user.id);
        setPending(null);
        setInput('');
        setPhase('review');
        setError(result.reason === 'EXPIRED'
          ? 'The verification code expired. Review the address and apply again.'
          : 'Too many verification attempts. Apply again to send a new code.');
        return;
      }

      setError('Invalid verification code.');
      setInput('');
    } catch (err) {
      setError(err?.message ?? String(err));
    }
  }

  function submitText() {
    const value = input.trim();

    if (phase === 'domain') {
      if (!flow.isValidDomain(value)) {
        setError('That doesn\'t look like a valid domain.');
        return;
      }
      setConfig((c) => ({ ...c, domain: value.toLowerCase() }));
      setError('');
      setInput(config.port);
      setPhase('port');
      return;
    }

    if (phase === 'host') {
      const host = value || defaults.host || '';
      if (!flow.isValidIPv4(host)) {
        setError('Invalid IPv4 address.');
        return;
      }
      setConfig((c) => ({ ...c, host }));
      setError('');
      setInput(config.port);
      setPhase('port');
      return;
    }

    if (phase === 'port') {
      const checked = flow.validatePort(value, defaults.port ?? '3000');
      if (!checked.ok) {
        setError(checked.error);
        return;
      }
      setConfig((c) => ({ ...c, port: checked.value }));
      setError('');
      setInput('');
      setPhase(config.reach === 'domain' ? 'username' : 'https');
      return;
    }

    if (phase === 'username') {
      const checked = flow.validateUsername(value);
      if (!checked.ok) {
        setError(checked.error);
        return;
      }
      setConfig((c) => ({ ...c, username: checked.value }));
      setError('');
      setInput('');
      setPhase('email');
      return;
    }

    if (phase === 'email') {
      const checked = flow.validateEmail(value);
      if (!checked.ok) {
        setError(checked.error);
        return;
      }
      setConfig((c) => ({ ...c, email: checked.value }));
      setError('');
      setInput('');
      setPhase('password');
      return;
    }

    if (phase === 'password') {
      if (input.length < flow.MIN_PASSWORD_LENGTH) {
        setError(`Password must be at least ${flow.MIN_PASSWORD_LENGTH} characters.`);
        return;
      }
      setPassword(input);
      setInput('');
      setError('');
      setPhase('confirm');
      return;
    }

    if (phase === 'confirm') {
      const checked = flow.validatePassword(password, input);
      if (!checked.ok) {
        setError(checked.error);
        return;
      }
      setInput('');
      setError('');
      setPhase('review');
      return;
    }

    if (phase === 'verify') {
      if (!/^\d{6}$/.test(value)) {
        setError('The verification code is exactly 6 digits.');
        return;
      }
      setError('');
      verify(value);
    }
  }

  useInput((inputText, key) => {
    if (phase === 'applying') return;

    if (phase === 'reach') {
      if (inputText === '1') {
        setConfig((c) => ({ ...c, reach: 'domain' }));
        setInput('');
        setError('');
        setPhase('domain');
      } else if (inputText === '2') {
        setConfig((c) => ({ ...c, reach: 'wireguard' }));
        setInput(defaults.host ?? '');
        setError('');
        setPhase('host');
      }
      return;
    }

    if (phase === 'https') {
      if (inputText === 'y' || inputText === 'Y' || key.return) {
        setConfig((c) => ({ ...c, https: true }));
        setInput('');
        setError('');
        setPhase('username');
      } else if (inputText === 'n' || inputText === 'N') {
        setConfig((c) => ({ ...c, https: false }));
        setInput('');
        setError('');
        setPhase('username');
      }
      return;
    }

    if (phase === 'review') {
      if (inputText === 'y' || inputText === 'Y' || key.return) {
        apply();
      } else if (inputText === 'n' || inputText === 'N' || key.escape) {
        reset();
      }
      return;
    }

    if (phase === 'done') return;

    // Text phases (domain/host/port/username/email/password/confirm/verify).
    if (key.escape) {
      reset();
      return;
    }
    if (key.return) {
      submitText();
      return;
    }
    if (key.backspace || key.delete) {
      setInput((v) => v.slice(0, -1));
      return;
    }
    if (inputText && !key.ctrl && !key.meta && !key.tab) {
      setInput((v) => v + inputText);
    }
  });

  const shownInput = phase === 'password' || phase === 'confirm' ? mask(input) : input;
  const publicHost = config.reach === 'domain' ? config.domain : config.host;
  const httpsLabel = config.reach === 'domain'
    ? `domain (${config.domain}, Caddy + Let's Encrypt)`
    : config.https
      ? 'self-signed certificate via Caddy'
      : 'none (plain HTTP)';

  return html`<Box flexDirection="column">
    <${Title}>Wire first-run setup</${Title}>
    ${error ? html`<Text color=${p.error || undefined} wrap="truncate-end">${error}</Text>` : null}
    ${notice ? html`<Text color=${p.ok || undefined} wrap="truncate-end">${notice}</Text>` : null}

    ${phase === 'reach'
      ? html`<Box flexDirection="column" marginTop=${1}>
          <Text>How will people reach this server?</Text>
          <Text dimColor=${Boolean(p.dim)}>1) I have a domain name and can get real SSL for it (automatic HTTPS via Caddy)</Text>
          <Text dimColor=${Boolean(p.dim)}>2) Just WireGuard - no domain (private network only)</Text>
          <Text dimColor=${Boolean(p.dim)}>Press 1 or 2.</Text>
        </Box>`
      : null}

    ${phase === 'domain'
      ? html`<Box flexDirection="column" marginTop=${1}>
          <Text>Domain (e.g. chat.example.com)</Text>
          <Box gap=${1}><Text color=${p.accent || undefined}>›</Text><Text>${shownInput}█</Text></Box>
          <Text dimColor=${Boolean(p.dim)}>Enter next · Esc restart</Text>
        </Box>`
      : null}

    ${phase === 'host'
      ? html`<Box flexDirection="column" marginTop=${1}>
          <Text>WireGuard IP Address${defaults.host ? ` [${defaults.host}]` : ''}</Text>
          <Box gap=${1}><Text color=${p.accent || undefined}>›</Text><Text>${shownInput}█</Text></Box>
          <Text dimColor=${Boolean(p.dim)}>Enter next · Esc restart</Text>
        </Box>`
      : null}

    ${phase === 'port'
      ? html`<Box flexDirection="column" marginTop=${1}>
          <Text>Port [${defaults.port ?? '3000'}]</Text>
          <Box gap=${1}><Text color=${p.accent || undefined}>›</Text><Text>${shownInput}█</Text></Box>
          <Text dimColor=${Boolean(p.dim)}>Enter next · Esc restart</Text>
        </Box>`
      : null}

    ${phase === 'https'
      ? html`<Box flexDirection="column" marginTop=${1}>
          <Text>Enable HTTPS with a self-signed certificate for ${config.host}?</Text>
          <Text dimColor=${Boolean(p.dim)}>Needed for E2EE and voice for anyone other than localhost. (Recommended.)</Text>
          <Text dimColor=${Boolean(p.dim)}>y enable · n skip (plain HTTP) · Esc restart</Text>
        </Box>`
      : null}

    ${phase === 'username'
      ? html`<Box flexDirection="column" marginTop=${1}>
          <Text>Admin username</Text>
          <Box gap=${1}><Text color=${p.accent || undefined}>›</Text><Text>${shownInput}█</Text></Box>
          <Text dimColor=${Boolean(p.dim)}>At least ${flow.MIN_USERNAME_LENGTH} characters · Enter next</Text>
        </Box>`
      : null}

    ${phase === 'email'
      ? html`<Box flexDirection="column" marginTop=${1}>
          <Text>Admin email</Text>
          <Box gap=${1}><Text color=${p.accent || undefined}>›</Text><Text>${shownInput}█</Text></Box>
          <Text dimColor=${Boolean(p.dim)}>Enter next · Esc restart</Text>
        </Box>`
      : null}

    ${phase === 'password' || phase === 'confirm'
      ? html`<Box flexDirection="column" marginTop=${1}>
          <Text>${phase === 'password' ? 'Admin password' : 'Confirm admin password'}</Text>
          <Box gap=${1}><Text color=${p.accent || undefined}>›</Text><Text>${shownInput}█</Text></Box>
          <Text dimColor=${Boolean(p.dim)}>
            At least ${flow.MIN_PASSWORD_LENGTH} characters, hidden as you type · Enter next
          </Text>
        </Box>`
      : null}

    ${phase === 'review'
      ? html`<Box flexDirection="column" marginTop=${1}>
          <Text bold=${true}>Configuration summary</Text>
          <${Field} label="reach" value=${REACH_LABEL[config.reach]} />
          <${Field} label="public address" value=${`${publicHost}:${config.https && config.reach !== 'wireguard' ? 443 : config.port}`} />
          <${Field} label="HTTPS" value=${httpsLabel} />
          <${Field} label="admin" value=${`${config.username} <${config.email}>`} />
          <${Field} label="email verification" value=${emailEnabled ? 'enabled' : 'disabled'} />
          <Text dimColor=${Boolean(p.dim)}>y apply and continue · n restart · Esc restart</Text>
        </Box>`
      : null}

    ${phase === 'applying'
      ? html`<Box flexDirection="column" marginTop=${1}>
          <Text>Applying configuration (certificates, admin account, .env)…</Text>
        </Box>`
      : null}

    ${phase === 'verify'
      ? html`<Box flexDirection="column" marginTop=${1}>
          <Text>Verification code (6 digits)</Text>
          <Box gap=${1}><Text color=${p.accent || undefined}>›</Text><Text>${shownInput}█</Text></Box>
          <Text dimColor=${Boolean(p.dim)}>Enter verify · Esc restart</Text>
        </Box>`
      : null}

    ${phase === 'done'
      ? html`<Box flexDirection="column" marginTop=${1}>
          <Text bold=${true} color=${p.ok || undefined}>Setup completed</Text>
          <${Field} label="public address" value=${`${publicHost}:${config.https && config.reach !== 'wireguard' ? 443 : config.port}`} />
          <${Field} label="HTTPS" value=${httpsLabel} />
          <${Field} label="admin" value=${config.username} />
          <Text dimColor=${Boolean(p.dim)}>The server is supervised by the TUI; see Overview for its state.</Text>
        </Box>`
      : null}

    ${done ? null : html`<Box marginTop=${1}><Text dimColor=${Boolean(p.dim)}>Esc restarts the wizard · q quits the TUI</Text></Box>`}
  </Box>`;
}
