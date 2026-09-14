---
name: verify-suite
description: Run this monorepo's test suites the way they actually work — building the three workspace packages cloud-api depends on before touching Jest, and using each app's own runner from inside its own directory. Use before claiming a change is verified, and whenever a suite fails with TS2307 "Cannot find module '@pos/...'".
disable-model-invocation: true
---

# verify-suite

## The one thing this exists for

`apps/cloud-api`'s Jest suite and `tsc` need three workspace packages **built**
first:

```bash
npm run build --prefix packages/module-registry
npm run build --prefix packages/contracts
npm run build --prefix packages/entitlement-contracts
```

Without them you get roughly **16 failed suites** of
`TS2307: Cannot find module '@pos/module-registry'`, in files that have nothing
to do with your change.

This looks exactly like a broken branch or a broken environment, and it is
neither. It has been misdiagnosed that way more than once — CLAUDE.md warns
about it, and it still recurred in a later session, where it was written up a
second time as an "environment finding". It bites hardest in a fresh
`git worktree`, whose `node_modules` has no built `dist/`.

If you see TS2307 for a `@pos/*` package: build these three, then run again.
Do not investigate the branch.

## Runners

Run each from **inside that app's directory** — not from the repo root.

| App                      | Runner              | Command                                       |
| ------------------------ | ------------------- | --------------------------------------------- |
| `apps/cloud-api`         | Jest                | `npx jest` (build the three packages first)   |
| `apps/cloud-worker`      | Vitest              | `npx vitest run`                              |
| `apps/admin-web`         | Vitest              | `npx vitest run`                              |
| `apps/central-admin-web` | Vitest              | `npx vitest run`                              |
| `apps/pos-web`           | Vitest + Playwright | `npx vitest run`, then `npm run test:browser` |

Type checks: `npx tsc --noEmit` from inside the app.

## Procedure

1. Build the three packages above. Each must exit 0 — a failed build here makes
   every later failure meaningless.
2. Run the suite for every app your change touched, plus `cloud-api` if you
   touched anything shared.
3. Run `npx tsc --noEmit` for those same apps.
4. Report the actual counts (`70 suites, 1058 tests`), not "tests pass".

## What this machine cannot verify

There is no Docker, Postgres or Redis here. So:

- SQL migrations are **never** verified locally.
- `apps/cloud-api/test/postgres/` (`npm run test:analytics:postgres`) is CI-only
  by design and skips cleanly when `DATABASE_URL` is unset. A clean skip is the
  expected outcome, not a pass.
- Anything needing a live backend cannot be exercised end to end.

Say this plainly whenever it applies. Never imply a migration or a Postgres-tier
test passed when it has only been written.

**And note what CI does not cover either.** `.github/workflows/ci.yml` has never
executed in this repository — there is no git remote. Until one exists, "CI will
catch it" is false, and the migration and integration tiers are verified
nowhere. See `docs/github-settings.md`.

## A passing suite is not proof the test is load-bearing

Several suites use hand-rolled fake DB harnesses that silently do not evaluate
predicates they were never taught. If a test asserts that a filter or a tenant
predicate works, delete the predicate and confirm the test fails — the
`test-vacuity-auditor` agent does this systematically.
