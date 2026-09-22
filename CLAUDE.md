# Ugostiteljski POS — working notes for Claude

Multi-tenant hospitality POS. pnpm + turbo monorepo, 8 apps, 12 shared packages.

## Before you run anything

**cloud-api's tests and `tsc` need three workspace packages built first:**

```bash
npm run build --prefix packages/module-registry
npm run build --prefix packages/contracts
npm run build --prefix packages/entitlement-contracts
```

Without them you get ~16 failed suites of `TS2307: Cannot find module
'@pos/module-registry'` in files unrelated to your change. This looks like a
broken environment or a broken branch and it is neither — it has been
misdiagnosed that way more than once. It bites hardest in a fresh `git worktree`,
whose `node_modules` has no built `dist/`.

Run each app's suite from inside that app's directory:

| App                                        | Runner              | Command                                     |
| ------------------------------------------ | ------------------- | ------------------------------------------- |
| `apps/cloud-api`                           | Jest                | `npx jest` (build the packages above first) |
| `apps/cloud-worker`                        | Vitest              | `npx vitest run`                            |
| `apps/admin-web`, `apps/central-admin-web` | Vitest              | `npx vitest run`                            |
| `apps/pos-web`                             | Vitest + Playwright | `npx vitest run`, `npm run test:browser`    |

## What this machine can and cannot do

As of 2026-09-22 this machine has: a real local PostgreSQL 16 server (Windows
service `postgresql-x64-16`, port 5432, default `postgres`/`postgres`
credentials), Docker Desktop (WSL2 backend, must be started manually from the
Start menu or `docker info` fails with "Docker Desktop is unable to start" —
there is no CLI-only way to bring the backend up), and a Redis 7 container
(`docker run -d --name pos-redis -p 6379:6379 redis:7-alpine`, matching CI's
image — start it if `docker ps` does not show it running). None of that means
no database or no queue, the way it used to:

- `apps/cloud-api/test/postgres/` (`npm run test:postgres`) is the ONLY tier
  that touches a database, and it now runs HERE as well as in CI. Without
  `DATABASE_URL` it falls back to PGlite — PostgreSQL compiled to WebAssembly,
  in-process, no Docker — and applies every migration to it first. With
  `DATABASE_URL` set to the local server above (pointed at a database that has
  had every migration applied — `drizzle-kit migrate` on this machine exits 1
  with no useful error for reasons not yet diagnosed; applying
  `test/postgres/db.ts`'s own `readMigrationFiles()`/statement-splitting logic
  directly against a `pg.Client` works and is what proved this tier green on
  2026-09-22), it uses that real server, which is what CI does.
- So SQL migrations ARE verified locally now, with two caveats that matter:
  PGlite is PostgreSQL 18 while the local server and CI both pin/run Postgres
  16, so a PGlite-only run is a fast check, never a full substitute; and PGlite
  is single-connection in a way that does not fail loudly (a second instance
  opens a diverging snapshot), so concurrency specs are refused by
  `requireRealConcurrency()` on PGlite rather than allowed to produce
  meaningless passes — those three specs (`single-winner-concurrency.postgres.spec.ts`)
  DO run, and have been proven to pass, against the local real server.
- `apps/cloud-worker/src/workers/notification-worker.redis.test.ts` is the
  equivalent real-Redis tier: a real BullMQ `Queue`/`Worker` pair against
  the local Redis container, proving a job survives an actual Redis round
  trip, that BullMQ's own attempts/backoff really retry a transient failure,
  and that `UnrecoverableError` really stops retries at attempt 1 rather
  than burning the full budget — none of which the mocked
  `NotificationWorker.test.ts` can misrepresent, since a mock only ever does
  what the test told it to. It pings Redis in `beforeAll` and calls
  `ctx.skip()` per-test when unreachable, so it runs wherever the container
  does and degrades cleanly (not silently) where it does not.
- `npm run test:e2e` does NOT touch a database, despite the name: every
  `*.e2e-spec.ts` either overrides the Drizzle providers with in-memory doubles
  or never imports `DatabaseModule`. `test:analytics:postgres` still works as an
  alias for the Postgres tier.
