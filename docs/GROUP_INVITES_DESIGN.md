# Group description + invite links (R6.9, decision D6)

Roadmap item R6.9 (P3, L, F-013): groups gain a `description`, and members
with elevated roles can create shareable invite links. Decision D6 is decided
and binding here: **per-link policy, both modes**. The creator of each link
chooses whether joiners need approval or join directly, and the policy is
stored and enforced server-side per link.

This document is the design of record for the item. Test references are named
(file + test title); `tests/docs-claims.test.mjs` checks every citation still
resolves.

## 1. The constraint that shapes everything: sender keys are client-driven

Groups distribute sender keys client-side: existing members rotate their
sender-key groups whenever membership changes and re-wrap the key for the new
member, then deliver KDMs pairwise. **The server never hands existing Sender
Keys to a newcomer.** On member add the server bumps the group's `key_epoch`
(`bumpEpochForRemainingMembers`), every existing member's client sees the
rotation and re-wraps including the newcomer, and the newcomer's mailbox
drain delivers the keys (`GET /api/groups/:id/kdms`, gated by
`requireGroupProtocol`).

Consequence for invite links, stated plainly:

- A **direct join** is therefore not "give the link-holder the keys" — it is
  exactly the existing `addMember` path: insert the membership row at the
  current epoch, bump the epoch, emit `group:membership-changed`
  `{type:'added'}`. Key delivery to the newcomer is automatic through the
  rotation mechanism, identical to an admin adding a member by hand.
- An **approval-required** join changes nothing about key delivery: approval
  is the same `addMember` call an admin makes by hand. The only new surface is
  the request/approve record-keeping.
- Revocation, expiry, and rate limiting apply to the LINK, never to key
  material. No crypto change ships with this feature.

## 2. Data model

All three additions are additive tables/columns through the existing
migration machinery (`VALID_COLUMNS` in `database/migrations.js` plus fresh-DB
DDL in `database/tables/`).

### `groups.description`

`description TEXT` — nullable, application cap 500 characters (trimmed,
escaped on every render). Empty means "no description"; the client shows a
placeholder, not an error.

### `group_invites`

Mirrors the registration `invites` table shape (`docs/INVITES_DESIGN.md`) so
the proven guarded-UPDATE consumption pattern carries over:

- `id` PK autoincrement
- `group_id` FK → groups (CASCADE)
- `code_hash` TEXT UNIQUE — SHA-256 of the code; the raw code is never stored
  and is shown to the creator exactly once, at create time
- `policy` TEXT NOT NULL CHECK IN ('approve', 'direct') — immutable after
  creation (changing a policy means revoke + new link; cleaner audit trail)
- `created_by` FK → users (informational; permissions re-checked live)
- `created_at` TEXT
- `max_uses` INTEGER NULLABLE — NULL = unlimited; when set, 1..10000
- `uses` INTEGER NOT NULL DEFAULT 0
- `expires_at` INTEGER NULLABLE — epoch ms on the effective clock
  (`utils/clock.js effectiveNowMs()`); NULL = never expires
- `revoked_at` INTEGER NULLABLE — epoch ms; NULL = not revoked

Code generation reuses the registration invite constants' shape: 32 random
bytes → 43 base64url characters, `crypto.randomBytes`, never a `Math.random`
path. The new service is `services/groupInvite.service.js` (new module, not a
growth of `groups.service.js`), with its own `generateGroupInviteCode`,
`hashGroupInviteCode`, guarded consume, and failure mapping — the registration
service's structure, scoped to groups.

### `group_join_requests`

- `id` PK autoincrement
- `group_id` FK → groups (CASCADE)
- `requester_id` FK → users (CASCADE)
- `status` TEXT NOT NULL DEFAULT 'pending' CHECK IN
  ('pending', 'approved', 'declined')
- `created_at` TEXT
- `decided_by` FK → users NULLABLE, `decided_at` INTEGER NULLABLE

A requester with a pending request for a group may not create another (one
pending per (group_id, requester_id)); declined requests do not block a new
one — people ask again.

## 3. Server behavior

### REST (all under the existing groups router, session-authenticated, and
gated by `GROUPS_ENABLED` like every other group route)

- `POST /api/groups/:groupId/invites` — elevated only (owner/admin). Body:
  `{ policy: 'approve'|'direct', max_uses?, expires_in_seconds?, label? }`.
  Returns the group id, policy, and the **plaintext code + link once**.
- `GET /api/groups/:groupId/invites` — elevated only. List with state
  (`active` / `revoked` / `used up` / `expired`) and the same fields the
  registration invite list shows. Never returns codes.
- `DELETE /api/groups/:groupId/invites/:id` — elevated only. Revokes
  (guarded UPDATE, indistinguishable failure for a missing id).
- `POST /api/groups/invites/join` — any authenticated user. Body `{ token }`.
  One guarded resolution, three outcomes:
  - link valid, policy `direct` → member added (the `addMember` path, epoch
    bump, `added` emit) → `{ joined: true, group_id }`. Idempotent: an
    existing member gets `{ joined: true, group_id }`, not an error.
  - link valid, policy `approve` → pending request inserted (only when none
    is pending already — an existing pending request answers 409
    `JOIN_REQUEST_PENDING` WITHOUT consuming a use) →
    `{ requested: true, group_id, group_name }`.
  - link missing / revoked / expired / used up / already a member's stale
    token → 404 `GROUP_INVITE_NOT_VALID` — one indistinguishable failure for
    every invalid state, exactly as `consumeInviteForRegistration` does.
- `GET /api/groups/:groupId/join-requests` — elevated only. Pending list
  with requester username/avatar.
