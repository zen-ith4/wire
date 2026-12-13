// database/dmMinVersion.js
//
// The one shared scan for the roadmap-05 column drop. Both sides of the
// migration need the same answer:
//   - migrations.js (dropDmE2eeMinVersionColumn): "is it safe to drop?"
//   - backup.js (backupBeforeDmMinVersionDrop): "will the drop run in this
//     boot?" — a backup is taken only when it will.
// Keeping the scan in exactly one place means the backup decision can
// never drift from the drop decision.

const DM_MIN_VERSION_COLUMN = 'dm_e2ee_min_version';

const DM_MIN_VERSION_DROP_TRIGGERS = [
  'trg_users_dm_e2ee_min_version_upd',
  'trg_users_dm_e2ee_min_version_ins',
];

function hasDmMinVersionColumn(db) {
  return db.prepare('PRAGMA table_info(users)').all()
    .some((c) => c.name === DM_MIN_VERSION_COLUMN);
}

/*
 * Everything in sqlite_master whose SQL mentions the column, other than
 * the users table's own definition and the two ratchet triggers the drop
 * removes itself. Any such object (another trigger, a view, an index, a
 * CHECK/generated expression on some other table) blocks the drop.
 */
function dmMinVersionReferences(db) {
  return db.prepare(`
    SELECT type, name, tbl_name FROM sqlite_master
    WHERE sql IS NOT NULL AND instr(sql, 'dm_e2ee_min_version') > 0
  `).all().filter((row) =>
    !(row.type === 'table' && row.name === 'users') &&
    !(row.type === 'trigger' && DM_MIN_VERSION_DROP_TRIGGERS.includes(row.name))
  );
}

/** True when this boot will actually drop the column (present, unreferenced). */
function dmMinVersionDropWillRun(db) {
  return hasDmMinVersionColumn(db) && dmMinVersionReferences(db).length === 0;
}

module.exports = {
  DM_MIN_VERSION_COLUMN,
  DM_MIN_VERSION_DROP_TRIGGERS,
  hasDmMinVersionColumn,
  dmMinVersionReferences,
  dmMinVersionDropWillRun,
};
