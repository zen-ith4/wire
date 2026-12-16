const express = require('express');

const router = express.Router();

const {
  authenticate,
  adminOnly,
} = require('../middleware/authenticate');

const {
  asyncHandler,
} = require('../middleware/asyncHandler');

// R4.2 report handlers live with the report surface, not in the
// (already large) admin controller.
const {
  listAdminReportsHandler,
  dismissAdminReportHandler,
} = require('../controllers/reports.controller');

const {
  listUsers,
  usernameAudit,
  auditLog,
  credentialStatus,
  clockStatus,
  previewInactiveLegacy,
  closeInactiveLegacy,
  setLegacyLogin,
  createUser,
  transferAdmin,
  deleteUser,
  listFolders,
  createFolder,
  deleteFolder,
  listPermissions,
  grantPermission,
  revokePermission,
  listInvites,
  getConnectInfo,
  createInvite,
  revokeInvite,
  getRegistration,
  setRegistration,
} = require('../controllers/admin.controller');


// Every route below requires authentication + admin access.
router.use(
  authenticate,
  adminOnly
);


// Users
router.get(
  '/users',
  listUsers
);

// createUser is async (bcrypt), so it goes through asyncHandler the
// same way the async auth routes do.
router.post(
  '/users',
  asyncHandler(createUser)
);

// Hand the admin role to another user (the caller becomes a normal user).
// Replaces the old PUT /users/:id/is-admin: there is exactly one admin, so
// the role can only move, never be added or removed on its own.
router.post(
  '/transfer',
  transferAdmin
);

// Read-only audit trail of admin actions.
router.get(
  '/audit',
  auditLog
);

// Roadmap R4.2: user reports. Filing happens on POST /api/reports
// (any signed-in user); listing and resolving are admin-only like
// everything on this router. See controllers/reports.controller.js.
router.get(
  '/reports',
  listAdminReportsHandler
);

router.delete(
  '/reports/:id',
  dismissAdminReportHandler
);

// F12 migration tools
router.get(
  '/usernames/audit',
  usernameAudit
);

router.get(
  '/credentials/status',
  credentialStatus
);

// Roadmap 07.1: read-only raw/effective clock status.
router.get(
  '/clock',
  clockStatus
);

router.get(
  '/credentials/legacy-login/inactive',
  previewInactiveLegacy
);

router.post(
  '/credentials/legacy-login/close-inactive',
  closeInactiveLegacy
);

router.put(
  '/users/:id/legacy-login',
  setLegacyLogin
);

router.delete(
  '/users/:id',
  deleteUser
);


// Folders
router.get(
  '/folders',
  listFolders
);

router.post(
  '/folders',
  createFolder
);

router.delete(
  '/folders/:id',
  deleteFolder
);


// Permissions
router.get(
  '/permissions',
  listPermissions
);

router.post(
  '/permissions',
  grantPermission
);

router.delete(
  '/permissions',
  revokePermission
);


// Roadmap 07.3: registration invites + registration mode.
router.get(
  '/invites',
  listInvites
);

// Roadmap 10.3: read-only connection string + QR card (admin-only). Never
// contains an invite code.
router.get(
  '/connect',
  getConnectInfo
);

// The response carries the plaintext code exactly once; it is never stored.
router.post(
  '/invites',
  createInvite
);

router.post(
  '/invites/:id/revoke',
  revokeInvite
);

router.get(
  '/registration',
  getRegistration
);

router.put(
  '/registration',
  setRegistration
);


module.exports = router;