- `POST /api/groups/:groupId/join-requests/:requestId/approve` — elevated
  only. Approves: `addMember` + epoch bump + `added` emit + request marked
  `approved`. Request must belong to the group and be `pending`.
- `POST /api/groups/:groupId/join-requests/:requestId/decline` — elevated
  only. Marks `declined`. No socket event for declines in v1 (the requester
  sees the outcome by trying again or not being in the group; a decline
  notification channel is future work, noted in §6).

### The link URL

`<origin>/#groups` is the hash router; the invite parameter rides the QUERY
string so it survives login redirects without router changes:
`https://<host>/?invite=<token>`. The client handles it at boot (§4). The
server never embeds tokens in HTML it renders for unauthenticated visitors —
no landing page, no public token-echo endpoint.

### Socket events

- `group:join-request` — emitted to the group's ELEVATED members on a new
  pending request: `{ group_id, request_id, requester_id, requester_username
  }`. Payload carries no message content (D4-style metadata only).
- Existing events cover the rest: approvals ride the normal `added`
  `group:membership-changed`; revocations need no event (the link list is
  re-fetched when the settings dialog opens).

## 4. Client behavior

### Join flow (`public/js/chat/invite-join.js`, new module)

At app boot (app.js wires it): if `location.search` contains `invite=`,
1. read the token, strip the parameter with `history.replaceState`,
2. if a session exists → POST `/api/groups/invites/join` immediately;
   success with `joined` → navigate to the group; success with `requested` →
   toast "Request sent to the group admins" and land on the groups list;
   404 → toast the generic invalid-link message,
3. if no session → stash the token in `sessionStorage`
   (`wire_pending_invite`); after login/register the boot handler picks it up
   and runs step 2. The stash is cleared on use.

### Group settings (`public/js/chat/group-settings.js`)

- **Description**: editable textarea in the settings panel, elevated members
  only — the same trust level as the group name today (renaming is
  owner/admin-gated, and description is group metadata in the same class).
  Saved through a dedicated `PATCH /api/groups/:id/description`; a rename
  request never has to carry it.
- **Invite links section** (elevated only): policy selector (Approval
  required / Direct join), optional label + max uses + expiry, Create. The
  one-time link box with copy button, same affordance as the registration
  invite UI. List of links with state and Revoke.
- **Join requests section** (elevated only): pending rows with requester
  name/avatar and Approve / Decline buttons.

### Group list

`group:updated` already refreshes open settings; the description becomes a
one-line subtitle under the group name in `paintGroupList` (ellipsized,
escaped). `handleGroupUpdated` gains a description branch.

## 5. What deliberately does NOT change

- No wire-format or envelope change. Invites are metadata; nothing about
  message encryption, KDM content, or the sender-key protocol changes.
- No new crypto module. The invite token machinery is plain HTTP plumbing
  around the existing guarded-UPDATE pattern.
- The `GROUP_PROTOCOL_MIN` contract is untouched.
- No public (unauthenticated) endpoint that echoes anything about a token.

## 6. Honest limits

- A **direct-join** link holder who already has an account joins immediately
  without approval — that is the point of the mode (D6), and the trade-off is
  stated: anyone with the link and an account is in. Revoking the link stops
  future joins, it does not remove existing members.
- A link holder without an account must register first (registration mode
  still applies globally; a closed-registration server can still show invite
  links but joining will fail at registration, not at the link).
- Decline notifications are not implemented (see §3).
- Invite links are not expiring by default; the creator sets expiry per link.

## 7. Test plan

### Server (`tests/groups/group-invites.test.mjs`, real handlers + temp DB)

- direct mode: join adds the member, bumps the epoch, emits `added`;
  idempotent re-join; second join after revocation → 404
- approve mode: join creates a pending request and emits `join-request` to
  elevated members only; approve adds the member; decline leaves the group
  unjoined and allows a new request; duplicate pending refused
- token security: raw code never stored (row contains only the SHA-256);
  43-char codes; expired / revoked / used-up links all → the same 404
- authorization: plain member cannot create/list/revoke links or read
  requests; non-group-user gets 403/404
- description: save through PATCH, validation (length cap), emitted in
  `group:updated`, list endpoints include it

### Client (`tests/group-invite-ui.test.mjs`)

- settings panel renders the invite-links section for elevated members and
  hides it for plain members; join-requests section likewise
- description save round-trips through the mocked api with the explicit
  Content-Type header
- boot handler: token present → POST; no session → sessionStorage stash and
  pickup after login; invalid token → error toast, no crash

### Acceptance (`tests/ui/group-invites.playwright.mjs`)

- approve mode end-to-end: admin creates a link, second user signs in with
  the `?invite=` URL, request lands, admin approves from settings, requester
  lands in the group with its messages decryptable end-to-end (real app,
  real encryption)
- direct mode: join is immediate; group list shows the group
- description visible in the group list and editable from settings
- phone viewport: no sideways scroll, settings usable at 390px
- CSP sweep over both pages

## 8. Phasing

1. **Server**: `description` column, `group_invites` + `group_join_requests`
   tables, `services/groupInvite.service.js`, routes/controller endpoints,
   socket event, server tests. Commit.
2. **Client**: `invite-join.js` boot flow, settings sections (description,
   links, requests), list subtitle, i18n (en + fa, same positions), unit
   tests, sw-manifest. Commit.
3. **Acceptance**: Playwright suite, `docs/SECURITY_CLAIMS.md` section with
   named-test citations, `docs/facts.json` entries for any new constant,
   checklist section, group-e2ee skill update (CLAUDE.md rule b). Commit.