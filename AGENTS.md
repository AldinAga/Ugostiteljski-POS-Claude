# AGENTS.md

Multi-tenant point-of-sale system for hospitality venues: a cloud API and background worker, a
local site gateway, web apps for the till, kitchen, guests and venue admin, and an owner mobile app.
TypeScript monorepo on pnpm workspaces and Turborepo. Working notes with the full reasoning behind
the rules below are in [CLAUDE.md](CLAUDE.md).

## Map

| Path                       | What it is (`package name`)                                                     |
| -------------------------- | ------------------------------------------------------------------------------- |
| `apps/cloud-api`           | NestJS API, Drizzle on PostgreSQL (`@ugostiteljski-pos/cloud-api`)              |
| `apps/cloud-worker`        | BullMQ background job worker (`@pos/cloud-worker`)                              |
| `apps/site-gateway`        | Local gateway service on SQLite (`@ugostiteljski-pos/site-gateway`)             |
| `apps/admin-web`           | Venue admin, Next.js (`@pos/admin-web`)                                         |
| `apps/pos-web`             | Touch POS, React + Vite PWA (`@pos/pos-web`)                                    |
| `apps/kds-web`             | Kitchen display PWA (`@pos/kds-web`)                                            |
| `apps/guest-web`           | QR menu and guest ordering (`@pos/guest-web`)                                   |
| `apps/owner-mobile`        | Owner app, Expo / React Native (`@pos/owner-mobile`)                            |
| `packages/contracts`       | Shared API types and DTOs (`@pos/contracts`)                                    |
| `packages/event-contracts` | Event definitions and schemas (`@pos/event-contracts`)                          |
| `packages/module-registry` | Module dependencies, config validation, enablement (`@pos/module-registry`)     |
| `packages/api-client`      | Shared API client (`@pos/api-client`)                                           |
| `packages/config`          | Environment validation and config loading (`@pos/config`)                       |
| `packages/logging`         | Structured logging (`@pos/logging`)                                             |
| `packages/testing`         | Test utilities and fixtures (`@pos/testing`)                                    |
| `packages/ui-web`          | Web UI components (`@pos/ui-web`)                                               |
| `packages/ui-mobile`       | React Native components (`@ugostiteljski/ui-mobile`)                            |
| `infrastructure/`          | Docker, deployment, backup, monitoring ([README](infrastructure/README.md))     |
| `vendor/platform/`         | Vendored `@platform/*` tarballs (fiscal-rs, licensing, money, onboarding)       |

## Setup and commands

Node `>=20.19.0` (CI uses 20), pnpm 9 (pinned `pnpm@9.6.0`). Run from the repository root.

```bash
pnpm install --frozen-lockfile
pnpm turbo run build --filter="./packages/*"   # needed before linting or testing a single app
pnpm build
pnpm typecheck
pnpm lint                                       # CI also runs: pnpm lint -- --max-warnings=0
pnpm format:check                               # fix with: pnpm format
pnpm test                                       # unit tests (Jest and Vitest)
pnpm test:e2e                                   # cloud-api HTTP suite, in-memory DB doubles
```

Development servers:

```bash
pnpm dev                                                   # only packages that have a "dev" script
pnpm --filter @ugostiteljski-pos/cloud-api start:dev       # the API is NOT part of `pnpm dev`
pnpm --filter @pos/owner-mobile start                      # neither is the Expo app
```

Environment variables are listed in each app's `.env.example`. A local Docker stack is in
`infrastructure/docker/docker-compose.yml` ([notes](infrastructure/docker/README.md)).

Real-database and browser tests:

```bash
pnpm --filter @ugostiteljski-pos/cloud-api test:postgres
pnpm --filter @pos/pos-web test:browser:typecheck
pnpm --filter @pos/pos-web test:browser                    # Playwright, faked backend
pnpm --filter @pos/admin-web test:browser:typecheck
pnpm --filter @pos/admin-web test:browser
```

