// tests/ci-workflow-guard.test.mjs
//
// Static GitHub Actions hardening guard (roadmap 14.2).
// Scans EVERY file under .github/workflows (recursively) and fails when:
//   1. a non-local `uses:` is not pinned to a full 40-hex commit SHA with a
//      trailing `# vX.Y.Z` comment;
//   2. `pull_request_target` appears;
//   3. the top-level `permissions:` is missing, or any permission block grants
//      more than allowed (allowed: `contents: read` everywhere, and
//      `security-events: write` only in codeql.yml);
//   4. any `secrets.` reference appears (the allow-list is empty today);
//   5. a `${{ ... }}` expression inside a `run:` block references an
//      attacker-controlled context (github.event, head_ref, base_ref, ref,
//      ref_name, ref_type, actor, triggering_actor, inputs);
//   6. an `actions/checkout` step lacks `persist-credentials: false`;
//   7. a job lacks a literal positive `timeout-minutes`.
//
// No YAML package is added for this: workflows are parsed with a small
// indentation-aware plain-text scanner that understands run block scalars.
// The positive controls below copy the real workflows into a temporary
// directory, plant each violation in a control file, and require the guard to
// report it. Existing tests are not modified.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOW_DIR = path.join(ROOT, '.github/workflows');

const PINNED_USES = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*@[0-9a-f]{40}$/;
const VERSION_COMMENT = /^v\d+\.\d+\.\d+$/;
const CHECKOUT_USES = /^actions\/checkout(?:@|$)/;
const BLOCK_HEADER = /^[|>][0-9+-]*\s*(?:#.*)?$/;
const UNTRUSTED_EXPRESSION =
    /\bgithub\.(?:event|head_ref|base_ref|ref|ref_name|ref_type|actor|triggering_actor)\b|\binputs\b/;

function indentOf(line) {
    return (/^ */.exec(line) || [''])[0].length;
}

function isIgnorable(line) {
    const trimmed = line.trim();
    return trimmed === '' || trimmed.startsWith('#');
}

function listWorkflowFiles(dir) {
    const out = [];
    const visit = (current, prefix) => {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
            const full = path.join(current, entry.name);
            if (entry.isDirectory()) visit(full, rel);
            else if (entry.isFile()) out.push(rel);
        }
    };
    visit(dir, '');
    return out.sort();
}

// Locate every `run:` value (single-line scalar or block scalar) and mark the
// body lines so the structural checks never parse script text as YAML.
function findRunBlocks(lines) {
    const bodyMask = new Array(lines.length).fill(false);
    const runContents = [];
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        const match = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(line);
        if (!match || isIgnorable(line)) {
            i++;
            continue;
        }
        const keyIndent = line.indexOf('run:');
        const rest = match[2];
        const restTrimmed = rest.trim();
        const isBlock = restTrimmed === '' || BLOCK_HEADER.test(restTrimmed);
        if (!isBlock) {
            runContents.push({ line: i + 1, text: rest });
            i++;
            continue;
        }
        let j = i + 1;
        const body = [];
        while (j < lines.length) {
            const bodyLine = lines[j];
            if (bodyLine.trim() === '') {
                body.push(bodyLine);
                bodyMask[j] = true;
                j++;
                continue;
            }
            if (indentOf(bodyLine) <= keyIndent) break;
            body.push(bodyLine);
            bodyMask[j] = true;
            j++;
        }
        runContents.push({ line: i + 1, text: body.join('\n') });
        i = j;
    }
    return { bodyMask, runContents };
}

