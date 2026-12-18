// Group invite links + join requests + description (roadmap R6.9, decision
// D6). Real temp SQLite database, real controllers and services, real
// Socket.IO server (its emits are recorded, not delivered).
//
// Covers the design in docs/GROUP_INVITES_DESIGN.md:
//   - link creation is elevated-only, the raw code is stored nowhere
//   - direct-mode join adds the member immediately, bumps key_epoch and
//     emits 'added' (the server never hands existing Sender Keys out)
//   - approve-mode join records a pending request and notifies elevated
//     members only; approval runs the same addMember path
//   - unknown / revoked / expired / used-up links are ONE indistinguishable
//     failure; a pending request refuses duplicates WITHOUT consuming a use
//   - description: elevated-only, trimmed, capped, empty stored as NULL
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-group-invites-'));
const GROUP_DIR = path.join(tmp, 'group');
fs.mkdirSync(GROUP_DIR, { recursive: true });
Object.assign(process.env, {
  NODE_ENV: 'development',
  HOST: '127.0.0.1',
  GROUPS_ENABLED: 'true',
  DB_PATH: path.join(tmp, 'test.db'),
  USER_DATA_ROOT: path.join(tmp, 'user-data'),
  CHAT_UPLOAD_DIR: path.join(tmp, 'chat'),
  DM_UPLOAD_DIR: path.join(tmp, 'dm'),
  AVATAR_DIR: path.join(tmp, 'avatars'),
  BANNER_DIR: path.join(tmp, 'banners'),
  GROUP_UPLOAD_DIR: GROUP_DIR,
});
delete process.env.JWT_SECRET;

const { initDatabase, getDb } = require(path.join(ROOT, 'config', 'database.js'));
const { setupSocketIO } = require(path.join(ROOT, 'config', 'socket.js'));
const groupsController = require(path.join(ROOT, 'controllers', 'groups.controller.js'));
const groupInvites = require(path.join(ROOT, 'services', 'groupInvite.service.js'));

const {
  createInviteLinkHandler,
  listInviteLinksHandler,
  revokeInviteLinkHandler,
  joinInviteLinkHandler,
  listJoinRequestsHandler,
  approveJoinRequestHandler,
  declineJoinRequestHandler,
  setGroupDescriptionHandler,
} = groupsController;

const HASH = 'x'.repeat(60);
const KDF_SALT = Buffer.alloc(16, 1).toString('base64');

let httpServer;
let io;
let emitted = [];
let userCounter = 0;

before(async () => {
  initDatabase();

  httpServer = http.createServer();
  io = setupSocketIO(httpServer);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));

  // Record what would be emitted to which user room instead of delivering it.
  io.to = (room) => ({ emit: (event, payload) => emitted.push({ room, event, payload }) });
});

