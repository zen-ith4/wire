module.exports = `
CREATE TABLE IF NOT EXISTS server_clock (
    id INTEGER PRIMARY KEY CHECK (id = 1),

    last_seen INTEGER NOT NULL,

    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`;
