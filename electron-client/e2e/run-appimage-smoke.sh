#!/bin/bash
# Launch a packaged AppImage under an isolated HOME, D-Bus session and
# throwaway unlocked gnome-keyring. This script wraps Electron in xvfb-run.
# No user profile, keyring, database, .env or real AppImage is touched.

set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "Usage: e2e/run-appimage-smoke.sh <AppImage> <asar-list.txt>" >&2
  exit 2
fi

APPIMAGE_PATH="$(realpath "$1")"
ASAR_LIST_PATH="$(realpath "$2")"
HERE="$(cd "$(dirname "$0")" && pwd)"
TMP="$(mktemp -d /tmp/wire-appimage-smoke-XXXXXX)"
export HOME="$TMP/home"
export XDG_RUNTIME_DIR="$TMP/run"
export XDG_DATA_HOME="$HOME/.local/share"
export XDG_CONFIG_HOME="$HOME/.config"
export XDG_CACHE_HOME="$HOME/.cache"
export E2E_KEYRING_PASSWORD="wire-appimage-smoke-throwaway-keyring"
mkdir -p "$HOME" "$XDG_RUNTIME_DIR" "$XDG_DATA_HOME" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME"
chmod 700 "$XDG_RUNTIME_DIR"
unset WAYLAND_DISPLAY DISPLAY
export XDG_SESSION_TYPE=x11

cleanup() {
  # Match only the daemon associated with this unique runtime directory.
  for pid in $(pgrep -f "[g]nome-keyring-daemon.*$XDG_RUNTIME_DIR" 2>/dev/null || true); do
    kill "$pid" 2>/dev/null || true
  done
  if [[ "$TMP" == /tmp/wire-appimage-smoke-?????? ]] && [ "$(realpath "$TMP")" = "$TMP" ]; then
    rm -rf -- "$TMP"
  else
    echo "Refusing to remove unexpected smoke directory: $TMP" >&2
  fi
}
trap cleanup EXIT INT TERM

xvfb-run -a dbus-run-session -- bash -s "$HERE" "$APPIMAGE_PATH" "$ASAR_LIST_PATH" <<'INNER'
set -euo pipefail
HERE="$1"
APPIMAGE_PATH="$2"
ASAR_LIST_PATH="$3"

printf '%s' "$E2E_KEYRING_PASSWORD" | gnome-keyring-daemon --unlock --components=secrets
echo "[keyring] throwaway keyring unlocked (HOME=$HOME, runtime=$XDG_RUNTIME_DIR)"
E2E_PASSWORD_STORE=gnome-libsecret timeout -k 10 120 \
  node "$HERE/smoke-packaged-appimage.mjs" "$APPIMAGE_PATH" "$ASAR_LIST_PATH"
INNER

exit $?