after(async () => {
  io.close();
  await new Promise((resolve) => httpServer.close(resolve));
  getDb().close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ---------- helpers ----------

function makeUser() {
  const n = ++userCounter;
  return Number(getDb().prepare(`
    INSERT INTO users (username, email, password_hash, auth_scheme, kdf_salt, kdf_iterations, is_admin, is_active, email_verified)
    VALUES (?, ?, ?, 2, ?, 600000, 0, 1, 1)
  `).run(`inv_u${n}`, `inv_u${n}@example.test`, HASH, KDF_SALT).lastInsertRowid);
}

function makeGroup(owner, extra = []) {
  const db = getDb();
  const groupId = Number(db.prepare(`
    INSERT INTO groups (name, created_by) VALUES ('inv group', ?)
  `).run(owner).lastInsertRowid);

  db.prepare(`
    INSERT INTO group_members (group_id, user_id, role, joined_at)
    VALUES (?, ?, 'owner', '2024-01-01 00:00:00')
  `).run(groupId, owner);

  for (const [userId, role] of extra) {
    db.prepare(`
      INSERT INTO group_members (group_id, user_id, role, joined_at)
      VALUES (?, ?, ?, '2024-01-01 00:00:01')
    `).run(groupId, userId, role);
  }
  return groupId;
}

function roles(groupId) {
  return Object.fromEntries(
    getDb().prepare('SELECT user_id, role FROM group_members WHERE group_id = ?')
      .all(groupId).map((r) => [r.user_id, r.role])
  );
}

function epoch(groupId) {
  return getDb().prepare('SELECT MAX(key_epoch) e FROM group_members WHERE group_id = ?')
    .get(groupId).e;
}

function call(handler, { as, username = 'u', params = {}, body = {} }) {
  let status = 200;
  let payload;
  const res = {
    status(code) { status = code; return this; },
    json(p) { payload = p; return this; },
    setHeader() { return this; },
    end() { return this; },
  };
  handler({ user: { id: as, username }, params, body }, res);
  return { status, body: payload };
}

function createLink(as, groupId, policy, extra = {}) {
  return call(createInviteLinkHandler, {
    as,
    params: { groupId: String(groupId) },
    body: { policy, ...extra },
  });
}

// ---------- link creation ----------

test('owner creates a link; the raw code is stored nowhere', () => {
  const owner = makeUser();
  const g = makeGroup(owner);

  const created = createLink(owner, g, 'approve', { label: 'team link', max_uses: 5 });
  assert.equal(created.status, 200);
  assert.equal(created.body.policy, 'approve');
  assert.equal(created.body.max_uses, 5);
  assert.equal(created.body.label, 'team link');

  // 43-char base64url code, exactly the registration-invite format.
  assert.match(created.body.code, /^[A-Za-z0-9_-]{43}$/);

  // Only the SHA-256 hash lives in the database.
  const rows = getDb().prepare('SELECT code_hash FROM group_invites WHERE group_id = ?').all(g);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].code_hash, groupInvites.hashGroupInviteCode(created.body.code));
  assert.notEqual(rows[0].code_hash, created.body.code);

  // The list never contains codes.
  const listed = call(listInviteLinksHandler, { as: owner, params: { groupId: String(g) } });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.invites.length, 1);
  assert.ok(!('code' in listed.body.invites[0]), 'the list never carries the code');
  assert.equal(listed.body.invites[0].policy, 'approve');
  assert.equal(listed.body.invites[0].label, 'team link');
});

test('a plain member cannot create, list or revoke links', () => {
  const owner = makeUser(), member = makeUser();
  const g = makeGroup(owner);

  const created = createLink(owner, g, 'direct');
  assert.equal(created.status, 200);

  const asMember = createLink(member, g, 'direct');
  assert.equal(asMember.status, 403);

  const list = call(listInviteLinksHandler, { as: member, params: { groupId: String(g) } });
  assert.equal(list.status, 403);

  const revoked = call(revokeInviteLinkHandler, {
    as: member,
    params: { groupId: String(g), inviteId: String(created.body.id) },
  });
  assert.equal(revoked.status, 403);
});

test('invalid policy / max uses / expiry are refused', () => {
  const owner = makeUser();
  const g = makeGroup(owner);

  assert.equal(createLink(owner, g, 'sometimes').status, 400);
  assert.equal(createLink(owner, g, 'direct', { max_uses: 0 }).status, 400);
  assert.equal(createLink(owner, g, 'direct', { max_uses: 999999 }).status, 400);
  assert.equal(createLink(owner, g, 'direct', { expires_in_seconds: 0 }).status, 400);
  assert.equal(createLink(owner, g, 'direct', { expires_in_seconds: 'tomorrow' }).status, 400);
});

// ---------- direct join ----------

