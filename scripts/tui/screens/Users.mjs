// scripts/tui/screens/Users.mjs
//
// The user list plus the three admin actions, mirroring scripts/admin-cli.mjs:
// create (temporary password, >= 12 chars), transfer the single admin role,
// and delete (refused for the current admin). Both destructive paths ask for
// confirmation; every change is written to the audit log by lib/admin-ops.mjs
// with details.source = "tui".
//
// The create form owns the keyboard (lib/keyboard.mjs) so typed digits do not
// switch tabs, and the password is only ever held in this component's state —
// it is never rendered, logged or put in the audit details (only the
// username is).

import { useEffect, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { html } from '../lib/html.mjs';
import { palette } from '../lib/theme.mjs';
import { useKeyCapture } from '../lib/keyboard.mjs';
import Confirm from '../components/Confirm.mjs';
import RowMarker from '../components/RowMarker.mjs';
import { MIN_PASSWORD_LENGTH } from '../lib/admin-ops.mjs';

const COLUMNS = [
  { key: 'id', label: 'id', width: 5 },
  { key: 'username', label: 'username', width: 20 },
  { key: 'email', label: 'email', width: 28 },
  { key: 'is_admin', label: 'admin', width: 6 },
  { key: 'is_active', label: 'active', width: 7 },
  { key: 'auth_scheme', label: 'scheme', width: 7 },
];

function UserRow({ user, selected }) {
  const p = palette();
  return html`<Box backgroundColor=${selected ? (p.highlightBg || undefined) : undefined}>
    <${RowMarker} selected=${selected} />
    <Box width=${5}><Text>${String(user.id)}</Text></Box>
    <Box width=${20}><Text>${user.username}</Text></Box>
    <Box width=${28}><Text dimColor=${Boolean(p.dim)}>${user.email || '-'}</Text></Box>
    <Box width=${6}>
      <Text color=${user.is_admin ? (p.ok || undefined) : undefined}>${user.is_admin ? 'yes' : 'no'}</Text>
    </Box>
    <Box width=${7}>
      <Text color=${user.is_active ? undefined : (p.warn || undefined)}>${user.is_active ? 'yes' : 'no'}</Text>
    </Box>
    <Box width=${7}><Text dimColor=${Boolean(p.dim)}>${user.auth_scheme}</Text></Box>
  </Box>`;
}

function mask(value) {
  return '*'.repeat(String(value ?? '').length);
}

const FORM_STEPS = [
  { key: 'username', label: 'username' },
  { key: 'email', label: 'email' },
  { key: 'password', label: `temporary password (min ${MIN_PASSWORD_LENGTH})`, secret: true },
  { key: 'confirm', label: 'repeat password', secret: true },
];

export default function UsersScreen({ ops }) {
  const p = palette();
  const { setCapture } = useKeyCapture();

  const [rows, setRows] = useState([]);
  const [cursor, setCursor] = useState(0);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState(null);
  const [form, setForm] = useState(null); // { step, username, email, password, confirm }

  const editing = Boolean(form);
  useEffect(() => {
    setCapture(editing || Boolean(confirm));
    return () => setCapture(false);
  }, [editing, confirm, setCapture]);

  function refresh() {
    try {
      setRows(ops.listUsers());
      setError('');
    } catch (err) {
      setError(err?.message ?? String(err));
    }
  }

  useEffect(refresh, [ops]);

  useEffect(() => {
    if (cursor > rows.length - 1) setCursor(Math.max(0, rows.length - 1));
  }, [rows.length, cursor]);

  const selected = rows[cursor] ?? null;

  async function submitForm(values) {
    try {
      const result = await ops.createUser(values);
      setNotice(result.message);
      setError('');
      setForm(null);
      refresh();
    } catch (err) {
      setError(err?.message ?? String(err));
    }
  }

  useInput((input, key) => {
    if (confirm) {
      if (input === 'y' || input === 'Y' || key.return) {
        const action = confirm;
        setConfirm(null);
        try {
          const result = action.run();
          setNotice(result?.message ?? 'done');
          setError('');
          refresh();
        } catch (err) {
          setError(err?.message ?? String(err));
        }
      } else if (input === 'n' || input === 'N' || key.escape) {
        setConfirm(null);
      }
      return;
    }

    if (form) {
      const step = FORM_STEPS[form.step];
      if (key.escape) {
        setForm(null);
        setNotice('cancelled');
        return;
      }
      if (key.return) {
        const value = String(form[step.key] ?? '');
        if (!value) return;
        if (form.step < FORM_STEPS.length - 1) {
          setForm({ ...form, step: form.step + 1 });
          return;
        }
        if (form.password !== form.confirm) {
          setError('Passwords do not match.');
          setForm({ ...form, step: 2, password: '', confirm: '' });
          return;
        }
        submitForm({ username: form.username.trim(), email: form.email.trim(), password: form.password });
        return;
      }
      if (key.backspace || key.delete) {
        setForm({ ...form, [step.key]: String(form[step.key] ?? '').slice(0, -1) });
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        setForm({ ...form, [step.key]: String(form[step.key] ?? '') + input });
      }
      return;
    }

    if (input === 'j' || key.downArrow) {
      setCursor((c) => Math.min(c + 1, Math.max(0, rows.length - 1)));
      return;
    }
    if (input === 'k' || key.upArrow) {
      setCursor((c) => Math.max(c - 1, 0));
      return;
    }
    if (input === 'r') {
      refresh();
      return;
    }
    if (!selected) return;

    if (input === 'a') {
      setConfirm({
        title: `Make "${selected.username}" the admin?`,
        body: 'There is one site admin. The current admin becomes a normal user.',
        run: () => ops.setAdmin(selected.username),
      });
      return;
    }
    if (input === 'd') {
      setConfirm({
        title: `Delete "${selected.username}"?`,
        body: 'Their data is removed and groups are handed over. This cannot be undone.',
        run: () => ops.deleteUser(selected.username),
      });
      return;
    }
    if (input === 'c') {
      setForm({ step: 0, username: '', email: '', password: '', confirm: '' });
      setNotice('');
      setError('');
    }
  });

  const step = form ? FORM_STEPS[form.step] : null;
  const shown = form
    ? (step.secret ? mask(form[step.key]) : form[step.key])
    : '';

  return html`<Box flexDirection="column">
    <Box justifyContent="space-between">
      <Text dimColor=${Boolean(p.dim)}>${`${rows.length} user(s) · j/k select · c create · a set-admin · d delete · r refresh`}</Text>
      ${notice ? html`<Text color=${p.ok || undefined} wrap="truncate-end">${notice}</Text>` : null}
    </Box>
    ${error ? html`<Text color=${p.error || undefined} wrap="truncate-end">${error}</Text>` : null}

    <Box marginTop=${1}>
      <Box width=${2}><Text> </Text></Box>
      ${COLUMNS.map((c) => html`<Box key=${c.key} width=${c.width}>
        <Text bold=${true} dimColor=${Boolean(p.dim)}>${c.label}</Text>
      </Box>`)}
    </Box>

    ${rows.length === 0
      ? html`<Text dimColor=${Boolean(p.dim)}>no users yet</Text>`
      : rows.slice(Math.max(0, cursor - 6), Math.max(0, cursor - 6) + 10).map((user, index) => {
          const rowIndex = Math.max(0, cursor - 6) + index;
          return html`<${UserRow} key=${user.id} user=${user} selected=${rowIndex === cursor} />`;
        })}

    ${form
      ? html`<Box marginTop=${1} flexDirection="column">
          <Text bold=${true} color=${p.accent || undefined}>Create user — ${step.label}</Text>
          <Box gap=${1}>
            <Text dimColor=${Boolean(p.dim)}>›</Text>
            <Text>${shown}</Text>
            <Text color=${p.accent || undefined}>█</Text>
          </Box>
          <Text dimColor=${Boolean(p.dim)}>Enter next · Esc cancel</Text>
        </Box>`
      : null}

    ${confirm
      ? html`<Box marginTop=${1}>
          <${Confirm} title=${confirm.title} body=${confirm.body} />
        </Box>`
      : null}
  </Box>`;
}