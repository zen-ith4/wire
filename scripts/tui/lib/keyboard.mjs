// scripts/tui/lib/keyboard.mjs
//
// Screens that own a text input (the Logs search box, later the wizard's
// fields) must temporarily swallow the shell's global keys — otherwise
// typing a digit in a search query would jump tabs. App provides this
// context; screens flip `setCapture(true)` while their input is open, and
// App's own useInput returns early while capture is on.

import { createContext, useContext } from 'react';

export const KeyCaptureContext = createContext({
  capture: false,
  setCapture: () => {},
});

export function useKeyCapture() {
  return useContext(KeyCaptureContext);
}