test('a direct link joins immediately, bumps the epoch and emits added', () => {
  const owner = makeUser(), joiner = makeUser();
  const g = makeGroup(owner);

  const created = createLink(owner, g, 'direct');
  assert.equal(created.status, 200);

  const before = epoch(g);
  emitted = [];

  const joined = call(joinInviteLinkHandler, {
    as: joiner, username: 'inv_joiner',
    body: { token: created.body.code },
  });
  assert.equal(joined.status, 200);
  assert.equal(joined.body.joined, true);
  assert.equal(joined.body.group_id, g);

  // Membership landed at the group's epoch; everyone else was told.
  assert.ok(roles(g)[joiner], 'the joiner is a member');
  assert.equal(epoch(g), before + 1, 'the epoch moved exactly once');

  // emitToUsers fans out per user room, so a two-person group produces one
  // entry per member room (owner + joiner) for the same payload.
  const added = emitted.filter((e) => e.event === 'group:membership-changed' && e.payload?.type === 'added');
  assert.ok(added.length >= 1);
  for (const e of added) {
    assert.deepEqual(e.payload.user_ids, [joiner]);
    assert.equal(e.payload.by_user_id, joiner);
  }
  assert.ok(added.some((e) => e.room.includes(String(owner))), 'the owner room was told');
});

test('re-joining via the same link is idempotent and consumes nothing', () => {
  const owner = makeUser(), joiner = makeUser();
  const g = makeGroup(owner);

  const created = createLink(owner, g, 'direct', { max_uses: 1 });
  const first = call(joinInviteLinkHandler, { as: joiner, body: { token: created.body.code } });
  assert.equal(first.status, 200);

  const usesAfterFirst = getDb().prepare('SELECT uses FROM group_invites WHERE id = ?').get(created.body.id).uses;
  const again = call(joinInviteLinkHandler, { as: joiner, body: { token: created.body.code } });
  assert.equal(again.status, 200);
  assert.equal(again.body.joined, true);

  const usesAfterSecond = getDb().prepare('SELECT uses FROM group_invites WHERE id = ?').get(created.body.id).uses;
  assert.equal(usesAfterSecond, usesAfterFirst, 'an already-member join consumes no use');
});

test('a used-up direct link is the same failure as an unknown one', () => {
  const owner = makeUser(), joiner = makeUser(), other = makeUser();
  const g = makeGroup(owner);

  const created = createLink(owner, g, 'direct', { max_uses: 1 });
  assert.equal(call(joinInviteLinkHandler, { as: joiner, body: { token: created.body.code } }).status, 200);

  const exhausted = call(joinInviteLinkHandler, { as: other, body: { token: created.body.code } });
  const unknown = call(joinInviteLinkHandler, { as: other, body: { token: 'x'.repeat(43) } });

  // One indistinguishable failure: same status, same error text.
  assert.equal(exhausted.status, 404);
  assert.equal(unknown.status, 404);
  assert.equal(exhausted.body.error, unknown.body.error);
});

test('a revoked link refuses with the same failure', () => {
  const owner = makeUser(), joiner = makeUser();
  const g = makeGroup(owner);

  const created = createLink(owner, g, 'direct');
  const revoked = call(revokeInviteLinkHandler, {
    as: owner, params: { groupId: String(g), inviteId: String(created.body.id) },
  });
  assert.equal(revoked.status, 200);

  const after = call(joinInviteLinkHandler, { as: joiner, body: { token: created.body.code } });
  assert.equal(after.status, 404);
  assert.equal(after.body.error, 'Invalid invite link');
});

test('an expired link refuses (effective clock)', () => {
  const owner = makeUser(), joiner = makeUser();
  const g = makeGroup(owner);

  const created = createLink(owner, g, 'direct');

  // Backdate the expiry instead of waiting: the guarded UPDATE compares
  // against effectiveNowMs(), so anything in the past is expired.
  getDb().prepare('UPDATE group_invites SET expires_at = ? WHERE id = ?')
    .run(groupInvites.__pastMs ? groupInvites.__pastMs() : Date.now() - 60_000, created.body.id);

  const after = call(joinInviteLinkHandler, { as: joiner, body: { token: created.body.code } });
  assert.equal(after.status, 404);
  assert.equal(after.body.error, 'Invalid invite link');
});

