// services/expirySweeper.js
//
// Roadmap R6.3 (docs/DISAPPEARING_MESSAGES_DESIGN.md, section 5.3):
// the disappearing-message sweeper. Every tick it deletes message rows
// whose expires_at has passed, together with their attachment files
// and their reaction rows, then emits the EXISTING deletion events so
// every device converges without knowing about expiry at all:
//
//   DM:     dm-message-deleted to both participants
//   Group:  group-message-deleted to every current member
//
// Old clients already handle both events and already run their cache-
// purge sequences on them, which is why expiry works on clients that
// never heard of timers. The sweeper is the authoritative cleanup;
// clients also hide locally at expiry (public/js/chat), the sweeper
// being the backstop for devices that were offline.
//
// Shape mirrors the two existing sweepers (services/report.service.js
// startReportSweeper, services/groupKdm.service.js startDevicePruner):
// boot sweep + interval, unref'd timer, try/catch per tick, exported
// start function with an idempotence guard.
//
// The server never trusts client-supplied metadata, and expiry is no
// exception: expires_at is stamped server-side at insert
// (services/dm.service.js / groupMessages.service.js) from the
// conversation timer (services/conversationTimers.service.js), so
// there is nothing client-provided to spoof here.

const path = require('node:path');
const fs = require('node:fs');

const { getDb } = require('../config/database');
const constants = require('../config/constants');
const clock = require('../utils/clock');
const sockets = require('./socket.service');
const groupsService = require('./groups.service');
const conversationTimers = require('./conversationTimers.service');
const { purgeExpiredSessions } = require('./sessions.service');

// Per-tick batch cap per table: one sweep can never hog the
// transaction or the emit loop, and a backlog drains in bounded steps
// instead of one unbounded query.
const MAX_BATCH = 1000;

// Unlink tolerance, same as controllers/dm.controller.js's attachment
// removal: a file already gone is "gone", not an error.
function unlinkQuietly(filePath) {
  if (!filePath) return;
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.error('[expiry] failed to unlink attachment:', err.message);
    }
  }
}

// Variable-length IN list as bound parameters — the ids come from the
// database, but bound values keep this honest without relying on that.
function inList(ids) {
  return ids.map(() => '?').join(',');
}

function selectExpired(table, columns) {
  return getDb()
    .prepare(
      `SELECT ${columns} FROM ${table}
       WHERE expires_at IS NOT NULL AND expires_at <= ?
       ORDER BY expires_at ASC
       LIMIT ${MAX_BATCH}`
    )
    .all(clock.effectiveNowMs());
}

/**
 * Delete expired DM rows (files, reactions, rows) and notify both
 * participants with the existing dm-message-deleted event.
 *
 * Files are unlinked AFTER the transaction commits — the same order
 * controllers/dm.controller.js deleteMessage uses, so a client that
 * re-fetches after the delete can never see a row pointing at a file
 * the server is still deleting.
 *
 * @returns {number} rows deleted
 */
function sweepDmBatch() {
  const db = getDb();
  const rows = selectExpired('direct_messages', 'id, sender_id, recipient_id, attachment_path');
  if (rows.length === 0) return 0;

  const ids = rows.map((r) => r.id);
  const paths = rows.map((r) => r.attachment_path).filter(Boolean);

  db.transaction(() => {
    db.prepare(
      `DELETE FROM message_reactions WHERE message_type = 'dm' AND message_id IN (${inList(ids)})`
    ).run(ids);
    db.prepare(
      `DELETE FROM direct_messages WHERE id IN (${inList(ids)})`
    ).run(ids);
  })();

  for (const row of rows) {
    // The file lives under DM_UPLOAD_DIR as a bare filename.
    if (row.attachment_path) {
      unlinkQuietly(path.join(constants.DM_UPLOAD_DIR, row.attachment_path));
    }
    sockets.emitDirectMessageDeleted({
      id: row.id,
      sender_id: row.sender_id,
      recipient_id: row.recipient_id,
    });
  }

  return rows.length;
}

/**
 * Delete expired group message rows (files, reactions, rows) and
 * notify every current member per group with the existing
 * group-message-deleted event. Member ids are read once per group
 * after the transaction (the same fan-out shape the manual delete
 * handler uses).
 *
 * @returns {number} rows deleted
 */
function sweepGroupBatch() {
  const db = getDb();
  const rows = selectExpired('group_messages', 'id, group_id, attachment_path');
  if (rows.length === 0) return 0;

  const ids = rows.map((r) => r.id);
  const paths = rows.map((r) => r.attachment_path).filter(Boolean);

  db.transaction(() => {
    db.prepare(
      `DELETE FROM message_reactions WHERE message_type = 'group' AND message_id IN (${inList(ids)})`
    ).run(ids);
    db.prepare(
      `DELETE FROM group_messages WHERE id IN (${inList(ids)})`
    ).run(ids);
  })();

  // One member lookup per distinct group, reused across its rows.
  const memberIdsByGroup = new Map();
  for (const row of rows) {
    if (row.attachment_path) {
      unlinkQuietly(path.join(constants.GROUP_UPLOAD_DIR, row.attachment_path));
    }
    if (!memberIdsByGroup.has(row.group_id)) {
      memberIdsByGroup.set(row.group_id, groupsService.getMemberUserIds(row.group_id));
    }
    // Same payload shape as controllers/groups.controller.js's manual
    // delete: { id, group_id } — clients match by id.
    sockets.emitGroupMessageDeleted(
      row.group_id,
      { id: row.id, group_id: row.group_id },
      memberIdsByGroup.get(row.group_id)
    );
  }

  return rows.length;
}

/**
 * One sweep pass: DM batch + group batch, each bounded by MAX_BATCH.
 * @param {function} [log] optional sink for the summary line (defaults to console)
 * @returns {{dm: number, group: number}}
 */
function sweepExpiredMessages(log = console.log) {
  // Sessions: purge expired/revoked rows on the same periodic tick.
  purgeExpiredSessions();
  const dm = sweepDmBatch();
  const group = sweepGroupBatch();
  if (dm > 0 || group > 0) {
    log(`[expiry] swept ${dm} dm and ${group} group messages`);
  }
  return { dm, group };
}

let sweepTimer = null;

/**
 * Boot sweep + a repeat every intervalMs — the report/groupKdm
 * sweeper shape: sweep immediately on boot (a server that was down
 * past someone's timer sweeps on first boot, not a sweep later),
 * then repeat; unref'd so it never holds the process open. Idempotent:
 * a second call starts nothing.
 */
function startExpirySweeper(intervalMs = 60 * 1000) {
  if (sweepTimer) return;

  try {
    sweepExpiredMessages();
  } catch (e) {
    console.error('[expiry] sweep failed', e);
  }

  sweepTimer = setInterval(() => {
    try {
      sweepExpiredMessages();
    } catch (e) {
      console.error('[expiry] sweep failed', e);
    }
  }, intervalMs);

  sweepTimer.unref?.();
}

module.exports = {
  MAX_BATCH,
  sweepExpiredMessages,
  startExpirySweeper,
};