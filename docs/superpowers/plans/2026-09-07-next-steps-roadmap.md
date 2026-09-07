# Next Steps Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> Before tearing down any worktree used to execute this plan, copy out anything
> written to gitignored paths — review ledgers under `.superpowers/` do not
> survive `git worktree remove` (observation 0001 in the task-observer log).

**Goal:** Convert the remaining audit risks into work that can actually be
verified, and sequence the parts that cannot be verified yet behind the one
thing that unblocks them.

**Architecture:** Three phases, ordered by what the environment can prove
today. Phase A is fully verifiable on this machine and lands now. Phase B is
written but unprovable until a git remote exists, so it is sequenced behind
that single precondition rather than started blind. Phase C needs product
decisions before any code.

**Tech Stack:** NestJS 10 + Jest (cloud-api), Drizzle ORM 0.33 + PostgreSQL 16,
pnpm + turbo monorepo.

**Spec:** `PHASE_COMPLETENESS_AUDIT.md` (risks R1, R2, R5) and
`docs/superpowers/plans/2026-09-07-r1-real-database-test-tier.md`, which this
plan sequences rather than replaces.

## Global Constraints

- **Never fake success.** An unconfigured or failed provider records an honest
  failure with a human-readable reason; it never reports success and never
  drops silently.
- **Tenant-scope every query.** Client-supplied ids are not authorization.
- **Money is integer minor units** (`*Minor` fields). Never floats.
- **Serbian for user-facing strings, English for code comments.**
- **Comment the why, not the what**, at the density of the surrounding file.
- **Migrations are hand-written** from `0014` on. Never run drizzle's generate
  command; a PreToolUse hook refuses it.
- **Before running cloud-api's tests or `tsc`**, build three workspace
  packages: `packages/module-registry`, `packages/contracts`,
  `packages/entitlement-contracts`. Skipping this produces ~16 unrelated
  `TS2307` failures that look like a broken branch.
- **Do not push or merge without being asked.** Default branch is `master`.

---

## The bottleneck, stated once

Everything database-shaped in the audit — R1's tenant isolation, transaction
and migration tiers — is blocked on a single fact, not on effort:

**There is no git remote, so no CI workflow has ever run, and there is no
Docker, Postgres or Redis on this machine.**

That is why `pnpm test:e2e` had been failing on 8 of 21 suites without anyone
knowing until it was run by hand, and why two webhook migrations sit written
but never executed. Writing five more spec files that have never run once is
how a suite acquires bugs that read like product bugs, so Phase B does not
start until CI can execute it.

Creating the remote is a decision for the repository owner, not a task here.
Phase A is everything worth doing that does not depend on it.

---

# PHASE A — verifiable today

## Task A1: Migration integrity as a test, not only a hook

Today `.claude/hooks/check-migration-journal.mjs` checks migration/journal
parity, and it works — it caught three broken `when` values on its first run,
and those had silently skipped migrations `0009`, `0010` and `0013` on any
incrementally-migrated database. But a hook only runs on this machine, for
whoever has it configured. The same checks are pure filesystem reads, so they
belong in the test suite where CI and every contributor run them.

**Files:**

- Create: `apps/cloud-api/src/database/migration-integrity.spec.ts`
- Modify: `CLAUDE.md` (one line, pointing at the spec beside the hook)

**Interfaces:**

- Consumes: nothing from other tasks.
- Produces: nothing other tasks depend on.

**Facts this task relies on, already verified against the tree:** 22 `.sql`
files and 22 journal entries; every tag's 4-digit prefix equals its `idx`;
every entry has `version: '7'` and `breakpoints: true`; all 8 hand-written
migrations (`0014`+) begin with a `--` comment and contain a guard
(`IF NOT EXISTS`, `IF EXISTS`, or a `DO $$` block); all 14 drizzle-generated
ones (`0000`–`0013`) have no leading comment, which is why the house-style
assertions are scoped to `0014`+.

- [ ] **Step 1: Write the failing test**