// ---------- approve join ----------

test('an approve link records a request and tells elevated members only', () => {
  const owner = makeUser(), admin = makeUser(), member = makeUser(), joiner = makeUser();
  const g = makeGroup(owner, [[admin, 'admin'], [member, 'member']]);

  const created = createLink(owner, g, 'approve');
  emitted = [];

  const requested = call(joinInviteLinkHandler, {
    as: joiner, username: 'inv_joiner',
    body: { token: created.body.code },
  });
  assert.equal(requested.status, 200);
  assert.equal(requested.body.requested, true);
  assert.equal(requested.body.group_name, 'inv group');

  // A pending row exists; nobody joined.
  const pending = getDb().prepare(
    `SELECT id, requester_id, status FROM group_join_requests WHERE group_id = ? AND status = 'pending'`
  ).all(g);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].requester_id, joiner);
  assert.ok(!roles(g)[joiner], 'approval is required, nothing joined');

  // The elevated members were notified; the plain member was not.
  // emitToUsers fans out per user room: owner + admin = two entries.
  const notified = emitted.filter((e) => e.event === 'group:join-request');
  assert.equal(notified.length, 2, 'exactly the two elevated members were notified');
  const rooms = notified.map((e) => e.room);
  assert.ok(rooms.some((r) => r.includes(String(owner))), 'owner room notified');
  assert.ok(rooms.some((r) => r.includes(String(admin))), 'admin room notified');
  assert.ok(!rooms.some((r) => r.includes(String(member))), 'plain member NOT notified');
  for (const e of notified) {
    assert.equal(e.payload.requester_id, joiner);
    assert.equal(e.payload.requester_username, 'inv_joiner');
  }
});

test('a duplicate presentation of an approve link refuses without consuming a use', () => {
  const owner = makeUser(), joiner = makeUser();
  const g = makeGroup(owner);

  const created = createLink(owner, g, 'approve', { max_uses: 1 });
  call(joinInviteLinkHandler, { as: joiner, body: { token: created.body.code } });

  const again = call(joinInviteLinkHandler, { as: joiner, body: { token: created.body.code } });
  assert.equal(again.status, 409);

  // The refused duplicate did NOT burn the only use slot.
  const uses = getDb().prepare('SELECT uses FROM group_invites WHERE id = ?').get(created.body.id).uses;
  assert.equal(uses, 1, 'the first presentation consumed the single use; the duplicate consumed none');
});

test('approval adds the member, bumps the epoch and emits added', () => {
  const owner = makeUser(), joiner = makeUser();
  const g = makeGroup(owner);

  const created = createLink(owner, g, 'approve');
  call(joinInviteLinkHandler, { as: joiner, body: { token: created.body.code } });

  const requestId = getDb().prepare(
    `SELECT id FROM group_join_requests WHERE group_id = ? AND requester_id = ? AND status = 'pending'`
  ).get(g, joiner).id;

  const before = epoch(g);
  emitted = [];

  const approved = call(approveJoinRequestHandler, {
    as: owner, params: { groupId: String(g), requestId: String(requestId) },
  });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.user_id, joiner);

  assert.ok(roles(g)[joiner], 'the requester is now a member');
  assert.equal(epoch(g), before + 1, 'the epoch moved exactly once');

  // emitToUsers fans out per user room: owner + joiner = two entries.
  const added = emitted.filter((e) => e.event === 'group:membership-changed' && e.payload?.type === 'added');
  assert.equal(added.length, 2);
  for (const e of added) {
    assert.deepEqual(e.payload.user_ids, [joiner]);
    assert.equal(e.payload.by_user_id, owner, 'the approver is recorded as the adder');
  }
});

