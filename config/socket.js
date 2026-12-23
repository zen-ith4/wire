const { Server } = require('socket.io');
const { verifySessionToken, tokenVersionMatches } = require('../utils/jwt');
const { checkSession } = require('../services/sessions.service');

const { JWT_SECRET } = require('./constants');
const { getDb } = require('./database');
const { setupDmSocket } = require('../sockets/dm.socket');
const { setupGroupSocket } = require('../sockets/group.socket');
const { setIo } = require('../services/socket.service');
const { checkClientAddress, clientAddressFromRequest } = require('../middleware/ipRestrict');
const { markOnline, markOffline, getOnlineUserIds } = require('../services/presence.service');
const {
  isShowLastSeenEnabled,
  filterVisiblePresenceIds,
  recordLastSeen,
} = require('../services/user.service');

// The bundled Electron client connects from this exact origin (design §10.5,
// matching electron-client/main.js BUNDLED_APP_ORIGIN).
const BUNDLED_APP_ORIGIN = 'wire-bundled://app';

/**
 * Compute the allowed Socket.IO CORS origins.
 *
 * Returns an array of exact-match origin strings. The bundled origin is
 * always included. If CLIENT_URL is set (non-empty, not already the bundled
 * origin), it is included as well. No wildcards, no reflection, no
 * credentials.
 *
 * @param {string|undefined} clientUrl - Value of process.env.CLIENT_URL
 * @returns {string[]}
 */
function allowedSocketOrigins(clientUrl) {
  const origins = [BUNDLED_APP_ORIGIN];
  if (clientUrl && typeof clientUrl === 'string') {
    const trimmed = clientUrl.trim();
    if (trimmed && trimmed !== BUNDLED_APP_ORIGIN) {
      origins.push(trimmed);
    }
  }
  return origins;
}

function setupSocketIO(server) {
  const io = new Server(server, {
    cors: {
      origin: allowedSocketOrigins(process.env.CLIENT_URL),
    },

    // Keep a short amount of connection state so a transient network drop
    // does not unnecessarily lose recoverable Socket.IO events. This is an
    // in-memory optimization and does not replace normal REST/API loading.
    connectionStateRecovery: {
      maxDisconnectionDuration: 2 * 60 * 1000,
      skipMiddlewares: false,
    },

    // Keep heartbeat failures bounded so dead upstream/client connections
    // are detected promptly and presence can be corrected.
    pingInterval: 25000,
    pingTimeout: 20000,

    // Same ALLOWED_SUBNET rule as the HTTP middleware (middleware/ipRestrict.js),
    // applied before any socket handshake. The Socket.IO handshake is a raw
    // HTTP request that bypasses Express, so the client address comes from
    // clientAddressFromRequest(), which honors X-Forwarded-For only under
    // the same trust-proxy rule Express uses.
    //
    // R7.7 (F-007): origin gate. The `cors` option above only decides whether
    // a browser MAY READ the response; without this hook a page from any
    // origin could still open the socket. Browsers always send Origin on
    // the handshake (both transports), so an Origin that is present but not
    // in the allow-list is rejected. A MISSING Origin means a non-browser
    // client (native socket clients, test harnesses), which Socket.IO's own
    // default also admits — rejecting those would break legitimate non-browser
    // use without adding protection the token already provides.
    allowRequest: (req, callback) => {
      if (checkClientAddress(clientAddressFromRequest(req)) !== null) {
        return callback(null, false);
      }

      const origin = req.headers.origin;
      if (typeof origin === 'string' && origin !== '') {
        const host = req.headers.host;
        const sameOrigin =
          typeof host === 'string' &&
          host !== '' &&
          (origin === `http://${host}` || origin === `https://${host}`);
        if (!sameOrigin && !allowedSocketOrigins(process.env.CLIENT_URL).includes(origin)) {
          return callback(null, false);
        }
      }

      callback(null, true);
    },
  });

  // ===== Authentication =====
  io.use((socket, next) => {
    const token = socket.handshake.auth?.token;

    if (!token || typeof token !== 'string') {
      return next(new Error('Authentication required'));
    }

    try {
      // Session tokens only: media tokens and the restricted password-change
      // token (typ: 'pcr') are valid JWTs but must never open a socket.
      const user = verifySessionToken(token);

      if (!user || user.id == null) {
        return next(new Error('Invalid token payload'));
      }

      const account = getDb()
        .prepare('SELECT id, is_active, token_version FROM users WHERE id = ?')
        .get(user.id);

      if (!account || account.is_active === 0) {
        return next(new Error('Account is inactive'));
      }

      // Revoked by a password change (see users.token_version).
      if (!tokenVersionMatches(user, account)) {
        return next(new Error('Invalid or expired token'));
      }

      // Tracked sessions: revoked/expired/missing sid rows reject.
      if (!checkSession(user, account.id).ok) {
        return next(new Error('Invalid or expired token'));
      }

      socket.user = user;
      next();
    } catch (err) {
      // Do not log the token itself. The client receives only a generic
      // authentication error, while the server keeps the useful reason.
      console.warn(`Socket authentication failed (${err.name || 'JWT error'})`);
      next(new Error('Invalid or expired token'));
    }
  });

  setIo(io);

  // ===== Connections =====
  io.on('connection', (socket) => {
    const userId = socket.user.id;

    socket.join(`user:${userId}`);
    socket.join('chat');
    // Per-session room so revoking one session disconnects only it.
    if (typeof socket.user.sid === 'string' && socket.user.sid) {
      socket.join(`session:${socket.user.sid}`);
    }

    console.log(`User ${userId} connected`);

    // Presence: only announce "online" the first time this user's
    // connection count goes from 0 -> 1 (they might have several
    // tabs/devices open — we don't want each one flipping the status).
    // markOnline() itself always ref-counts the real connection; the
    // "Show Last Seen & Online Status" setting only gates whether that
    // change is ever broadcast to anyone else (see filterVisiblePresenceIds
    // below for the snapshot side of the same rule).
    const justCameOnline = markOnline(userId);
    if (justCameOnline && isShowLastSeenEnabled(userId)) {
      socket.to('chat').emit('presence:online', { user_id: userId });
    }

    // A newly-connected client has no way to know who was already
    // online before it connected — Socket.IO events only describe
    // changes going forward — so seed it with the current snapshot.
    // Filtered the same way live events are: a user with presence
    // hidden must never appear online through this endpoint either.
    socket.emit('presence:snapshot', {
      online_user_ids: filterVisiblePresenceIds(getOnlineUserIds()),
    });

    // Register disconnect BEFORE setupDmSocket / setupGroupSocket so that
    // disconnect cleanup still runs even if one of those setups throws.
    socket.on('disconnect', (reason) => {
      console.log(`User ${userId} disconnected (${reason})`);

      const justWentOffline = markOffline(userId);
      if (justWentOffline) {
        // Recorded unconditionally — visibility of this value to other
        // users is enforced at read time (findUserById / getUserProfile),
        // not by refusing to persist it. That way re-enabling the
        // setting later immediately shows an accurate "Last seen".
        const lastSeenAt = recordLastSeen(userId);

        if (isShowLastSeenEnabled(userId)) {
          socket.to('chat').emit('presence:offline', { user_id: userId, last_seen_at: lastSeenAt });
        }
      }
    });

    socket.on('error', (err) => {
      console.error(`Socket error (${userId}): ${err.message}`);
    });

    setupDmSocket(io, socket);
    setupGroupSocket(io, socket);
  });

  return io;
}

module.exports = {
  setupSocketIO,
  allowedSocketOrigins,
  BUNDLED_APP_ORIGIN,
};
