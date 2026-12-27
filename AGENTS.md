# AGENTS.md

Technical notes for coding agents working in this repository. Longer working notes are in `CLAUDE.md`.

## Layout

pnpm + turbo monorepo (Node >= 20.19, pnpm 9).

- `apps/cloud-api` NestJS API, Drizzle ORM, PostgreSQL. Migrations in `apps/cloud-api/src/database/migrations/`.
- `apps/cloud-worker` BullMQ workers (Redis).
- `apps/pos-web`, `apps/admin-web`, `apps/kds-web`, `apps/guest-web` web clients.
- `apps/owner-mobile` mobile client.
- `apps/site-gateway` on-site gateway; it uses the licensing package from `vendor/platform/`.
- `packages/*` shared code (`contracts`, `event-contracts`, `module-registry`, `api-client`, `logging`, `config`, `testing`, `ui-web`, `ui-mobile`).
- `vendor/platform/` vendored `@platform/*` tarballs; do not edit them by hand.

## Commands

Run from the repository root:

```
pnpm install --frozen-lockfile
pnpm build
pnpm lint
pnpm typecheck
pnpm test
```

Run an app's tests from inside that app:

| App | Runner | Command |
| --- | --- | --- |
| `apps/cloud-api` | Jest | `npx jest` |
| `apps/cloud-worker` | Vitest | `npx vitest run` |
| `apps/admin-web` | Vitest | `npx vitest run` |
| `apps/pos-web` | Vitest and Playwright | `npx vitest run`, `npm run test:browser` |

`cloud-api` tests and `tsc` need two packages built first, otherwise they fail with `TS2307` in unrelated files:

```
npm run build --prefix packages/module-registry
npm run build --prefix packages/contracts
```

The database tier is `npm run test:postgres` in `apps/cloud-api`. Without `DATABASE_URL` it runs on PGlite, which is a fast check only; CI uses PostgreSQL 16.

## Rules

- Tenant isolation: every query is scoped by the tenant that `TenancyGuard` puts on the request. Never take a tenant id from the client body or query. Location ids from the client are not authorization.
- Money is integer minor units (`*Minor` fields). No floats.
- No secrets in the repository: no keys, tokens, passwords or `.env` files. The repository is public. Use `.env.example` for placeholders. Run `gitleaks` before committing.
- Migrations are written by hand from `0014` on. Do not run `drizzle-kit generate`. Use `IF NOT EXISTS` guards and `--> statement-breakpoint`, and add the matching entry to `meta/_journal.json`. Do not edit an applied migration. Migration numbers are assigned by the chat that owns migrations (chat 9); do not pick a number yourself.
- The lockfile (`pnpm-lock.yaml`) is changed only by the chat that owns it (chat 4). Do not run `pnpm install` in a way that rewrites it, and do not change dependency versions or the vendored tarballs in a feature change.
- Never fake success: an unconfigured provider records an honest failure. Real implementations come with a Noop one chosen by config.
- Concurrency: make the conditional UPDATE the guard and check the returned row, inside a transaction. A read-then-write status check is a defect here.
- User-facing strings are Serbian; code comments are English and explain why, not what.
- A test that asserts a filter must fail when the filter is removed. Several suites use fake DB harnesses that do not evaluate every predicate.

## Pull requests

One topic per PR, from a branch, never straight to `master`. CI is the proof that tests pass; say plainly what was and was not run locally.