- `test:postgres` without `DATABASE_URL` runs on PGlite, a quick check only. Concurrency specs need a
  real PostgreSQL 16; with `DATABASE_URL` set, apply migrations to that database first. Windows setup:
  [runbook](docs/runbooks/local-postgresql-windows.md).
- Playwright needs Chromium once: `pnpm --filter @pos/pos-web exec playwright install chromium`.
- Some Redis tests in `cloud-worker` skip when Redis is unreachable. Report skips as skips.

## CI

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) is **manual only** (`workflow_dispatch`): a push
or PR does not run it, so run the checks locally. Its jobs cover format, lint, typecheck, unit,
contract tests, migrations, build, e2e plus Postgres tier, two browser suites and dependency and
secret scanning.

## Rules

- **Tenant scoping.** Global guards are registered in `apps/cloud-api/src/app.module.ts`; their order
  matters. `TenancyGuard` only checks client-supplied tenant selectors against the authenticated
  tenant. Every query must still filter by `tenantId`, and a client-supplied location, table or
  station id is not authorization. Opt out only with `@SkipTenancy()` on routes that have no tenant.
  See [ADR-0011](docs/adr/ADR-0011-tenant-isolation.md).
- **Money** is integer minor units (`*Minor` fields). Never floats.
- **Concurrency:** make the conditional `UPDATE` the guard inside a transaction and check the returned
  row. No check-then-write.
- **Never fake success.** A failed or unconfigured provider records a readable failure.
- **Language:** user-facing strings in Serbian, code comments in English.
- **Style:** Prettier ([`.prettierrc`](.prettierrc)), LF line endings (`.cmd`/`.bat` stay CRLF).
  `lint` scripts are report-only; do not add `--fix` to them.
- **Commits:** imperative subject, body explaining why. No conventional-commit prefix is required.
  Default branch is `master`. Do not push or merge unless asked.

## Migrations (cloud-api)

Migrations in `apps/cloud-api/src/database/migrations/` are **hand-written** from `0014` on.

- Do **not** run `drizzle-kit generate` (`db:generate`): its snapshots are stale.
- Add the `.sql` (opening `--` comment explaining why, `IF NOT EXISTS`-style guards,
  `--> statement-breakpoint` separators) **and** the entry in `meta/_journal.json` with a strictly
  increasing `when`. `src/database/migration-integrity.spec.ts` checks this.
- Never edit an applied migration.
- To apply them, CI and the Docker images use `infrastructure/docker/migrate.js`, not
  `drizzle-kit migrate`, which fails here without diagnostics. See the `migrations` job in `ci.yml`
  for the exact environment variables.
- Policy: [ADR-0016](docs/adr/ADR-0016-migration-policy.md).

## Pitfalls

- `TS2307: Cannot find module '@pos/...'` in files you did not touch means workspace packages have
  no `dist/` yet. Build them. Common in a fresh clone or worktree.
- `cloud-worker` imports the built output of `cloud-api`, so build the API before type-checking it
  directly. Root `pnpm typecheck` handles the order.
- `pnpm --filter <wrong-name>` prints a notice and **exits 0**. Package scopes are mixed (`@pos/`,
  `@ugostiteljski-pos/`, `@ugostiteljski/`); copy names from the map.
- Many tests use hand-rolled fake DBs that may ignore a predicate. Remove the filter under test and
  confirm the test fails.
- `@platform/*` packages come from tarballs wired through `pnpm.overrides`. Do not edit them or point
  them at a registry ([`.npmrc`](.npmrc)).
- Menu images have one source, `assets/menu-images/`; `apps/*/public/menu/` is generated.

## Further reading

- [README.md](README.md) (Serbian) and [CLAUDE.md](CLAUDE.md), including the hooks and skills in `.claude/`
- [Architecture](docs/architecture/README.md), decision records in `docs/adr/`, operations in
  `docs/runbooks/`
