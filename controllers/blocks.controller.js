// ============================================================
// Block management endpoints (roadmap R4.1)
// ------------------------------------------------------------
// This surface only MANAGES the block list (Settings > Security &
// Privacy renders it). The enforcement itself lives elsewhere on
// purpose, so a refusal can never reveal that a block exists:
//   - controllers/dm.controller.js refuses DM sends into a block with
//     the same 'User not found' 404 a send gives when the recipient
//     does not exist;
//   - services/socket.service.js never delivers a DM to a recipient
//     who has blocked the sender;
//   - services/user.service.js's listUsersExcept (the directory /
//     new-chat picker) excludes both directions, so nobody can see
//     from the list whether they were blocked.
// ============================================================

const {
  findActiveUserById,
} = require('../services/user.service');

const {
  blockUser,
  unblockUser,
  listBlocks,
} = require('../services/block.service');

function listBlockedUsersHandler(req, res) {
  res.json(listBlocks(req.user.id));
}

function blockHandler(req, res) {
  const { user_id } = req.body || {};
  const id = Number(user_id);

  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'user_id required' });
  }

  if (id === req.user.id) {
    return res.status(400).json({ error: "You can't block yourself" });
  }

  const target = findActiveUserById(id);
  if (!target) {
    return res.status(404).json({ error: 'User not found' });
  }

  blockUser(req.user.id, id);
  res.json({ ok: true });
}

// Unblocking an id that was never blocked (or whose account is gone)
// is not an error: the end state the caller asked for — "not blocked"
// — already holds. Same shape as blockHandler's existence check so a
// stale client gets the same 'User not found' it would get anywhere
// else in the API.
function unblockHandler(req, res) {
  const id = Number(req.params.id);

  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'user id required' });
  }

  const target = findActiveUserById(id);
  if (!target) {
    return res.status(404).json({ error: 'User not found' });
  }

  unblockUser(req.user.id, id);
  res.json({ ok: true });
}

module.exports = {
  listBlockedUsersHandler,
  blockHandler,
  unblockHandler,
};