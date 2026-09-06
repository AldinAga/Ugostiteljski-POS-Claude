# Notification webhook channel

Closes the last part of risk **R3** in `PHASE_COMPLETENESS_AUDIT.md`. In-app,
push and email all deliver end to end after `7ccd4b8`; webhook has no provider,
no channel value, and no way to be enqueued.

## Global constraints

1. **Mirror the push and email pipeline.** It is the reference implementation:
   cloud-api resolves a destination, enqueues, and writes `queued`;
   cloud-worker delivers and reconciles the `notification_deliveries` row to
   `sent` or `failed`. Any divergence needs a stated reason.
2. **Never fake success.** A real provider and a Noop one chosen by config; an
   unconfigured deployment records an honest failure, never silence.
3. **The delivery row always ends terminal and never contradictory.** Never
   left `queued`, never carrying both `sentAt` and `failedAt`. `markFailed` is
   written only when the failure is permanent or the retry budget is spent.
4. **Tenant-scope every query.** A webhook endpoint belongs to one tenant and
   must never be resolvable from another.
5. **Serbian for user-facing strings, English for code comments.**

## The shape decision, and why it is not push-shaped

Push and email address a _person_: the pipeline resolves a destination per
employee and writes one `notification_deliveries` row per (employee, channel).
A webhook addresses a _system_ — the restaurant's own software. Reusing the
per-employee shape would POST the same event once per matched employee, which
for an integration endpoint is duplicate delivery, not a feature.

**Ruling 1: webhook is per-tenant and fires once per event.** Endpoints live in
a new `notification_webhook_endpoints` table keyed by tenant. Dispatch emits at
most one webhook delivery per event, outside the per-employee loop, with
`notification_deliveries.employee_id = NULL` — the column is already nullable
(`onDelete: 'set null'`), so this needs no schema change to that table.

_Cost if wrong:_ the dispatch loop restructures back, and `DispatchOutcome`
regains a required `employeeId`. Caught immediately by Task 3's tests.

**Consequence to handle, not to discover later:** `notification_preferences` is
keyed by (employee, channel) and cannot express a tenant-level channel. The
per-employee preference filter must therefore be skipped for webhook rather
than passed an employee id that means nothing. The endpoint row's own `enabled`
flag is the webhook channel's on/off switch.

## The migration must be split in two, and this is not stylistic

`webhook` has to join the `notification_channel` pgEnum. Postgres allows
`ALTER TYPE ... ADD VALUE` inside a transaction, but **forbids using the new
value in that same transaction**, and drizzle runs every migration inside one
(`pg-core/dialect.cjs` wraps the loop in `session.transaction`).

So a single migration that adds `webhook` and then references it — in a
`CHECK`, a default, a seed row, a partial index predicate — fails at deploy
time, not locally, and not in review.

**Ruling 2: two migrations.** The first adds the enum value and nothing else.
The second creates `notification_webhook_endpoints` and anything that names
`webhook`. Both hand-written per the house style, both with journal entries
whose `when` strictly increases — the parity hook checks this on write.

_Cost if wrong:_ if it turns out one migration would have been fine, we carry
one extra file. The reverse mistake is a failed production deploy.

## Task 1 — schema and migrations

**Files:** `apps/cloud-api/src/database/schema/index.ts`, two new `.sql` files
under `src/database/migrations/`, `meta/_journal.json`.

- Add `'webhook'` to `notificationChannelEnum`.
- New table `notification_webhook_endpoints`: `id`, `tenant_id` (FK, cascade),
  `url`, `secret`, `enabled` (default true), `description`, timestamps. Index
  on `tenant_id`. `secret` is never logged and never returned by an API.
- Migration A: `ALTER TYPE notification_channel ADD VALUE IF NOT EXISTS 'webhook'`.
- Migration B: `CREATE TABLE IF NOT EXISTS notification_webhook_endpoints ...`.
- Both: `--> statement-breakpoint` separators, a comment saying _why_, and a
  journal entry each.

**Tests:** none of their own — schema types are exercised by Tasks 2-4.
**Verification limit:** neither migration can be run here. There is no
Postgres on this machine and `ci.yml` has never executed in this repository.
They are written, not verified, and must be described that way.

## Task 2 — cloud-worker: the webhook provider

