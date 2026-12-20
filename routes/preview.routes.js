const express = require('express');
const router = express.Router();

const { authenticate } = require('../middleware/authenticate');
const { asyncHandler } = require('../middleware/asyncHandler');
const { previewLimiter } = require('../middleware/rateLimiter');

const { getPreviewHandler } = require('../controllers/preview.controller');

// Link previews (R6.6): authenticated, rate-limited fetch proxy.
// Session-auth only — the client needs a logged-in session to ask.
router.post('/', authenticate, previewLimiter, asyncHandler(getPreviewHandler));

module.exports = router;
