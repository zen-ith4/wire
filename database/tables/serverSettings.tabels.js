// Roadmap 07.3: app-wide settings, the first general-purpose settings
// mechanism on this server (there was none before; `server_clock` is the
// only pre-existing runtime-state table and this follows its singleton
// shape). Additive new table.

module.exports = `
CREATE TABLE IF NOT EXISTS server_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),

    registration_mode TEXT NOT NULL DEFAULT 'open'
        CHECK (registration_mode IN ('open', 'invite', 'closed')),

    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`;