**Files:** `apps/cloud-worker/src/notifications/webhook.types.ts`,
`http-webhook.provider.ts`, `noop-webhook.provider.ts`,
`webhook-provider.factory.ts`, `index.ts`, config, tests.

- `WebhookProvider` interface mirroring `EmailProvider`, returning a result
  carrying `status`, an error reason, and an explicit `retryable` flag.
- Signing mirrors the INBOUND scheme already in this codebase
  (`subscription-webhook-signature.service.ts`) so the project has one webhook
  convention: `X-Webhook-Signature: hex(HMAC-SHA256(secret, timestamp.body))`
  plus `X-Webhook-Timestamp` in unix seconds.
- Retry classification copies the email provider's, which copies the push
  provider's: `408`, `429` and `5xx` are transient; every other 4xx is
  permanent. A rate-limited endpoint must back off, never be dropped.
- `WEBHOOK_PROVIDER=noop` is the default and records an honest failure.
- The endpoint URL is redacted in logs the way `EMAIL_API_URL` is — userinfo
  and query stripped — since a webhook URL routinely carries a token.

**Tests:** signature is computed over the exact bytes sent; 429 and 408 are
retryable while 422 is not; the noop provider fails honestly; the URL is
redacted in both the info and error log paths.

## Task 3 — cloud-api: resolve the endpoint and enqueue once

**Files:** `notification-dispatch.service.ts`,
`providers/queue-provider.interface.ts`, `bullmq-queue.provider.ts`,
`notification-rule-engine.service.ts`, tests.

- `NotificationChannel` gains `'webhook'`.
- `NotificationQueueJobBase` currently requires `employeeId: string`. A webhook
  job has no employee, so the base loses that field and push/email declare it
  themselves — rather than passing an empty string, which would look like a
  resolved value.
- `dispatch()` handles webhook before the per-employee loop: resolve the
  tenant's enabled endpoint; if there is none, write no row at all (a tenant
  that has not configured an integration has nothing to fail); if there is one,
  create a delivery row with `employeeId: null` and enqueue.
- `DispatchOutcome.employeeId` becomes optional.

**Tests:** one event with three matched employees produces exactly ONE webhook
delivery; the endpoint lookup is tenant-scoped, proved by seeding the other
tenant's row first so a predicate-less query returns the wrong one; a disabled
endpoint enqueues nothing; a failed enqueue marks the row failed.

## Task 4 — cloud-worker: deliver and reconcile

**Files:** `workers/NotificationWorker.ts`, tests.

- Route `payload.channel === 'webhook'` to the provider, reconciling the row
  exactly as email does, through the same `delivery.store.ts` seam.
- A job missing its URL or `notificationDeliveryId` is malformed: fail it
  clearly, do not crash the worker.
- `markFailed` only on a permanent failure or a spent retry budget.

**Tests:** success reconciles to `sent`; permanent failure to `failed`; a
retryable failure at attempt 1 of 3 leaves the row `queued` with no `failedAt`;
a foreign-tenant delivery row mutates nothing; push and email are unchanged.

**Sequencing:** Tasks 3 and 4 ship together. With Task 3 alone, cloud-api
enqueues webhook jobs that reach NotificationWorker, hit its unrecoverable
branch, and — with no failure override on that worker — leave rows stuck at
`queued`. That is the exact hole the email work had to close.

## Task 5 — configuration and documentation

**Files:** `apps/cloud-worker/.env.example`,
`infrastructure/docker/docker-compose.yml`, `PHASE_COMPLETENESS_AUDIT.md`.

- Document the `WEBHOOK_*` variables beside the `EMAIL_*` ones, stating that
  the default `noop` records failures rather than sending.
- The compose `environment:` block is an explicit allowlist with no `env_file`,
  so nothing unlisted reaches the container. The variables must be added there
  or an operator cannot enable the channel at all.
- Close R3 in the audit.

## What this plan does not do

- No admin UI for managing endpoints. The table and the delivery path come
  first; a CRUD screen is a separate change with its own permissions work.
- No per-event-type filtering on an endpoint. Every rule-matched event that
  names the webhook channel is delivered. Adding a filter later is additive.
- No signature-secret rotation. One secret per endpoint, replaceable by editing
  the row.
