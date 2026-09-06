#!/usr/bin/env node
/**
 * PreToolUse(Bash) guard: refuse `drizzle-kit generate`.
 *
 * Why this exists as a hook rather than a line in CLAUDE.md: the rule is
 * absolute and its violation is expensive and non-obvious. `meta/` holds
 * snapshots only up to 0013, while migrations are hand-written from 0014 on.
 * A generate run therefore diffs the current schema against a snapshot that
 * is ~7 migrations stale and emits one enormous migration that re-creates
 * objects which already exist. Prose asks the reader to remember; this
 * refuses.
 *
 * Both spellings are caught. `drizzle-kit generate` is the direct form;
 * `db:generate` is the npm-script alias declared in
 * apps/cloud-api/package.json:21, which is how the command is actually
 * typed most of the time (`pnpm db:generate`, `npm run db:generate`).
 * A pattern that only knew the direct form would be inert against the
 * spelling this repository really uses.
 *
 * `drizzle-kit migrate` / `push` / `studio` are deliberately NOT blocked —
 * only generate consults the stale snapshots.
 */

const DIRECT = /\bdrizzle-kit(?:\.cmd)?\b[^;&|]*\bgenerate\b/i;
const ALIAS = /\bdb:generate\b/i;

/**
 * Heredoc bodies are data, not commands. Writing a file that *documents* the
 * forbidden command — this repository's own CLAUDE.md does exactly that — sends
 * the words through Bash inside a heredoc, and matching them there blocks an
 * edit that runs nothing. Observed on the first attempt to document this hook.
 *
 * So consider only the text before the first heredoc operator: that is the part
 * the shell executes. Everything after it is content being written somewhere.
 * A quoted argument (`echo "pnpm db:generate"`) is deliberately still matched —
 * it is cheap to rephrase, and narrowing further would start guessing at shell
 * quoting, where a wrong guess lets the real command through.
 */
function executablePart(command) {
  const heredoc = command.search(/<<-?\s*['"]?[A-Za-z_][A-Za-z0-9_]*['"]?/);
  return heredoc === -1 ? command : command.slice(0, heredoc);
}

const REASON = [
  'Blocked: this repository forbids `drizzle-kit generate` (CLAUDE.md, "Database migrations are hand-written").',
  '',
  'apps/cloud-api/src/database/migrations/meta/ only holds snapshots up to 0013;',
  'everything from 0014 on is hand-written. generate would diff against those stale',
  'snapshots and emit one enormous, wrong migration.',
  '',
  'Write the .sql by hand instead: IF NOT EXISTS guards, `--> statement-breakpoint`',
  'separators, a comment explaining why the change exists (0017_kds_sla_alert_marker.sql',
  'is the house style), and a matching entry appended to meta/_journal.json.',
].join('\n');

let raw = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) raw += chunk;

let command;
try {
  command = JSON.parse(raw)?.tool_input?.command;
} catch {
  // Unparseable input means the guard cannot answer, which is not the same as
  // "the command is safe". Fail open so a payload change never blocks every
  // Bash call, but say so out loud rather than passing silently.
  process.stdout.write(
    JSON.stringify({
      systemMessage:
        'block-drizzle-generate: could not parse hook input; the drizzle-kit guard did not run for this command.',
    }),
  );
  process.exit(0);
}

if (typeof command !== 'string') process.exit(0);

const executable = executablePart(command);
if (!(DIRECT.test(executable) || ALIAS.test(executable))) {
  process.exit(0);
}

process.stdout.write(
  JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: REASON,
    },
  }),
);
