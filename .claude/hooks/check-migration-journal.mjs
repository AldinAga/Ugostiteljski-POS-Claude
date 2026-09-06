#!/usr/bin/env node
/**
 * PostToolUse(Write|Edit) check: migrations and meta/_journal.json must agree.
 *
 * CLAUDE.md: "A missing journal entry breaks migration ordering silently."
 * Silently is the whole problem — nothing fails, nothing warns, and the
 * defect surfaces when a migration runs in the wrong order against a real
 * database. The CI job that would have caught it (`migrations` in ci.yml)
 * has never executed, so until a remote exists this check is the only thing
 * standing between a forgotten journal entry and production.
 *
 * Fires only for writes under apps/cloud-api/src/database/migrations/ and
 * says nothing at all when the pair is consistent: a check that chatters on
 * every edit gets tuned out, and then it is decorative.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const MARKER = 'apps/cloud-api/src/database/migrations';

function emit(payload) {
  process.stdout.write(JSON.stringify(payload));
  process.exit(0);
}

let raw = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) raw += chunk;

let filePath;
try {
  const input = JSON.parse(raw);
  filePath = input?.tool_response?.filePath ?? input?.tool_input?.file_path;
} catch {
  process.exit(0);
}
if (typeof filePath !== 'string') process.exit(0);

// Windows gives back backslashes; the marker is written one way only.
const normalised = filePath.split(String.fromCharCode(92)).join('/');
if (!normalised.includes(MARKER)) process.exit(0);

// Derive the migrations directory from the edited file rather than from the
// process cwd — the same repository is checked out in worktrees, and a cwd
// relative path would silently inspect the wrong tree (or none).
const cut = normalised.indexOf(MARKER) + MARKER.length;
const migrationsDir = normalised.slice(0, cut);
const journalPath = join(migrationsDir, 'meta', '_journal.json');

let sqlTags;
let entries;
try {
  sqlTags = readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .map((f) => basename(f, '.sql'))
    .sort();
  entries = JSON.parse(readFileSync(journalPath, 'utf8'))?.entries;
} catch (err) {
  emit({
    systemMessage: `migration-journal check could not read the migration set (${err.message}). The pair was NOT verified.`,
  });
}

if (!Array.isArray(entries)) {
  emit({
    systemMessage: `migration-journal check: ${journalPath} has no "entries" array. The pair was NOT verified.`,
  });
}

const journalTags = entries.map((e) => e?.tag);
const problems = [];

const missing = sqlTags.filter((t) => !journalTags.includes(t));
if (missing.length) {
  problems.push(
    `${missing.length} migration file(s) have no entry in meta/_journal.json: ${missing.join(', ')}. ` +
      `Append {idx, version:"7", when, tag, breakpoints:true} for each, continuing the existing idx and when sequence. ` +
      `Without it these migrations are ordered wrong — silently.`,
  );
}

const orphans = journalTags.filter((t) => t && !sqlTags.includes(t));
if (orphans.length) {
  problems.push(
    `${orphans.length} journal entr(ies) name a .sql file that does not exist: ${orphans.join(', ')}.`,
  );
}

// idx must be a dense 0..n-1 sequence in order, and `when` must increase:
// drizzle replays in journal order, so a gap or a swap reorders the schema.
const idxBroken = entries.findIndex((e, i) => e?.idx !== i);
if (idxBroken !== -1) {
  problems.push(
    `journal idx is not a dense ascending sequence: entry ${idxBroken} (tag ${entries[idxBroken]?.tag}) has idx ${entries[idxBroken]?.idx}, expected ${idxBroken}.`,
  );
}

for (let i = 1; i < entries.length; i++) {
  if (!(entries[i]?.when > entries[i - 1]?.when)) {
    problems.push(
      `journal "when" does not increase at entry ${i} (${entries[i]?.tag}): ${entries[i]?.when} follows ${entries[i - 1]?.when}.`,
    );
    break;
  }
}

if (!problems.length) process.exit(0); // consistent: stay quiet

emit({
  systemMessage: `Migration/journal mismatch (${sqlTags.length} .sql files, ${entries.length} journal entries) — see the details returned to Claude.`,
  hookSpecificOutput: {
    hookEventName: 'PostToolUse',
    additionalContext:
      'MIGRATION JOURNAL CHECK FAILED for ' +
      migrationsDir +
      '\n\n' +
      problems.map((p) => `- ${p}`).join('\n') +
      '\n\nFix this before moving on. CLAUDE.md: a missing journal entry breaks migration ordering silently, ' +
      'and the CI job that would catch it does not run in this repository.',
  },
});
