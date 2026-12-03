'use strict';

/**
 * Shared environment builder for a REAL wire server child process.
 *
 * Used by the bundled E2E harness (electron-client/e2e/run-e2e-test.js,
 * sessions E and F) AND by the Stage 2 T5/T6 .env tests, so the harness and
 * the tests exercise the SAME env-building code (no drift).
 *
 * Convention: "unset" CLIENT_URL is represented as the empty string ('').
 * dotenv (server.js) never overrides an already-set process.env key, so an
 * explicit CLIENT_URL='' in the child env wins over any CLIENT_URL in a .env
 * file the server loads from its cwd.
 */

const path = require('path');
const fs = require('fs');

function buildServerEnv({ port, clientUrl, work, extraEnv } = {}) {
  const dirs = {
    db: path.join(work, 'db'),
    ud: path.join(work, 'user-data'),
    tmp: path.join(work, 'tmp'),
    chat: path.join(work, 'chat-uploads'),
    dm: path.join(work, 'dm-uploads'),
    group: path.join(work, 'group-uploads'),
    avatars: path.join(work, 'avatars'),
    banners: path.join(work, 'banners'),
  };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });

  const env = {
    ...process.env,
    NODE_ENV: 'development',
    PORT: String(port),
    HOST: '127.0.0.1',
    SETUP_COMPLETED: 'true',
    GROUPS_ENABLED: 'true',
    EMAIL_ENABLED: 'false',
    CSP_ENFORCE: 'false',
    ALLOWED_SUBNET: '127.0.0.1/32',
    DEFAULT_ADMIN_USER: '',
    DEFAULT_ADMIN_PASS: '',
    DB_PATH: path.join(dirs.db, 'wire.db'),
    USER_DATA_ROOT: dirs.ud,
    TMPDIR: dirs.tmp,
    CHAT_UPLOAD_DIR: dirs.chat,
    DM_UPLOAD_DIR: dirs.dm,
    GROUP_UPLOAD_DIR: dirs.group,
    AVATAR_DIR: dirs.avatars,
    BANNER_DIR: dirs.banners,
    JWT_SECRET: 'e2e-bundled-jwt-secret-0123456789abcdef0123456789abcdef',
    EMAIL_VERIFICATION_SECRET: 'e2e-bundled-email-secret-0123456789abcdef0123456789abcdef',
    CLIENT_URL: clientUrl,
    USE_HTTPS: 'false',
    ...(extraEnv || {}),
  };
  // A Wayland session leaking in makes the child exit early; the harness forces
  // X11 under xvfb, so drop it here too.
  delete env.WAYLAND_DISPLAY;

  return { env, dirs };
}

module.exports = { buildServerEnv };