- Anything needing a live backend can't be exercised end to end.

Say this plainly when it applies. Do not imply a migration or a Postgres-tier test
passed when it has only been written.

## Database migrations are hand-written

`apps/cloud-api/src/database/migrations/` is maintained by hand from `0014` on —
`meta/` only holds snapshots up to `0013`. **Do not run `drizzle-kit generate`**;
it would diff against those stale snapshots and emit an enormous wrong migration.

Write the `.sql` yourself with `IF NOT EXISTS` guards, `--> statement-breakpoint`
separators and a comment explaining _why_ the change exists (`0017_kds_sla_alert_marker.sql`
is the house style), **and** append the matching entry to `meta/_journal.json`
(`{idx, version:'7', when, tag, breakpoints:true}`, `when` continuing the existing
sequence). A missing journal entry breaks migration ordering silently.

**The `IF NOT EXISTS` rule covers `0014`+ only, and `0000`–`0013` cannot be made
to follow it.** Measured, not assumed: re-applying the whole journal fails on
`0001` at a bare `ALTER TABLE ... ADD CONSTRAINT` — drizzle-kit emitted those
with no `DO`/`EXCEPTION` wrapper. Do not "fix" them. Editing an applied
migration changes its hash, and drizzle would then treat it as new; the journal
is what stops those files from ever running twice. The re-apply guarantee this
project makes is over the migrations it writes itself, and
`test/postgres/migrations.postgres.spec.ts` asserts exactly that range.

## Conventions that are load-bearing

These are not style preferences — breaking them has caused real defects here.

- **Never fake success.** An unconfigured or failed provider records an honest
  failure with a human-readable reason; it never reports success and never drops
  silently. Every integration ships a real implementation _and_ a Noop one chosen
  by config (`noop-push.provider.ts`, `noop-email.provider.ts`,
  `NoopNotificationQueueProvider`, `MockFiscalProvider`).
- **Claim, don't check-then-write.** For anything concurrent, make the UPDATE
  itself the guard — conditional on the state you read, with its returned row
  checked — inside a transaction. See `DeviceService.redeemPairingCode`,
  `KdsService.getBoard`, `PaymentService.closeCashSession`. A read-then-write
  status check is a TOCTOU bug in this codebase, not a nitpick.
- **Tenant-scope every query.** `TenancyGuard` establishes `request.tenantId` and
  throws when it is missing; service predicates must still filter on it. Location
  ids arrive from the client and are _not_ authorization.
- **Money is integer minor units** (`*Minor` fields). Never floats.
- **Comment the why, not the what**, at the density of the surrounding file.
- **Serbian for user-facing strings, English for code comments.**
- Reconciliation rows (`notification_deliveries`, cash sessions) must always end
  in a terminal state that reflects reality — never left `queued`, never carrying
  both a success and a failure timestamp.

## Testing traps specific to this repo

- Several suites use hand-rolled fake DB harnesses instead of a real database.
  They silently do not evaluate predicates they were never taught: the payments
  harness could not evaluate `IS NULL` until it was extended, which made a test
  pass vacuously. If a test asserts a filter works, delete the filter and confirm
  the test fails.
- `describe.skip` still executes the describe callback, so a DB connection opened
  in the body throws even when the suite is meant to skip. Open it in `beforeAll`.
- `testMatch` globs misbehave on Windows when `rootDir` is relative — prefer
  `testRegex`, as `jest-e2e.json` does.

## What is automated in .claude/

These enforce rules stated elsewhere in this file. They exist because the rules
were being broken while written down, and because `ci.yml` has never run here
(no git remote), so nothing downstream catches the mistakes either.

**Hooks** (`.claude/hooks/`, registered in `.claude/settings.json`):

- `block-drizzle-generate.mjs` — PreToolUse on Bash, refuses the forbidden
  drizzle generate command in both its direct form and its npm-script alias.
  Heredoc bodies are exempt, so writing docs about the rule is not blocked.
  Its controls live in `block-drizzle-generate.cases.json`; run them with
  `node .claude/hooks/run-cases.mjs .claude/hooks/block-drizzle-generate.mjs .claude/hooks/block-drizzle-generate.cases.json`
  after any change to the pattern.