function collectPermissions(lines, bodyMask, fileName, findings) {
    const blocks = [];
    for (let i = 0; i < lines.length; i++) {
        if (bodyMask[i] || isIgnorable(lines[i])) continue;
        const match = /^(\s*)permissions:\s*(.*)$/.exec(lines[i]);
        if (!match) continue;
        const indent = match[1].length;
        const inline = match[2].replace(/\s+#.*$/, '').trim();
        const grants = [];
        let malformed = false;
        if (inline === '') {
            let j = i + 1;
            while (j < lines.length) {
                if (bodyMask[j]) {
                    j++;
                    continue;
                }
                if (isIgnorable(lines[j])) {
                    j++;
                    continue;
                }
                if (indentOf(lines[j]) <= indent) break;
                const grant = /^\s*([a-z][a-z-]*):\s*([a-z-]+)\s*(?:#.*)?$/.exec(lines[j]);
                if (!grant) malformed = true;
                else grants.push({ scope: grant[1], access: grant[2] });
                j++;
            }
        } else {
            findings.push({
                file: fileName,
                rule: 'permissions-broad',
                detail: `inline permissions value "${inline}"`,
            });
        }
        if (malformed) {
            findings.push({
                file: fileName,
                rule: 'permissions-broad',
                detail: 'unparseable permissions entry',
            });
        }
        blocks.push({ indent, inline, grants });
    }

    const topLevel = blocks.filter((block) => block.indent === 0);
    if (topLevel.length === 0) {
        findings.push({
            file: fileName,
            rule: 'permissions-missing',
            detail: 'no top-level permissions block',
        });
    }
    for (const block of topLevel) {
        const expected =
            block.inline === '' &&
            block.grants.length === 1 &&
            block.grants[0].scope === 'contents' &&
            block.grants[0].access === 'read';
        if (!expected) {
            findings.push({
                file: fileName,
                rule: 'permissions-broad',
                detail: 'top-level permissions must be exactly contents: read',
            });
        }
    }
    for (const block of blocks) {
        for (const grant of block.grants) {
            const allowed =
                (grant.scope === 'contents' && grant.access === 'read') ||
                (fileName === 'codeql.yml' &&
                    grant.scope === 'security-events' &&
                    grant.access === 'write');
            if (!allowed) {
                findings.push({
                    file: fileName,
                    rule: 'permissions-broad',
                    detail: `permissions.${grant.scope}: ${grant.access}`,
                });
            }
        }
    }
    return { blocks, topLevel };
}

function collectJobs(lines, bodyMask, fileName, findings) {
    const jobsStart = lines.findIndex(
        (line, index) =>
            !bodyMask[index] &&
            indentOf(line) === 0 &&
            /^jobs:\s*(?:#.*)?$/.test(line),
    );
    if (jobsStart === -1) return;
    let jobsEnd = lines.length;
    for (let i = jobsStart + 1; i < lines.length; i++) {
        if (bodyMask[i] || isIgnorable(lines[i])) continue;
        if (indentOf(lines[i]) === 0) {
            jobsEnd = i;
            break;
        }
    }

    const jobsLines = lines.slice(jobsStart + 1, jobsEnd);
    const offset = jobsStart + 1;
    let jobIndent = null;
    for (const line of jobsLines) {
        if (isIgnorable(line)) continue;
        jobIndent = indentOf(line);
        break;
    }
    if (jobIndent === null || jobIndent === 0) return;

    const jobHeaders = [];
    for (let i = 0; i < jobsLines.length; i++) {
        const line = jobsLines[i];
        if (bodyMask[offset + i] || isIgnorable(line)) continue;
        if (indentOf(line) !== jobIndent) continue;
        const match = /^(\s*)([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
        if (match) jobHeaders.push({ index: i, id: match[2] });
    }

    for (let h = 0; h < jobHeaders.length; h++) {
        const start = jobHeaders[h].index;
        const end = h + 1 < jobHeaders.length ? jobHeaders[h + 1].index : jobsLines.length;
        const jobId = jobHeaders[h].id;
        const bodyStart = offset + start + 1;
        const bodyEnd = offset + end;

        let fieldIndent = null;
        for (let i = bodyStart; i < bodyEnd; i++) {
            if (bodyMask[i] || isIgnorable(lines[i])) continue;
            fieldIndent = indentOf(lines[i]);
            break;
        }
        if (fieldIndent === null || fieldIndent <= jobIndent) {
            fieldIndent = jobIndent + 2;
        }

        let hasTimeout = false;
        let stepsLine = -1;
        for (let i = bodyStart; i < bodyEnd; i++) {
            if (bodyMask[i] || isIgnorable(lines[i])) continue;
            if (indentOf(lines[i]) !== fieldIndent) continue;
            const trimmed = lines[i].trim();
            if (/^timeout-minutes:\s*[1-9]\d*\s*(?:#.*)?$/.test(trimmed)) hasTimeout = true;
            if (/^steps:\s*(?:#.*)?$/.test(trimmed)) stepsLine = i;
        }
        if (!hasTimeout) {
            findings.push({
                file: fileName,
                rule: 'job-timeout-missing',
                detail: `job ${jobId} has no literal positive timeout-minutes`,
            });
        }
        if (stepsLine === -1) continue;

        let stepsEnd = bodyEnd;
        for (let i = stepsLine + 1; i < bodyEnd; i++) {
            if (bodyMask[i] || isIgnorable(lines[i])) continue;
            if (indentOf(lines[i]) <= fieldIndent) {
                stepsEnd = i;
                break;
            }
        }

        let stepIndent = null;
        for (let i = stepsLine + 1; i < stepsEnd; i++) {
            if (bodyMask[i] || isIgnorable(lines[i])) continue;
            if (!/^\s*-\s+/.test(lines[i])) continue;
            stepIndent = indentOf(lines[i]);
            break;
        }
        if (stepIndent === null) continue;

        let i = stepsLine + 1;
        while (i < stepsEnd) {
            if (bodyMask[i] || isIgnorable(lines[i])) {
                i++;
                continue;
            }
            if (indentOf(lines[i]) !== stepIndent || !/^\s*-\s+/.test(lines[i])) {
                i++;
                continue;
            }
            let stepEnd = stepsEnd;
            for (let j = i + 1; j < stepsEnd; j++) {
                if (bodyMask[j] || isIgnorable(lines[j])) continue;
                if (indentOf(lines[j]) <= stepIndent) {
                    stepEnd = j;
                    break;
                }
            }
            let usesValue = null;
            const usesMatch = /^\s*-\s+uses:\s*(.+?)\s*$/.exec(lines[i]);
            if (usesMatch) usesValue = usesMatch[1];
            for (let j = i + 1; j < stepEnd; j++) {
                if (bodyMask[j]) continue;
                const match = /^\s+uses:\s*(.+?)\s*$/.exec(lines[j]);
                if (match) {
                    usesValue = match[1];
                    break;
                }
            }
            if (usesValue !== null) {
                const withoutComment = usesValue.replace(/\s+#.*$/, '').trim();
                if (CHECKOUT_USES.test(withoutComment)) {
                    let hasPersistFalse = false;
                    for (let j = i; j < stepEnd; j++) {
                        if (bodyMask[j]) continue;
                        if (/^\s*persist-credentials:\s*false\s*(?:#.*)?$/.test(lines[j])) {
                            hasPersistFalse = true;
                            break;
                        }
                    }
                    if (!hasPersistFalse) {
                        findings.push({
                            file: fileName,
                            rule: 'checkout-persist-credentials',
                            detail: `checkout step at line ${i + 1} lacks persist-credentials: false`,
                        });
                    }
                }
            }
            i = stepEnd;
        }
    }
}

function auditWorkflowFile(fileName, source) {
    const findings = [];
    const lines = source.split(/\r?\n/);

    if (/\bpull_request_target\b/.test(source)) {
        findings.push({
            file: fileName,
            rule: 'pull-request-target',
            detail: 'pull_request_target is forbidden',
        });
    }
    if (/\bsecrets\./.test(source)) {
        findings.push({
            file: fileName,
            rule: 'secrets-reference',
            detail: 'secrets.* is referenced; allow-list is empty',
        });
    }

    const { bodyMask, runContents } = findRunBlocks(lines);

    for (let i = 0; i < lines.length; i++) {
        if (bodyMask[i] || isIgnorable(lines[i])) continue;
        const match = /^(\s*)(?:-\s+)?uses:\s*(.+?)\s*$/.exec(lines[i]);
        if (!match) continue;
        const raw = match[2];
        const commentMatch = /\s+#\s*(.*)$/.exec(raw);
        const value = (commentMatch ? raw.slice(0, commentMatch.index) : raw).trim();
        const comment = commentMatch ? commentMatch[1].trim() : null;
        if (value.startsWith('./')) continue;
        if (!PINNED_USES.test(value)) {
            findings.push({
                file: fileName,
                rule: 'uses-unpinned',
                detail: `line ${i + 1}: ${value} is not owner/repo[/path]@<40-hex SHA>`,
            });
        }
        if (comment === null || !VERSION_COMMENT.test(comment)) {
            findings.push({
                file: fileName,
                rule: 'uses-version-comment',
                detail: `line ${i + 1}: missing trailing "# vX.Y.Z" comment`,
            });
        }
    }

    collectPermissions(lines, bodyMask, fileName, findings);
    collectJobs(lines, bodyMask, fileName, findings);

    for (const run of runContents) {
        const expression = /\$\{\{([\s\S]*?)\}\}/g;
        let match;
        while ((match = expression.exec(run.text)) !== null) {
            if (UNTRUSTED_EXPRESSION.test(match[1])) {
                findings.push({
                    file: fileName,
                    rule: 'run-untrusted-expression',
                    detail: `run at line ${run.line} interpolates ${match[1].trim()}`,
                });
            }
        }
    }

    const unique = new Map();
    for (const finding of findings) {
        unique.set(`${finding.file}\0${finding.rule}\0${finding.detail}`, finding);
    }
    return [...unique.values()];
}

function auditWorkflowDirectory(dir) {
    const findings = [];
    for (const rel of listWorkflowFiles(dir)) {
        const source = fs.readFileSync(path.join(dir, rel), 'utf8');
        findings.push(...auditWorkflowFile(rel, source));
    }
    return findings;
}

function formatFindings(findings) {
    return findings
        .map((finding) => `${finding.file}: [${finding.rule}] ${finding.detail}`)
        .join('\n');
}

const PIN = '3d3c42e5aac5ba805825da76410c181273ba90b1';

function fixture(overrides = {}) {
    const lines = [
        'name: Control',
        'on:',
        '  pull_request:',
        '    branches: [main]',
        'permissions:',
        '  contents: read',
        'jobs:',
        '  control:',
        '    name: control',
        '    runs-on: ubuntu-latest',
        '    timeout-minutes: 5',
        '    steps:',
        '      - name: Checkout',
        `        uses: actions/checkout@${PIN} # v7.0.1`,
        '        with:',
        '          persist-credentials: false',
        '      - name: Show',
        '        run: echo "control"',
    ];
    if (overrides.lines) return overrides.lines.join('\n') + '\n';
    return lines.join('\n') + '\n';
}

test('Actions hardening guard: every workflow under .github/workflows passes', () => {
    const files = listWorkflowFiles(WORKFLOW_DIR);
    assert.ok(
        files.includes('ci.yml') && files.includes('codeql.yml') &&
            files.includes('dependency-review.yml') && files.includes('appimage.yml'),
        `expected ci.yml, codeql.yml, dependency-review.yml and appimage.yml, found: ${files.join(', ')}`,
    );
    const findings = auditWorkflowDirectory(WORKFLOW_DIR);
    assert.deepEqual(findings, [], `workflow findings:\n${formatFindings(findings)}`);
});

test('Actions hardening guard: positive controls detect each violation in a temp copy', () => {
    const validFindings = auditWorkflowFile('control-valid.yml', fixture());
    assert.deepEqual(validFindings, [], `valid fixture must pass:\n${formatFindings(validFindings)}`);

    const safeExpression = fixture().replace(
        '        run: echo "control"',
        '        run: echo "${{ matrix.shard }}"',
    );
    const safeFindings = auditWorkflowFile('control-safe-expression.yml', safeExpression);
    assert.deepEqual(safeFindings, [], `safe expression must pass:\n${formatFindings(safeFindings)}`);

    const cases = [
        {
            name: 'unpinned-uses',
            content: fixture().replace(
                `actions/checkout@${PIN}`,
                'actions/checkout@v7',
            ),
            rule: 'uses-unpinned',
        },
        {
            name: 'sha-without-version-comment',
            content: fixture()
                .replace(
                    `      - name: Checkout\n        uses: actions/checkout@${PIN} # v7.0.1\n        with:\n          persist-credentials: false\n`,
                    '',
                )
                .replace(
                    '      - name: Show',
                    `      - name: Cache\n        uses: actions/cache@${PIN}\n      - name: Show`,
                ),
            rule: 'uses-version-comment',
        },
        {
            name: 'pull-request-target',
            content: fixture().replace(
                'on:\n  pull_request:\n    branches: [main]\n',
                'on:\n  pull_request_target:\n    branches: [main]\n',
            ),
            rule: 'pull-request-target',
        },
        {
            name: 'permissions-missing',
            content: fixture().replace('permissions:\n  contents: read\n', ''),
            rule: 'permissions-missing',
        },
        {
            name: 'permissions-write-all',
            content: fixture().replace(
                'permissions:\n  contents: read\n',
                'permissions: write-all\n',
            ),
            rule: 'permissions-broad',
        },
        {
            name: 'permissions-job-broad',
            content: fixture().replace(
                '    timeout-minutes: 5\n',
                '    timeout-minutes: 5\n    permissions:\n      contents: read\n      pull-requests: write\n',
            ),
            rule: 'permissions-broad',
        },
        {
            name: 'permissions-security-events-outside-codeql',
            content: fixture().replace(
                '    timeout-minutes: 5\n',
                '    timeout-minutes: 5\n    permissions:\n      contents: read\n      security-events: write\n',
            ),
            rule: 'permissions-broad',
        },
        {
            name: 'secrets-reference',
            content: fixture().replace(
                '    steps:\n',
                '    env:\n      CONTROL_TOKEN: ${{ secrets.CONTROL_TOKEN }}\n    steps:\n',
            ),
            rule: 'secrets-reference',
        },
        {
            name: 'run-event-expression',
            content: fixture().replace(
                '        run: echo "control"',
                '        run: echo "${{ github.event.issue.title }}"',
            ),
            rule: 'run-untrusted-expression',
        },
        {
            name: 'run-head-ref-expression-block',
            content: fixture().replace(
                '        run: echo "control"',
                '        run: |\n          echo "${{ github.head_ref }}"',
            ),
            rule: 'run-untrusted-expression',
        },
        {
            name: 'run-inputs-expression',
            content: fixture().replace(
                '        run: echo "control"',
                '        run: echo "${{ inputs.target }}"',
            ),
            rule: 'run-untrusted-expression',
        },
        {
            name: 'checkout-without-persist-credentials',
            content: fixture().replace('        with:\n          persist-credentials: false\n', ''),
            rule: 'checkout-persist-credentials',
        },
        {
            name: 'job-without-timeout',
            content: fixture().replace('    timeout-minutes: 5\n', ''),
            rule: 'job-timeout-missing',
        },
    ];

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-actions-guard-'));
    try {
        for (const entry of cases) {
            const dir = path.join(tmp, entry.name);
            fs.cpSync(WORKFLOW_DIR, dir, { recursive: true });
            const controlFile = `control-${entry.name}.yml`;
            fs.writeFileSync(path.join(dir, controlFile), entry.content);
            const findings = auditWorkflowDirectory(dir);
            const matches = findings.filter(
                (finding) => finding.file === controlFile && finding.rule === entry.rule,
            );
            assert.ok(
                matches.length > 0,
                `${entry.name}: expected ${entry.rule} for ${controlFile}, got:\n${formatFindings(findings)}`,
            );
        }

        // Also plant a violation into a copy of a real workflow (ci.yml): an
        // extra job without timeout-minutes at the end of the jobs block.
        const mutatedDir = path.join(tmp, 'mutated-real-workflow');
        fs.cpSync(WORKFLOW_DIR, mutatedDir, { recursive: true });
        const ciPath = path.join(mutatedDir, 'ci.yml');
        const original = fs.readFileSync(ciPath, 'utf8');
        const mutated =
            original +
            '\n  control-no-timeout:\n' +
            '    name: control-no-timeout\n' +
            '    runs-on: ubuntu-latest\n' +
            '    steps:\n' +
            '      - run: echo ok\n';
        fs.writeFileSync(ciPath, mutated);
        const mutatedFindings = auditWorkflowDirectory(mutatedDir);
        assert.ok(
            mutatedFindings.some(
                (finding) => finding.file === 'ci.yml' && finding.rule === 'job-timeout-missing',
            ),
            `mutated ci.yml must report job-timeout-missing, got:\n${formatFindings(mutatedFindings)}`,
        );
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});
