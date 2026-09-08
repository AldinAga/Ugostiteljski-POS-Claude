/**
 * Control suite for the hooks in this directory.
 *
 *   node .claude/hooks/run-cases.mjs <hook.mjs> <hook.cases.json>
 *
 * A case describes the payload the harness would send and the verdict expected
 * back. Three payload shapes, chosen by which field the case carries:
 *
 *   command:  a PreToolUse(Bash) payload — tool_input.command
 *   file:     a PostToolUse(Write) payload for a REAL repo file, given
 *             repo-relative. These are live controls: they fail when the file
 *             they describe drifts, which is the point of having them.
 *   fixture:  inline source written to a throwaway file under a path shaped
 *             like the real tree, for shapes that must be provable even when
 *             the repository (happily) no longer contains one.
 *
 * Verdicts: `deny` (a PreToolUse block), `warn` (any systemMessage), `allow` /
 * `silent` (no output). A case may also carry `contains` — a substring the
 * message must include — so a warning that fires for the WRONG reason fails
 * rather than passing on the strength of having fired at all.
 */

import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const HOOK = process.argv[2];
const CASES = process.argv[3];
if (!HOOK || !CASES) {
  console.error('usage: node run-cases.mjs <hook.mjs> <hook.cases.json>');
  process.exit(2);
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRATCH = join(tmpdir(), `hook-cases-${process.pid}`);

const cases = JSON.parse(readFileSync(CASES, 'utf8'));
if (!Array.isArray(cases) || cases.length === 0) {
  // An empty suite passes every assertion it contains. Refuse it: a control
  // suite reporting 0/0 looks identical to one reporting success.
  console.error(`${CASES} holds no cases — a suite that asserts nothing cannot pass.`);
  process.exit(2);
}

/** Build the payload for one case, materialising a fixture file if needed. */
function payloadFor(testCase) {
  if (typeof testCase.command === 'string') {
    return JSON.stringify({ tool_name: 'Bash', tool_input: { command: testCase.command } });
  }
  if (typeof testCase.file === 'string') {
    const path = join(REPO_ROOT, testCase.file).replace(/\\/g, '/');
    readFileSync(path, 'utf8'); // fail loudly if a live control's file has moved
    return JSON.stringify({ tool_name: 'Write', tool_input: { file_path: path } });
  }
  if (typeof testCase.fixture === 'string') {
    // The audited path must look like the real tree, because the hook decides
    // what to check from the path. Shaping it here keeps fixtures out of the
    // compiled source tree.
    const path = join(SCRATCH, 'apps/cloud-api/src/modules', testCase.relPath).replace(/\\/g, '/');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, testCase.fixture, 'utf8');
    return JSON.stringify({ tool_name: 'Write', tool_input: { file_path: path } });
  }
  throw new Error(`case "${testCase.label}" carries none of: command, file, fixture`);
}

function verdictOf(output) {
  if (!output.trim()) return 'silent';
  let parsed;
  try {
    parsed = JSON.parse(output);
  } catch {
    return 'unparseable';
  }
  if (parsed?.hookSpecificOutput?.permissionDecision === 'deny') return 'deny';
  if (typeof parsed?.systemMessage === 'string') return 'warn';
  return 'silent';
}

let failed = 0;
try {
  for (const testCase of cases) {
    const output = execFileSync('node', [HOOK], { input: payloadFor(testCase), encoding: 'utf8' });
    const actual = verdictOf(output);
    const expected = testCase.expect === 'allow' ? 'silent' : testCase.expect;
    let ok = actual === expected;
    let note = '';
    if (ok && typeof testCase.contains === 'string') {
      const message = output.trim() ? (JSON.parse(output).systemMessage ?? '') : '';
      if (!message.includes(testCase.contains)) {
        ok = false;
        note = `  (message lacks "${testCase.contains}")`;
      }
    }
    if (!ok) failed++;
    console.log(
      `${ok ? 'OK  ' : 'FAIL'}  expected=${expected.padEnd(6)} got=${actual.padEnd(6)}  ${testCase.label}${note}`
    );
  }
} finally {
  rmSync(SCRATCH, { recursive: true, force: true });
}

console.log(`\n${cases.length - failed}/${cases.length} kontrola prošlo`);
process.exit(failed ? 1 : 0);
