// tests/april-fools-prank.test.mjs
//
// April Fools "End-to-End Confusion" edition.
//
// Boots the REAL server (CSP enforced) and logs in through the UI, then
// asserts the prank renders and the app still works, and that the
// feature flag cleanly reverts it. Feature-flagged and inert when off.
//
// Runs through the same _acceptance-harness as the other browser tests, so
// it rides CI's Chromium exactly like them.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  startRealServer,
  registerUser,
  newUserPage,
  closeUserBrowsers,
  loginUi,
} from './_acceptance-harness.mjs';
import { Database, cleanupTmp, tmpDir, FIXTURE_DB } from './credentials/_fixture.mjs';

let server = null;

before(async () => {
  const dir = tmpDir();
  const dbPath = path.join(dir, 'wire.db');
  fs.copyFileSync(FIXTURE_DB, dbPath);
  const { runMigrations } = await import('../database/migrations.js');
  const db0 = new Database(dbPath, { readonly: false });
  runMigrations(db0);
  db0.close();
  // CSP enforced: a real violation (inline style/handler in the prank HTML)
  // would surface as a pageerror below.
  server = await startRealServer({ work: dir, extraEnv: { DB_PATH: dbPath }, csp: 'true' });
});

after(async () => {
  await closeUserBrowsers();
  if (server) await server.stop();
  cleanupTmp();
});

function pageErrors(page) {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  return errors;
}

test('April Fools: banner + rebrand render, app still works', async () => {
  await registerUser(server.origin, 'aprilprank');
  const a = await newUserPage();
  const errors = pageErrors(a.page);

  await loginUi(a.page, server.origin, 'aprilprank');
  await a.page.evaluate(() => new Promise((r) => setTimeout(r, 1000)));

  // No JS error while booting the prank app (benign 404s are allowed).
  assert.equal(errors.length, 0, 'pageerror during boot: ' + errors.join('; '));

  // The banner is present and visible.
  const bannerVisible = await a.page.evaluate(() => {
    const b = document.getElementById('april-banner');
    if (!b) return false;
    const style = getComputedStyle(b);
    return style.display !== 'none' && !b.classList.contains('hidden');
  });
  assert.equal(bannerVisible, true, 'April Fools banner should be visible');

  // The rebrand landed.
  const puns = await a.page.evaluate(() => ({
    title: document.title,
    brand: document.querySelector('.brand-name')?.textContent,
  }));
  assert.match(puns.title, /Confusion/, 'document title should be punned');
  assert.equal(puns.brand, 'Whir?', 'brand mark should be punned to Whir?');

  // The confusion section renders inside the Security category.
  await a.page.click('.nav-link[data-view="settings"]');
  await a.page.waitForSelector('#settings-category-row-security', { timeout: 15000 });
  await a.page.click('#settings-category-row-security');
  await a.page.waitForSelector('[data-april-confusion]', { timeout: 15000 });
  assert.ok(
    await a.page.evaluate(() => !!document.querySelector('[data-april-confusion]')),
    'the End-to-End Confusion settings section should render'
  );

  // The interactive easter eggs are wired (no throw on input).
  const label = await a.page.evaluate(() => {
    const lvl = document.getElementById('april-confusion-level');
    lvl.value = '2';
    lvl.dispatchEvent(new Event('input', { bubbles: true }));
    return document.querySelector('.april-confusion-level-value')?.textContent;
  });
  assert.match(label, /Chaos/, 'confusion slider should relabel on input');
});

test('April Fools: flag OFF reverts the prank', async () => {
  await registerUser(server.origin, 'apriloff');
  const a = await newUserPage();
  const errors = pageErrors(a.page);

  await loginUi(a.page, server.origin, 'apriloff');

  // Turn the prank off, then reload so the flag is read fresh.
  await a.page.evaluate(() => localStorage.setItem('wire.april-fools', 'off'));
  await a.page.goto(server.origin + '/', { waitUntil: 'domcontentloaded' });
  // A flag-off reload re-locks the device, so the app shows the unlock screen
  // (or the auth card) rather than the app shell — assert on whichever lands.
  await a.page.waitForSelector('#unlock-password, .nav-link, #auth-username', {
    timeout: 30000,
  });
  await a.page.evaluate(() => new Promise((r) => setTimeout(r, 800)));

  assert.equal(errors.length, 0, 'pageerror when flag off: ' + errors.join('; '));

  const state = await a.page.evaluate(() => ({
    banner: document.getElementById('april-banner') &&
      !document.getElementById('april-banner').classList.contains('hidden'),
    brand: (document.querySelector('.brand-name')?.textContent || '').trim(),
  }));
  assert.ok(!state.banner, 'banner should be gone when flag off');
  assert.equal(state.brand, 'Wire', 'brand should revert to Wire when flag off');
});
