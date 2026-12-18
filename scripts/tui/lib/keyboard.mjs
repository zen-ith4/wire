// scripts/tui/lib/keyboard.mjs
//
// Screens that own a text input (the Logs search box, later the wizard's
// fields) must temporarily swallow the shell's global keys — otherwise
// typing a digit in a search query would jump tabs. App provides this
// context; screens flip `setCapture(true)` while their input is open, and
// App's own useInput returns early while capture is on.

import { createContext, useContext } from 'react';

// `capture` is for a real text field: every non-shell key (q, ?, digits) is
// typed, so the shell must ignore all of its global keys.
// `captureTabs` is for a screen with choice keys (Setup's "1 or 2"): digits
// and Tab/arrows belong to the screen, but q/? still reach the shell.
export const KeyCaptureContext = createContext({
  capture: false,
  setCapture: () => {},
  captureTabs: false,
  setCaptureTabs: () => {},
});

export function useKeyCapture() {
  return useContext(KeyCaptureContext);
}