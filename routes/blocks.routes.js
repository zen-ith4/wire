const express = require('express');
const router = express.Router();

const { authenticate } = require('../middleware/authenticate');
const {
  listBlockedUsersHandler,
  blockHandler,
  unblockHandler,
} = require('../controllers/blocks.controller');

// Roadmap R4.1. Enforcement of a block lives in the DM send paths,
// the socket delivery guard and the user directory — never here, so
// this route surface never reveals who blocked whom. See the header
// note in controllers/blocks.controller.js.
router.get(
  '/',
  authenticate,
  listBlockedUsersHandler
);

router.post(
  '/',
  authenticate,
  blockHandler
);

router.delete(
  '/:id',
  authenticate,
  unblockHandler
);

module.exports = router;