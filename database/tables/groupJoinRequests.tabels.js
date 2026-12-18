// Roadmap R6.9 (docs/GROUP_INVITES_DESIGN.md): pending join requests created
// by approve-policy invite links. One pending request per
// (group_id, requester_id) is enforced in the service (a guarded INSERT ...
// WHERE NOT EXISTS), not by a unique index — declined rows keep their history
// and must not block a new request from the same person.
//
// Approval is the ordinary addMember path plus this row flipping to
// 'approved'; the requester receives sender keys through the existing
// rotation mechanism exactly like an admin-added member (the server never
// hands existing Sender Keys to anyone).

module.exports = `
CREATE TABLE IF NOT EXISTS group_join_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,

    group_id INTEGER NOT NULL,

    requester_id INTEGER NOT NULL,

    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'approved', 'declined')),

    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

    decided_by INTEGER,

    decided_at INTEGER,

    FOREIGN KEY (group_id) REFERENCES groups(id) ON DELETE CASCADE,
    FOREIGN KEY (requester_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (decided_by) REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_group_join_requests_group_status
ON group_join_requests(group_id, status);

CREATE INDEX IF NOT EXISTS idx_group_join_requests_requester
ON group_join_requests(requester_id);
`;