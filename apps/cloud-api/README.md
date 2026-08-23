# Cloud API

Phase 0 skeleton for the Ugostiteljski POS Cloud API. NestJS monolith API with PostgreSQL (Drizzle ORM) foundation. No business logic yet.

## Stack

- **Runtime**: Node.js 20+, TypeScript 5
- **Framework**: NestJS 10
- **ORM**: Drizzle ORM 0.33 + `pg`
- **Config**: `@nestjs/config` + Zod validation
- **Docs**: `@nestjs/swagger` (OpenAPI) at `/api/docs`

## Getting Started

```bash
npm install

# Configure environment
cp .env.example .env

# Run migrations
npm run db:generate   # generate migration SQL from schema
npm run db:migrate    # apply migrations

# Run
npm run start:dev
```

## Environment Variables

| Variable          | Required | Default                 | Description                                       |
| ----------------- | -------- | ----------------------- | ------------------------------------------------- |
| `APP_ENV`         | no       | `development`           | `development` / `staging` / `production` / `test` |
| `DATABASE_URL`    | yes      | —                       | PostgreSQL connection string                      |
| `REDIS_URL`       | no       | —                       | Redis URL (enables Redis)                         |
| `LOG_LEVEL`       | no       | `info`                  | `debug` / `info` / `warn` / `error`               |
| `PUBLIC_BASE_URL` | no       | `http://localhost:3000` | Public base URL (used in Swagger)                 |
| `PORT`            | no       | `3000`                  | HTTP listen port                                  |
| `BUILD_VERSION`   | no       | `0.0.1`                 | Build version (build-info)                        |
| `BUILD_COMMIT`    | no       | `local`                 | Git commit (build-info)                           |
| `BUILD_TIMESTAMP` | no       | now                     | Build timestamp (build-info)                      |

## Endpoints

All routes prefixed with `/api/v1`.

### Health

- `GET /api/v1/health/live` — liveness probe (process alive)
- `GET /api/v1/health/ready` — readiness probe (dependency checks, incl. DB)
- `GET /api/v1/health/build-info` — build version/commit/timestamp

### Auth (placeholder)

- `POST /api/v1/auth/register`
- `POST /api/v1/auth/login`
- `GET /api/v1/auth/me`

### Docs

- `GET /api/docs` — Swagger UI (disabled in production)

## Architecture

```
src/
├── main.ts                    # Bootstrap: prefix, validation, Swagger
├── app.module.ts              # Root module, config, global error filter
├── config/                    # Typed config + Zod validation
├── common/
│   ├── middleware/            # Correlation ID, request logging
│   └── filters/               # Error envelope filter
├── database/                  # Drizzle connection + schema + migrations
└── modules/
    ├── health/                # /live, /ready, /build-info
    ├── tenant/                # Tenant context (AsyncLocalStorage skeleton)
    └── auth/                  # Auth placeholders
```

## Design Decisions

- **Error envelope**: all errors return `{ statusCode, message, error, correlationId, timestamp, path }`.
- **Correlation ID**: `x-correlation-id` header, generated if absent, echoed in responses and logs.
- **Tenant context**: `AsyncLocalStorage` keeps per-request tenant isolation; header `x-tenant-id`. Resolution (DB lookup/cache) is a skeleton.
- **Config validation**: Zod schema throws at boot on invalid/missing config.

## Phase 0 Scope

Foundation only. No POS business logic, no real auth, no tenant resolution, no Redis usage. Those land in later phases.
