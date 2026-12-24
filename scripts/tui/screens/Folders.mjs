// scripts/tui/screens/Folders.mjs
//
// Shared folders and the add-folder action. The path goes through
// utils/folderPolicy.validateNewFolderPath exactly like the CLI (allowed
// roots, realpath, no symlink escapes), then fileService.createFolder inside
// the same transaction as its audit row.

import { useEffect, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { html } from '../lib/html.mjs';
import { palette } from '../lib/theme.mjs';
import { useKeyCapture } from '../lib/keyboard.mjs';
import RowMarker from '../components/RowMarker.mjs';

function FolderRow({ folder, selected }) {
  const p = palette();
  return html`<Box backgroundColor=${selected ? (p.highlightBg || undefined) : undefined}>
    <${RowMarker} selected=${selected} />
    <Box width=${5}><Text>${String(folder.id)}</Text></Box>
    <Box width=${24}><Text>${folder.display_name}</Text></Box>
    <Box flexGrow=${1}><Text dimColor=${Boolean(p.dim)} wrap="truncate-end">${folder.path}</Text></Box>
    <Box width=${8} justifyContent="flex-end">
      <Text dimColor=${Boolean(p.dim)}>${folder.owner_id == null ? 'shared' : `user ${folder.owner_id}`}</Text>
    </Box>
  </Box>`;
}

export default function FoldersScreen({ ops }) {
  const p = palette();
  const { setCapture } = useKeyCapture();

  const [rows, setRows] = useState([]);
  const [cursor, setCursor] = useState(0);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [input, setInput] = useState(null); // { value }

  useEffect(() => {
    setCapture(Boolean(input));
    return () => setCapture(false);
  }, [input, setCapture]);

  function refresh() {
    try {
      setRows(ops.listFolders());
      setError('');
    } catch (err) {
      setError(err?.message ?? String(err));
    }
  }

  useEffect(refresh, [ops]);

  useInput((input_, key) => {
    if (input) {
      if (key.escape) {
        setInput(null);
        return;
      }
      if (key.return) {
        const value = input.value.trim();
        if (!value) {
          setInput(null);
          return;
        }
        try {
          const result = ops.addFolder({ folderPath: value });
          setNotice(result.message);
          setError('');
          setInput(null);
          refresh();
        } catch (err) {
          setError(err?.message ?? String(err));
          setInput({ value });
        }
        return;
      }
      if (key.backspace || key.delete) {
        setInput({ value: input.value.slice(0, -1) });
        return;
      }
      if (input_ && !key.ctrl && !key.meta) {
        setInput({ value: input.value + input_ });
      }
      return;
    }

    if (input_ === 'a') {
      setInput({ value: '' });
      setNotice('');
      setError('');
      return;
    }
    if (input_ === 'r') {
      refresh();
      return;
    }
    if (input_ === 'j' || key.downArrow) {
      setCursor((c) => Math.min(c + 1, Math.max(0, rows.length - 1)));
      return;
    }
    if (input_ === 'k' || key.upArrow) {
      setCursor((c) => Math.max(c - 1, 0));
    }
  });

  return html`<Box flexDirection="column">
    <Box justifyContent="space-between">
      <Text dimColor=${Boolean(p.dim)}>${`${rows.length} shared folder(s) · a add · r refresh`}</Text>
      ${notice ? html`<Text color=${p.ok || undefined} wrap="truncate-end">${notice}</Text>` : null}
    </Box>
    ${error ? html`<Text color=${p.error || undefined} wrap="truncate-end">${error}</Text>` : null}

    <Box marginTop=${1}>
      <Box width=${2}><Text> </Text></Box>
      <Box width=${5}><Text bold=${true} dimColor=${Boolean(p.dim)}>id</Text></Box>
      <Box width=${24}><Text bold=${true} dimColor=${Boolean(p.dim)}>name</Text></Box>
      <Box flexGrow=${1}><Text bold=${true} dimColor=${Boolean(p.dim)}>path</Text></Box>
      <Box width=${8} justifyContent="flex-end"><Text bold=${true} dimColor=${Boolean(p.dim)}>owner</Text></Box>
    </Box>

    ${rows.length === 0
      ? html`<Text dimColor=${Boolean(p.dim)}>no shared folders yet</Text>`
      : rows.slice(Math.max(0, cursor - 6), Math.max(0, cursor - 6) + 12).map((folder, index) => {
          const rowIndex = Math.max(0, cursor - 6) + index;
          return html`<${FolderRow} key=${folder.id} folder=${folder} selected=${rowIndex === cursor} />`;
        })}

    ${input
      ? html`<Box marginTop=${1} flexDirection="column">
          <Text bold=${true} color=${p.accent || undefined}>Add shared folder</Text>
          <Box gap=${1}>
            <Text dimColor=${Boolean(p.dim)}>path›</Text>
            <Text>${input.value}</Text>
            <Text color=${p.accent || undefined}>█</Text>
          </Box>
          <Text dimColor=${Boolean(p.dim)}>Enter add · Esc cancel</Text>
        </Box>`
      : null}
  </Box>`;
}