- `check-migration-journal.mjs` — PostToolUse on Write/Edit under the
  migrations directory. Checks that every `.sql` has a journal entry, every
  entry has a `.sql`, `idx` is dense, and `when` strictly increases. Silent
  when consistent. It found three broken `when` values on its first run.

  The same checks also run as an ordinary test
  (`apps/cloud-api/src/database/migration-integrity.spec.ts`), plus the house
  style for hand-written migrations (`0014`+ must open with a `--` comment and
  carry a guard). The hook gives the faster feedback on the machine it is
  configured on; the spec is the one that gates, in CI and for contributors who
  have no hook.

- `check-tenant-scoping.mjs` — PostToolUse on Write/Edit under
  `apps/cloud-api/src/modules/`. Runs the three audit heuristics from
  `docs/superpowers/plans/2026-09-07-post-task-5-roadmap.md` on the file that
  was just written: a handler taking the tenant id itself from the client, a
  handler reading a client-supplied scoping id (`locationId`, `areaId`,
  `tableId`, `warehouseId`, `stationId`) while never touching the authenticated
  principal, and a service under a tenant-owned module that mentions `tenantId`
  nowhere at all.

  **It warns; it never blocks.** A hook that blocks legitimate code gets
  disabled, and a disabled audit is the state this file exists to prevent.

  Two exceptions are read from the code rather than from a list of filenames:
  `@SkipTenancy()` on a handler (the route has no authenticated tenant — the
  Site Gateway entitlement endpoint), and a body that compares the client's
  value against `request.tenantId` (the value is checked, not trusted). A
  service that is legitimately tenant-free goes in `TENANT_FREE_SERVICES` in
  the hook, **with its reason** — an entry without one cannot be told apart
  from silencing a real finding.

  It does NOT chase helper indirection: `AnalyticsController` reaches the
  tenant through `buildFilters(query, request)` and is deliberately not
  flagged. Teaching the hook one helper's name would leave the next one
  invisible. That gap is closed by the type system instead — every service
  method takes a required `tenantId`, so dropping it is a compile error.

  Controls in `check-tenant-scoping.cases.json`, run with
  `node .claude/hooks/run-cases.mjs .claude/hooks/check-tenant-scoping.mjs .claude/hooks/check-tenant-scoping.cases.json`.
  They mix live repo files with synthetic fixtures on purpose: the live ones
  fail when a controller drifts, and the fixtures reproduce shapes the
  repository no longer contains, so a rule whose defect class has already been
  remediated is still proven to fire.

**Agents** (`.claude/agents/`): `tenant-isolation-reviewer`,
`fake-success-auditor` (the two failure conventions above),
`test-vacuity-auditor` (mutates the code a test claims to cover and proves the
test fails).

**Skills** (`.claude/skills/`): `/verify-suite` (the package-build ritual and
per-app runners), `/create-migration` (house style plus the journal entry).

Note this repo is often opened with its _parent_ folder as the project root. In
that layout the HOOKS work — they are registered in the parent's
`.claude/settings.json`, pointing at `repo/.claude/hooks/`. **The agents and
skills do not**, because those are discovered by directory convention rather
than by settings, so `repo/.claude/agents/` and `repo/.claude/skills/` are
simply invisible from the parent root. Measured, not assumed: a session opened
that way reported `Agent type 'tenant-isolation-reviewer' not found` and listed
only the globally installed agents.

The fix, applied on this machine, is a directory junction from the parent into
the repo (no elevation needed on Windows):

```bash
cd "D:/Claude/Ugostiteljski POS"
cmd //c 'mklink /J ".claude\agents" "repo\.claude\agents"'
cmd //c 'mklink /J ".claude\skills" "repo\.claude\skills"'
```

Agents and skills are enumerated when a session starts, so this takes effect in
the NEXT session, not the one that creates it.

## Git

Default branch is **`master`**. Commit messages: imperative subject, body
explaining _why_. Do not push or merge without being asked.
