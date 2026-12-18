// tests/tui/shell-render.test.mjs
//
// Render tests for the App shell with ink-testing-library: header/tabs/footer
// frame, tab switching by number key and arrows, the help overlay, the quit
// confirm dialog (only when a server is running), and the small-terminal
// fallback. Screens are stubs — the shell is what is under test here.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { Text } from 'ink';
import { render, cleanup } from 'ink-testing-library';
import App from '../../scripts/tui/components/App.mjs';
import { useKeyCapture } from '../../scripts/tui/lib/keyboard.mjs';

after(() => cleanup());

const flush = () => new Promise((resolve) => setTimeout(resolve, 60));

function fakeSupervisor(status = 'running') {
  return {
    status,
    running: status === 'running',
    host: '127.0.0.1',
    port: '3000',
    uptimeMs: () => 1234,
    start: () => true,
    stop: () => Promise.resolve(true),
    restart: () => Promise.resolve(true),
    on: () => {},
    off: () => {},
  };
}

function stubScreens() {
  const labels = ['Overview', 'Logs', 'Setup', 'Users', 'Folders', 'Clock', 'Config', 'Audit', 'Checks', 'Tests'];
  return labels.map((label) => ({
    key: label.toLowerCase(),
    label,
    hints: `${label} hints`,
    render: () => React.createElement(Text, null, `${label} body`),
  }));
}

test('the shell renders header, tab bar and footer', async () => {
  const instance = render(
    React.createElement(App, { supervisor: fakeSupervisor('running'), screens: stubScreens() })
  );
  await flush();
  const frame = instance.lastFrame() ?? '';
  for (const label of ['Overview', 'Logs', 'Setup', 'Users', 'Folders', 'Clock', 'Config', 'Audit', 'Checks', 'Tests']) {
    assert.ok(frame.includes(label), `tab ${label} missing`);
  }
  assert.ok(frame.includes('running'), 'status pill shows running');
  assert.ok(frame.includes('127.0.0.1:3000'), 'host:port shown');
  assert.ok(frame.includes('? help · q quit'), 'global hint present');
  // The first nine tabs are labelled by their digit; the tenth is selected by
  // 0 (there is no "10" key), so its prefix is 0 and never 10.
  assert.ok(frame.includes('0Tests'), 'tenth tab is prefixed 0, not 10');
  assert.ok(!frame.includes('10Tests'), 'no tab is labelled 10');
  instance.unmount();
});

test('the seventh digit selects Config', async () => {
  const instance = render(
    React.createElement(App, { supervisor: fakeSupervisor('running'), screens: stubScreens() })
  );
  await flush();
  instance.stdin.write('7');
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('Config body'));
  instance.unmount();
});

test('a number key jumps straight to that tab', async () => {
  const instance = render(
    React.createElement(App, { supervisor: fakeSupervisor('running'), screens: stubScreens() })
  );
  await flush();
  instance.stdin.write('4');
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('Users body'));
  instance.unmount();
});

test('0 jumps to the tenth tab (Tests)', async () => {
  const instance = render(
    React.createElement(App, { supervisor: fakeSupervisor('running'), screens: stubScreens() })
  );
  await flush();
  instance.stdin.write('0');
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('Tests body'));
  instance.unmount();
});

test('Tab and arrow keys cycle tabs', async () => {
  const instance = render(
    React.createElement(App, { supervisor: fakeSupervisor('running'), screens: stubScreens() })
  );
  await flush();
  instance.stdin.write('\t');
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('Logs body'));
  instance.stdin.write('\x1b[C'); // right arrow
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('Setup body'));
  instance.stdin.write('\x1b[D'); // left arrow
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('Logs body'));
  instance.unmount();
});

test('q with a running server asks for confirmation first', async () => {
  let quitCount = 0;
  const instance = render(
    React.createElement(App, {
      supervisor: fakeSupervisor('running'),
      screens: stubScreens(),
      onQuit: () => { quitCount += 1; },
    })
  );
  await flush();
  instance.stdin.write('q');
  await flush();
  const frame = instance.lastFrame() ?? '';
  assert.ok(frame.includes('Stop server and quit?'), 'confirm dialog appears');
  assert.equal(quitCount, 0, 'quitting is not confirmed yet');
  // The opaque backdrop masks the screen behind the dialog.
  assert.ok(!frame.includes('Overview body'), 'body content is masked');

  instance.stdin.write('n');
  await flush();
  assert.ok(!(instance.lastFrame() ?? '').includes('Stop server and quit?'));
  assert.equal(quitCount, 0, 'cancel does not quit');

  instance.stdin.write('q');
  await flush();
  instance.stdin.write('y');
  await flush();
  assert.equal(quitCount, 1, 'confirm quits');
  instance.unmount();
});

test('q with no server running quits immediately', async () => {
  let quitCount = 0;
  const instance = render(
    React.createElement(App, {
      supervisor: fakeSupervisor('stopped'),
      screens: stubScreens(),
      onQuit: () => { quitCount += 1; },
    })
  );
  await flush();
  instance.stdin.write('q');
  await flush();
  assert.equal(quitCount, 1);
  assert.ok(!(instance.lastFrame() ?? '').includes('Stop server and quit?'));
  instance.unmount();
});

