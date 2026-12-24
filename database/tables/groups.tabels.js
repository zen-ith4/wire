module.exports = `
CREATE TABLE IF NOT EXISTS groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,

  name TEXT NOT NULL
    CHECK(length(name) > 0 AND length(name) <= 100),

  -- Roadmap R6.9 (docs/GROUP_INVITES_DESIGN.md): optional group description.
  -- Nullable + application cap of 500 characters (the service trims and
  -- rejects anything longer); empty means "no description" and the client
  -- shows a placeholder, never an error.
  description TEXT,

  avatar_path TEXT,

  -- Informational only (who first created the group). Nullable +
  -- ON DELETE SET NULL so deleting the creator's account never takes
  -- the group with it. Permissions NEVER read this column: the one
  -- real owner is the group_members row with role = 'owner'.
  created_by INTEGER,

  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

  FOREIGN KEY (created_by)
    REFERENCES users(id)
    ON DELETE SET NULL
);
`;