Create `apps/cloud-api/src/database/migration-integrity.spec.ts`:

```ts
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

/**
 * Migration/journal integrity.
 *
 * These checks also exist as a PreToolUse hook
 * (.claude/hooks/check-migration-journal.mjs), which is what caught three
 * broken `when` values that had silently skipped migrations 0009, 0010 and
 * 0013. A hook only protects the machine it is configured on; the checks are
 * pure filesystem reads, so they belong here too, where CI and every
 * contributor run them.
 *
 * `when` is the one that matters most and is the least obvious. It is not a
 * timestamp for humans: drizzle applies a migration only when its `when`
 * exceeds the maximum already recorded in the database
 * (pg-core/dialect.cjs), so an entry whose `when` goes backwards is never
 * applied — no error, no warning, no row.
 */

const MIGRATIONS_DIR = join(__dirname, 'migrations');
const JOURNAL_PATH = join(MIGRATIONS_DIR, 'meta', '_journal.json');

/** Migrations from 0014 on are hand-written; 0000-0013 are drizzle output and
 *  are deliberately exempt from the house-style rules below. */
const FIRST_HAND_WRITTEN_IDX = 14;

interface JournalEntry {
  idx: number;
  version: string;
  when: number;
  tag: string;
  breakpoints: boolean;
}

function sqlTags(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .map((f) => basename(f, '.sql'))
    .sort();
}

function journalEntries(): JournalEntry[] {
  const parsed = JSON.parse(readFileSync(JOURNAL_PATH, 'utf8'));
  return parsed.entries as JournalEntry[];
}

function idxOf(tag: string): number {
  return Number.parseInt(tag.slice(0, 4), 10);
}

function sqlBody(tag: string): string {
  return readFileSync(join(MIGRATIONS_DIR, `${tag}.sql`), 'utf8');
}

describe('migration/journal integrity', () => {
  it('has a journal entry for every .sql file', () => {
    const tags = journalEntries().map((e) => e.tag);
    const missing = sqlTags().filter((t) => !tags.includes(t));
    expect(missing).toEqual([]);
  });

  it('has a .sql file for every journal entry', () => {
    const tags = sqlTags();
    const orphans = journalEntries()
      .map((e) => e.tag)
      .filter((t) => !tags.includes(t));
    expect(orphans).toEqual([]);
  });

  it('numbers idx densely from 0, in array order', () => {
    const actual = journalEntries().map((e) => e.idx);
    const expected = actual.map((_, i) => i);
    expect(actual).toEqual(expected);
  });

  it('matches each tag prefix to its idx', () => {
    const mismatched = journalEntries()
      .filter((e) => idxOf(e.tag) !== e.idx)
      .map((e) => `${e.tag} has idx ${e.idx}`);
    expect(mismatched).toEqual([]);
  });

  it('increases `when` strictly, so no migration is skipped at apply time', () => {
    const entries = journalEntries();
    const regressions = entries
      .filter((e, i) => i > 0 && e.when <= entries[i - 1]!.when)
      .map((e) => `${e.tag} (${e.when}) does not exceed its predecessor`);
    expect(regressions).toEqual([]);
  });

  it('uses version 7 with breakpoints on every entry', () => {
    const wrong = journalEntries()
      .filter((e) => e.version !== '7' || e.breakpoints !== true)
      .map((e) => e.tag);
    expect(wrong).toEqual([]);
  });

  describe('house style, for hand-written migrations only', () => {
    const handWritten = () => sqlTags().filter((t) => idxOf(t) >= FIRST_HAND_WRITTEN_IDX);

    it('opens each one with a comment explaining why it exists', () => {
      const undocumented = handWritten().filter((t) => !sqlBody(t).trimStart().startsWith('--'));
      expect(undocumented).toEqual([]);
    });

    it('guards each one so re-applying it is harmless', () => {
      const unguarded = handWritten().filter(
        (t) => !/IF NOT EXISTS|IF EXISTS|DO \$\$/i.test(sqlBody(t))
      );
      expect(unguarded).toEqual([]);
    });

    it('covers at least the hand-written range, so the suite cannot pass vacuously', () => {
      // Without this, deleting every hand-written migration would make the two
      // assertions above pass over an empty list.
      expect(handWritten().length).toBeGreaterThanOrEqual(8);
    });
  });
});
```