test('a plain member cannot list, approve or decline requests', () => {
  const owner = makeUser(), member = makeUser(), joiner = makeUser();
  const g = makeGroup(owner, [[member, 'member']]);

  const created = createLink(owner, g, 'approve');
  call(joinInviteLinkHandler, { as: joiner, body: { token: created.body.code } });

  const requestId = getDb().prepare(
    `SELECT id FROM group_join_requests WHERE group_id = ? AND status = 'pending'`
  ).get(g).id;

  const list = call(listJoinRequestsHandler, { as: member, params: { groupId: String(g) } });
  assert.equal(list.status, 403);

  const approve = call(approveJoinRequestHandler, {
    as: member, params: { groupId: String(g), requestId: String(requestId) },
  });
  assert.equal(approve.status, 403);

  const decline = call(declineJoinRequestHandler, {
    as: member, params: { groupId: String(g), requestId: String(requestId) },
  });
  assert.equal(decline.status, 403);
});

test('declining leaves the group unjoined and allows a fresh request', () => {
  const owner = makeUser(), joiner = makeUser();
  const g = makeGroup(owner);

  const created = createLink(owner, g, 'approve');
  call(joinInviteLinkHandler, { as: joiner, body: { token: created.body.code } });

  const requestId = getDb().prepare(
    `SELECT id FROM group_join_requests WHERE group_id = ? AND status = 'pending'`
  ).get(g).id;

  const declined = call(declineJoinRequestHandler, {
    as: owner, params: { groupId: String(g), requestId: String(requestId) },
  });
  assert.equal(declined.status, 200);
  assert.ok(!roles(g)[joiner], 'declining does not join anyone');

  // A declined request does not block a new one.
  const again = call(joinInviteLinkHandler, { as: joiner, body: { token: created.body.code } });
  assert.equal(again.status, 200);
  assert.equal(again.body.requested, true);

  // A stale (already-decided) request cannot be re-approved.
  const stale = call(approveJoinRequestHandler, {
    as: owner, params: { groupId: String(g), requestId: String(requestId) },
  });
  assert.equal(stale.status, 409);
});

// ---------- description ----------

test('description: elevated-only, trimmed, capped, empty stored as NULL', () => {
  const owner = makeUser(), member = makeUser();
  const g = makeGroup(owner, [[member, 'member']]);

  const denied = call(setGroupDescriptionHandler, {
    as: member, params: { groupId: String(g) }, body: { description: 'nope' },
  });
  assert.equal(denied.status, 403);

  const saved = call(setGroupDescriptionHandler, {
    as: owner, params: { groupId: String(g) }, body: { description: '  a plan for the team  ' },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.description, 'a plan for the team', 'trimmed on save');
  assert.equal(getDb().prepare('SELECT description FROM groups WHERE id = ?').get(g).description, 'a plan for the team');

  const cleared = call(setGroupDescriptionHandler, {
    as: owner, params: { groupId: String(g) }, body: { description: '   ' },
  });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.description, null);
  assert.equal(getDb().prepare('SELECT description FROM groups WHERE id = ?').get(g).description, null);

  const tooLong = call(setGroupDescriptionHandler, {
    as: owner, params: { groupId: String(g) }, body: { description: 'x'.repeat(501) },
  });
  assert.equal(tooLong.status, 400);

  // A rename never has to carry it, and a group list carries it.
  // listGroupsHandler answers with the bare array (listGroupsForUser).
  const { listGroupsHandler } = groupsController;
  const list = call(listGroupsHandler, { as: owner, params: {}, body: {} });
  assert.equal(list.status, 200);
  assert.ok(Array.isArray(list.body), 'the list is a bare array');
  const row = list.body.find((x) => x.id === g);
  assert.ok(row, 'the group appears in my list');
  assert.equal(row.description, null, 'empty description travels as null');
  assert.equal('description' in row, true, 'the column is part of every group row');
});