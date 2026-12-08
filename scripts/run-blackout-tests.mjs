// Runs the blackout set (tests/BLACKOUT_SET.json) with BLACKOUT=1.
//
//   CHROMIUM_DIR=/path/with/@sparticuz/chromium npm run test:blackout
//
// Each entry runs in its own `node --test` process so its file-level `after`
// hook (tests/_blackout.mjs) reports that file's external requests. Files run
// one at a time for the same reason scripts/run-tests.mjs does: the project
// shares one @sparticuz/chromium binary.
//
// This is deliberately NOT part of `npm test`: until the external references
// are fixed it is expected to be red, and wiring it in would turn the whole
// suite red.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SET = path.join(ROOT, 'tests/BLACKOUT_SET.json');

if (!process.env.CHROMIUM_DIR) {
    console.error('test:blackout needs CHROMIUM_DIR pointing at a directory with @sparticuz/chromium and puppeteer-core.');
    console.error('See docs/ci/RUN_ON_LINUX.md, section "Browser harness setup".');
    process.exit(2);
}

const { tests } = JSON.parse(fs.readFileSync(SET, 'utf8'));
if (!Array.isArray(tests) || tests.length === 0) {
    console.error(`${SET} lists no tests`);
    process.exit(2);
}

let failed = false;
for (const entry of tests) {
    if (!fs.existsSync(path.join(ROOT, entry.file))) {
        console.error(`blackout set lists a file that does not exist: ${entry.file}`);
        failed = true;
        continue;
    }
    const args = [
        '--experimental-test-module-mocks',
        '--env-file=tests/test.env',
        '--test-concurrency=1',
    ];
    if (entry.testNamePattern) args.push(`--test-name-pattern=${entry.testNamePattern}`);
    args.push('--test', entry.file);

    console.log(`\n# blackout: ${entry.file}${entry.testNamePattern ? ` (name: ${entry.testNamePattern})` : ''}`);
    const r = spawnSync(process.execPath, args, {
        cwd: ROOT,
        stdio: 'inherit',
        env: { ...process.env, BLACKOUT: '1' },
    });
    if (r.status !== 0) failed = true;
}

process.exit(failed ? 1 : 0);