- [ ] **Step 2: Run it and watch it pass, then prove it is not vacuous**

Run:

```bash
cd apps/cloud-api && npx jest src/database/migration-integrity.spec.ts
```

Expected: 9 passing.

A green run here proves nothing on its own — every assertion is of the form
"this list is empty", which an empty input also satisfies. Mutate and confirm
each guard bites:

```bash
node -e "const f='apps/cloud-api/src/database/migrations/meta/_journal.json';const fs=require('fs');const j=JSON.parse(fs.readFileSync(f));j.entries[15].when=1;fs.writeFileSync(f,JSON.stringify(j,null,2)+'\n')"
cd apps/cloud-api && npx jest src/database/migration-integrity.spec.ts
```

Expected: the `when` test FAILS naming entry 15. Restore with
`git checkout -- apps/cloud-api/src/database/migrations/meta/_journal.json`
and confirm `git status` is clean before continuing.

- [ ] **Step 3: Point CLAUDE.md at the spec**

In `CLAUDE.md`, in the "What is automated in .claude/" section, after the
`check-migration-journal.mjs` bullet, add:

```markdown
The same checks also run as a normal test
(`apps/cloud-api/src/database/migration-integrity.spec.ts`), so they apply in
CI and for contributors who do not have the hook configured. The hook gives
the faster feedback; the spec is the one that gates.
```

- [ ] **Step 4: Run the full cloud-api suite**

```bash
npm run build --prefix packages/module-registry
npm run build --prefix packages/contracts
npm run build --prefix packages/entitlement-contracts
cd apps/cloud-api && npx jest
```

Expected: 1085 passing (1076 + 9).

- [ ] **Step 5: Commit**

```bash
git add apps/cloud-api/src/database/migration-integrity.spec.ts CLAUDE.md
git commit -m "Check migration/journal integrity in the suite, not only in a hook"
```

---

## Task A2: Stop the admin-web login from silently disappearing again

The seed had no `password_hash` for employees, so no account could log into
admin-web at all — the form rendered, every attempt failed, and the message
blamed the credentials. That is fixed (`dc8488f`), but nothing prevents it
recurring: the hashing lives inside `seed.ts`, which runs `main()` at import
and therefore cannot be imported by a test.

**Files:**

- Create: `apps/cloud-api/src/database/seed-credentials.ts`
- Create: `apps/cloud-api/src/database/seed-credentials.spec.ts`
- Modify: `apps/cloud-api/src/database/seed.ts` (import from the new module
  instead of declaring the helpers inline)

**Interfaces:**

- Consumes: `PasswordHasherService` from
  `apps/cloud-api/src/common/security/password-hasher.service`.
- Produces: `DEMO_EMPLOYEE_PASSWORD: string`, `hashPassword(plaintext: string):
Promise<string>`, `hashPin(pin: string): string` — `seed.ts` imports all
  three; no other caller.

- [ ] **Step 1: Write the failing test**

Create `apps/cloud-api/src/database/seed-credentials.spec.ts`:

```ts
import { PasswordHasherService } from '../common/security/password-hasher.service';
import { DEMO_EMPLOYEE_PASSWORD, hashPassword, hashPin } from './seed-credentials';

/**
 * The seed writes credential hashes; PasswordHasherService reads them. Those
 * are two files with no reference between them, and when they disagreed the
 * symptom was a login form that rejected every attempt with "wrong password"
 * — pointing at the credentials rather than at a column the seed never filled.
 *
 * This spec is the reference between them.
 */
describe('seed credentials are verifiable by the service that reads them', () => {
  const hasher = new PasswordHasherService();

  it('produces an employee password hash the hasher accepts', async () => {
    const stored = await hashPassword(DEMO_EMPLOYEE_PASSWORD);
    await expect(hasher.verify(DEMO_EMPLOYEE_PASSWORD, stored)).resolves.toBe(true);
  });

  it('rejects a wrong password against that hash', async () => {
    const stored = await hashPassword(DEMO_EMPLOYEE_PASSWORD);
    await expect(hasher.verify('not-the-password', stored)).resolves.toBe(false);
  });

  it('produces argon2id, not the legacy format, for new hashes', async () => {
    // The legacy PBKDF2 format stays readable for hashes already in databases,
    // but anything newly written must be argon2 .
    expect(await hashPassword('x')).toMatch(/^\$argon2id\$/);
  });

  it('produces a PIN hash the hasher still accepts via its legacy path', async () => {
    const stored = hashPin('1234');
    expect(stored).toMatch(/^[a-f0-9]{32}:[a-f0-9]{128}$/);
    await expect(hasher.verify('1234', stored)).resolves.toBe(true);
    await expect(hasher.verify('9999', stored)).resolves.toBe(false);
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

```bash
cd apps/cloud-api && npx jest src/database/seed-credentials.spec.ts
```

Expected: FAIL — `Cannot find module './seed-credentials'`.

- [ ] **Step 3: Extract the helpers**

Create `apps/cloud-api/src/database/seed-credentials.ts`, moving the two
helpers out of `seed.ts` unchanged apart from the export keyword:

```ts
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import * as argon2 from 'argon2';

/**
 * Credential hashing used by the seed.
 *
 * Extracted from seed.ts so it can be tested: seed.ts calls main() at import
 * time, so importing it from a spec would try to connect to Postgres.
 * seed-credentials.spec.ts pins these against the service that reads them.
 */

/** Demo password for every seeded employee — the admin-web login. */
export const DEMO_EMPLOYEE_PASSWORD = 'Demo!1234';

/** Argon2id, matching PasswordHasherService.ARGON2_OPTIONS. */
export function hashPassword(plaintext: string): Promise<string> {
  return argon2.hash(plaintext, {
    type: argon2.argon2id,
    memoryCost: 19456,
    timeCost: 2,
    parallelism: 1,
  });
}

/**
 * PBKDF2 PIN hash in the legacy `salt:hash` format PasswordHasherService.verify()
 * still accepts — 32 hex of salt, a colon, 128 hex of hash. This is why the
 * demo PIN "1234" works on pos-web and kds-web.
 */
export function hashPin(pin: string): string {
  const salt = randomBytes(16).toString('hex');
  const hash = pbkdf2Sync(pin, salt, 100000, 64, 'sha512').toString('hex');
  return `${salt}:${hash}`;
}
```

Then in `seed.ts`, delete both helper definitions and the now-unused
`DEMO_EMPLOYEE_PASSWORD` constant, and import them instead:

```ts
import { DEMO_EMPLOYEE_PASSWORD, hashPassword, hashPin } from './seed-credentials';
```

- [ ] **Step 4: Run the tests**

```bash
cd apps/cloud-api && npx jest src/database/seed-credentials.spec.ts && npx tsc --noEmit
```

Expected: 4 passing, tsc exit 0.

- [ ] **Step 5: Commit**

```bash
git add apps/cloud-api/src/database/seed-credentials.ts apps/cloud-api/src/database/seed-credentials.spec.ts apps/cloud-api/src/database/seed.ts
git commit -m "Pin the seed's credential hashing against the service that reads it"
```

---

## Task A3: Give admin-web a tenant id it can actually use

`LoginDto` requires a UUID `tenantId`; admin-web reads it from
`NEXT_PUBLIC_DEFAULT_TENANT_ID`, which ships empty in `.env.example`. The seed
now prints the value (`dc8488f`), but a developer still has to copy it by hand
and nothing says so where they would look.

**Files:**

- Modify: `apps/admin-web/.env.example`
- Modify: `apps/admin-web/README.md` (create the setup section if absent)

**Interfaces:** none.

- [ ] **Step 1: Document the variable where it is read**

In `apps/admin-web/.env.example`, replace the bare
`NEXT_PUBLIC_DEFAULT_TENANT_ID=` line with:

```bash
# The tenant this admin instance signs into. LoginDto requires it as a UUID
# alongside the email and password — an empty value here makes every login
# fail validation before the credentials are even checked.
#
# `pnpm --filter @ugostiteljski-pos/cloud-api db:seed` prints the seeded value
# on its last lines, together with the demo login. Copy it here.
NEXT_PUBLIC_DEFAULT_TENANT_ID=
```

- [ ] **Step 2: Add the same three lines to the app README**

Under a `## Local setup` heading in `apps/admin-web/README.md`, state: run the
seed, copy the printed tenant id into `NEXT_PUBLIC_DEFAULT_TENANT_ID`, sign in
with the printed demo credentials. Name the fact that a blank tenant id
produces a validation failure that reads like a wrong password.

