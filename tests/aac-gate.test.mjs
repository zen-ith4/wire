// tests/aac-gate.test.mjs
//
// Unit-level proof of the AAC capability gate used by
// tests/dm-audio-attachment-browser.test.mjs. The gate depends ONLY on the
// in-page MediaRecorder probe result: stubbed true takes the m4a path,
// anything else does not. (The browser tests themselves run the probe
// against the real page; on hosts without AAC they print
// "SKIPPED: AAC unsupported in this Chromium (m4a fixture)" and skip only
// the m4a fixture.)

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { AAC_MIME_TYPE, probeAacSupport, shouldIncludeAacFixture } from './_dm-ui-helpers.mjs';

test('AAC gate: the probed MIME type is exactly audio/mp4;codecs=mp4a.40.2', () => {
    assert.equal(AAC_MIME_TYPE, 'audio/mp4;codecs=mp4a.40.2');
});

test('AAC gate: a stubbed probe returning true takes the m4a path', async () => {
    const fakePage = { evaluate: async () => true };
    const supported = await probeAacSupport(fakePage);
    assert.equal(shouldIncludeAacFixture(supported), true, 'probe=true must include the m4a fixture');
});

test('AAC gate: a stubbed probe returning false skips the m4a path', async () => {
    const fakePage = { evaluate: async () => false };
    const supported = await probeAacSupport(fakePage);
    assert.equal(shouldIncludeAacFixture(supported), false, 'probe=false must skip the m4a fixture');
});

test('AAC gate: anything but an exact true is treated as unsupported', () => {
    for (const v of [undefined, null, 0, 1, 'true', [], {}]) {
        assert.equal(shouldIncludeAacFixture(v), false, `probe=${JSON.stringify(v)} must not include m4a`);
    }
});
