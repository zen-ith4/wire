const express = require('express');
const router = express.Router();

const { authenticate } = require('../middleware/authenticate');
const { reportLimiter } = require('../middleware/rateLimiter');
const { reportHandler } = require('../controllers/reports.controller');

// Roadmap R4.2. Filing a report is the ONLY user-facing surface —
// listing and resolving reports are admin-only and live in
// routes/admin.routes.js behind adminOnly. See the header note in
// controllers/reports.controller.js for the D4 evidence policy.
router.post(
  '/',
  authenticate,
  reportLimiter,
  reportHandler
);

module.exports = router;