- [ ] **Step 3: Commit**

```bash
git add apps/admin-web/.env.example apps/admin-web/README.md
git commit -m "Say where admin-web's tenant id comes from"
```

---

# PHASE B — unblocked by a git remote

Do not start these until `git remote -v` returns something and one CI run has
completed. Each is written in
`docs/superpowers/plans/2026-09-07-r1-real-database-test-tier.md`; that plan is
the spec, and this is only the ordering.

- [ ] **B1 — first pipeline.** Push, watch `ci-gate`, fix what the run reveals.
      Expect surprises: this is the first execution of thirteen jobs. Nothing
      below is trustworthy until this is green once.
- [ ] **B2 — R1 Task 4, migrations against a fresh database.** Smallest of the
      remaining tiers, and the only place migrations `0020` and `0021` will
      ever have been executed. Do this before B3 so later tiers run against a
      schema that is proven to apply.
- [ ] **B3 — R1 Task 2, tenant isolation in real SQL.** The highest-value tier:
      it proves the predicates that the hand-rolled fake harnesses cannot.
      Mutation-check every scoping test.
- [ ] **B4 — R1 Task 3, transactions and single-winner concurrency.**
      `closeCashSession` first — a double close corrupts money.
- [ ] **B5 — R1 Task 5, notification delivery invariants against real rows.**

---

# PHASE C — needs a decision before any code

These are the remaining half of audit risk R2. Neither is blocked on tooling;
both are blocked on a product answer, and guessing would mean writing a report
whose numbers are wrong in a way nobody notices.

- [ ] **C1 — inventory valuation / COGS.** Needs the costing method decided:
      weighted average (`inventoryProducts.averageCostMinor` already exists),
      FIFO, or standard cost. FIFO would need a migration to keep per-receipt
      layers; the other two would not.
- [ ] **C2 — labor / shift reports.** Needs a shift schema, which does not
      exist. Decide whether a shift is derived from cash sessions (already
      modelled) or is its own entity with a roster.

---

## Self-review

**Spec coverage.** R1 → Phase B, sequenced behind the remote and pointing at
its own plan. R5 → already closed (`c7eacfd`). R2 → Phase C, with the specific
decision each half waits on. The migration-integrity gap that R1's Task 4
covers only in CI is additionally covered today by A1. The seed and tenant-id
gaps found while working are A2 and A3.

**Placeholder scan.** Every step names exact paths and carries the literal
content to write. Phase B and C items are deliberately not broken into steps:
B's tasks live in the R1 plan, and C's cannot be specified until the decision
is made — that is stated rather than filled with "TBD".

**Type consistency.** `hashPassword`, `hashPin` and `DEMO_EMPLOYEE_PASSWORD`
keep the names `seed.ts` already uses, so the extraction in A2 is an import
change and nothing else. `JournalEntry` in A1 is local to its spec.
