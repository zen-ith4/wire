// tests/groups/group-report.test.mjs
//
// Roadmap R4.2: report a user. Same real harness as the group suite —
// real Express + Socket.IO + SQLite, real auth — driving the real
// REST surface: POST /api/reports (any signed-in user) and the
// admin-only /api/admin/reports list/dismiss. The client dialog has
// its own unit suite (tests/client-report-dialog.test.mjs); this file
// proves the server end of the flow and, per decision D4, that a
// report stores the reason and the reporter's text and nothing else.

import './_env.mjs';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createScenario } from './_scenario.mjs';

let S;
let alice, bob, carol, erin;

before(async () => {
    S = await createScenario(['alice', 'bob', 'carol', 'erin']);
    alice = S.users.alice;
    bob = S.users.bob;
    carol = S.users.carol;
    erin = S.users.erin;

    // There is no admin-granting API (by design); tests promote
    // directly in the database, the same recipe the other admin tests
    // use. Exactly one admin exists.
    S.server.db
        .prepare('UPDATE users SET is_admin = 1 WHERE id = ?')
        .run(alice.ident.id);
});

after(async () => {
    await S.stop();
});

async function report(from, to, reason, details) {
    return S.api(from, '/api/reports', {
        method: 'POST',
        body: JSON.stringify({ reported_id: to.ident.id, reason, details }),
    });
}

// apiCall throws on non-2xx with "METHOD path -> status: body";
// these tests assert on the refusal, so capture the error instead.
async function captureError(fn) {
    try {
        await fn();
        throw new Error('expected a refusal');
    } catch (e) {
        return e;
    }
}

// ---------------------------------------------------------------------

test('a report is stored as reason + reporter text only — and only admins can read the list', async () => {
    await report(bob, alice, 'spam', '  sells me things  ');

    // Non-admins get the admin gate, not the list.
    for (const u of [carol, erin]) {
        const e = await captureError(() => S.api(u, '/api/admin/reports'));
        assert.match(e.message, /403/);
        assert.match(e.message, /Admin access required/);
    }

    const list = await S.api(alice, '/api/admin/reports');

    assert.equal(list.length, 1);
    assert.equal(list[0].reporter_username, bob.n);
    assert.equal(list[0].reported_username, alice.n);
    assert.equal(list[0].reason, 'spam');
    assert.equal(
        list[0].details,
        'sells me things',
        'the controller trims the reporter’s text before storing it'
    );

    // D4: the whole row is reason + details + ids + timestamp — the
    // response shape proves no message content crossed the wire.
    const keys = Object.keys(list[0]).sort();
    assert.deepEqual(
        keys,
        [
            'created_at',
            'details',
            'id',
            'reason',
            'reported_id',
            'reported_username',
            'reporter_id',
            'reporter_username',
        ]
    );

    await S.api(alice, `/api/admin/reports/${list[0].id}`, { method: 'DELETE' });
});

test('the server refuses self-reports, unknown reasons, missing targets and oversized text', async () => {
    const storedBefore = (await S.api(alice, '/api/admin/reports')).length;

    const self = await captureError(() =>
        S.api(bob, '/api/reports', {
            method: 'POST',
            body: JSON.stringify({ reported_id: bob.ident.id, reason: 'spam' }),
        })
    );
    assert.match(self.message, /400/);
    assert.match(self.message, /report yourself/);

    const badReason = await captureError(() =>
        S.api(bob, '/api/reports', {
            method: 'POST',
            body: JSON.stringify({ reported_id: alice.ident.id, reason: 'my-own-reason' }),
        })
    );
    assert.match(badReason.message, /400/);

    const missing = await captureError(() =>
        S.api(bob, '/api/reports', {
            method: 'POST',
            body: JSON.stringify({ reported_id: 987654, reason: 'spam' }),
        })
    );
    assert.match(missing.message, /404/);
    assert.match(missing.message, /User not found/);

    const oversized = await captureError(() =>
        S.api(bob, '/api/reports', {
            method: 'POST',
            body: JSON.stringify({
                reported_id: alice.ident.id,
                reason: 'spam',
                details: 'x'.repeat(2001),
            }),
        })
    );
    assert.match(oversized.message, /400/);

    // And none of the four refusals stored anything.
    const storedAfter = (await S.api(alice, '/api/admin/reports')).length;
    assert.equal(storedAfter, storedBefore, 'a refusal stored a report');
});

test('an admin can dismiss a report; dismissing it twice is a plain 404', async () => {
    await report(bob, alice, 'harassment');

    const list = await S.api(alice, '/api/admin/reports');
    const id = list[0].id;

    const dismissed = await S.api(alice, `/api/admin/reports/${id}`, { method: 'DELETE' });
    assert.deepEqual(dismissed, { ok: true });

    const again = await captureError(() =>
        S.api(alice, `/api/admin/reports/${id}`, { method: 'DELETE' })
    );
    assert.match(again.message, /404/);
    assert.match(again.message, /Report not found/);

    // The dismissal is on the admin audit log — with no details, so
    // the log never gains a copy of the reporter's text (D4). Scoped
    // to THIS report: earlier tests in this file dismiss their own
    // reports too, and each of those has its own audit row.
    const audit = S.server.db
        .prepare(
            "SELECT action, target_type, details_json FROM admin_audit_log WHERE action = 'report_dismissed' AND target_id = ?"
        )
        .all(id);

    assert.equal(audit.length, 1);
    assert.equal(audit[0].target_type, 'report');
    assert.equal(audit[0].details_json, null);
});

test('the report limiter cuts off a flood from one account', async () => {
    // Ten in the window are fine…
    for (let i = 0; i < 10; i++) {
        await report(erin, alice, 'other');
    }

    // …the eleventh is refused.
    const flood = await captureError(() => report(erin, alice, 'other'));
    assert.match(flood.message, /429/);
    assert.match(flood.message, /Too many reports/);
});