test('the help overlay toggles with ?', async () => {
  const instance = render(
    React.createElement(App, { supervisor: fakeSupervisor('running'), screens: stubScreens() })
  );
  await flush();
  instance.stdin.write('?');
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('Help'));
  instance.stdin.write('?');
  await flush();
  assert.ok(!(instance.lastFrame() ?? '').includes('Help'));
  instance.unmount();
});

test('the help overlay masks the screen behind it', async () => {
  const instance = render(
    React.createElement(App, { supervisor: fakeSupervisor('running'), screens: stubScreens() })
  );
  await flush();
  instance.stdin.write('?');
  await flush();
  const frame = instance.lastFrame() ?? '';
  assert.ok(frame.includes('Help'), 'the overlay is open');
  // The opaque backdrop must hide everything underneath the panel: no body
  // or footer text may survive into the frame while help is open.
  assert.ok(!frame.includes('Overview body'), 'body content is masked');
  assert.ok(!frame.includes('Overview hints'), 'footer hints are masked');
  instance.unmount();
});

test('a terminal below the minimum shows the resize message instead of the shell', async () => {
  const instance = render(
    React.createElement(App, {
      supervisor: fakeSupervisor('running'),
      screens: stubScreens(),
      terminal: { columns: 50, rows: 12 },
    })
  );
  await flush();
  const frame = instance.lastFrame() ?? '';
  assert.ok(frame.includes('Terminal too small'));
  assert.ok(!frame.includes('Overview body'));
  instance.unmount();
});

test('a first-run supervisor shows the setup-required pill and does not claim a host', async () => {
  const instance = render(
    React.createElement(App, {
      supervisor: fakeSupervisor('stopped'),
      setupPending: true,
      screens: stubScreens(),
    })
  );
  await flush();
  const frame = instance.lastFrame() ?? '';
  assert.ok(frame.includes('setup required'));
  assert.ok(!frame.includes('127.0.0.1:3000'));
  instance.unmount();
});

function ChoiceScreen() {
  const { setCaptureTabs } = useKeyCapture();
  React.useEffect(() => {
    setCaptureTabs(true);
    return () => setCaptureTabs(false);
  }, [setCaptureTabs]);
  return React.createElement(Text, null, 'Choice body');
}

test('the global help/quit hint sits in the header, above the tab bar', async () => {
  const instance = render(
    React.createElement(App, { supervisor: fakeSupervisor('running'), screens: stubScreens() })
  );
  await flush();
  const lines = (instance.lastFrame() ?? '').split('\n');
  const hintLine = lines.findIndex((line) => line.includes('? help · q quit'));
  const tabLine = lines.findIndex((line) => line.includes('1Overview'));
  assert.ok(hintLine >= 0, 'the global hint is rendered');
  assert.ok(tabLine >= 0, 'the tab bar is rendered');
  assert.ok(hintLine < tabLine, 'the hint is above the tab bar, not in the footer');
  instance.unmount();
});

test('an eleventh tab renders without a digit prefix and is reachable by Tab', async () => {
  const screens = [...stubScreens(), {
    key: 'reports',
    label: 'Reports',
    hints: 'reports hints',
    render: () => React.createElement(Text, null, 'Reports body'),
  }];
  // ink-testing-library reports no dimensions, so the shell falls back to
  // its 80x24 default — too narrow for eleven tabs to lay out without
  // wrapping. Declare a realistic desktop size instead.
  const instance = render(
    React.createElement(App, {
      supervisor: fakeSupervisor('running'),
      screens,
      terminal: { columns: 110, rows: 30 },
    })
  );
  await flush();
  const frame = instance.lastFrame() ?? '';
  assert.ok(frame.includes('Reports'), 'eleventh tab rendered');
  assert.ok(!frame.includes('10Reports'), 'no tab is labelled 10');

  // 0 still selects the tenth tab (Tests); the eleventh has no digit key.
  instance.stdin.write('0');
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('Tests body'));

  instance.stdin.write('\t');
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('Reports body'), 'Tab reaches Reports');
  instance.unmount();
});

test('captureTabs keeps digits on the screen while q and ? still reach the shell', async () => {
  let quitCount = 0;
  const screens = [
    { key: 'overview', label: 'Overview', hints: '', render: () => React.createElement(Text, null, 'Overview body') },
    { key: 'setup', label: 'Setup', hints: '', render: () => React.createElement(ChoiceScreen) },
  ];
  const instance = render(
    React.createElement(App, {
      supervisor: fakeSupervisor('stopped'),
      screens,
      onQuit: () => { quitCount += 1; },
    })
  );
  await flush();
  instance.stdin.write('2');
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('Choice body'));

  instance.stdin.write('1');
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('Choice body'), 'digit stays with the screen');
  assert.ok(!(instance.lastFrame() ?? '').includes('Overview body'));

  instance.stdin.write('?');
  await flush();
  assert.ok((instance.lastFrame() ?? '').includes('Help'), 'q/? are not captured');

  instance.stdin.write('?');
  await flush();
  instance.stdin.write('q');
  await flush();
  assert.equal(quitCount, 1, 'q still quits');
  instance.unmount();
});