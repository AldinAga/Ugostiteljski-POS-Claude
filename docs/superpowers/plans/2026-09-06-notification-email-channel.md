# Plan — Email notification channel

Closes audit risk **R3** / Recommended Next Steps **#4** (partially: email only;
webhook is explicitly out of scope, see below).

## Context

`notification_channel` already has three values: `in_app`, `push`, `email`.

- **`in_app`** works: the `notification_deliveries` row _is_ the delivery,
  marked `delivered` immediately by cloud-api.
- **`push`** works end to end: cloud-api's `NotificationDispatchService`
  enqueues a job through `NotificationQueueProvider` (BullMQ when `REDIS_URL`
  is set, a Noop provider otherwise), `cloud-worker`'s `NotificationWorker`
  consumes it, hands it to a push provider (`expo-push.provider.ts`, or
  `noop-push.provider.ts` when `PUSH_PROVIDER=noop`), and reconciles the
  delivery row.
- **`email`** is a reserved stub in three places: cloud-api records an honest
  `failed` delivery ("Email delivery adapter is reserved but not implemented in
  Phase 6."), `NotificationWorker` explicitly refuses `channel: 'email'`, and
  `cloud-worker`'s config already reserves the queue name
  `NOTIFICATION_EMAIL: 'notification:email'` without anything using it.

This plan implements `email` along the exact path `push` already proves.

## Global Constraints

1. **Mirror the push pipeline's shape.** Provider interface + a real provider +
   a Noop provider selected by config; honest failures; the delivery row is
   always reconciled. Do not invent a second architecture.
2. **No vendor SDK.** `push` talks to a configurable HTTP endpoint with plain
   `fetch` and a timeout (`EXPO_PUSH_API_URL`, `PUSH_REQUEST_TIMEOUT_MS`).
   Email does the same via `EMAIL_API_URL`. No nodemailer, no SendGrid/SES SDK,
   no new runtime dependency.
3. **Never fake success.** A `notification_deliveries` row must always reflect
   what actually happened: `failed` with a human-readable `error` beats a
   silent drop or an optimistic `sent`.
4. **Tenant isolation.** Every DB read/write is scoped by `tenantId`, exactly
   as `delivery.store.ts` already does. No cross-tenant reachability.
5. **The wire payload is declared twice** — `NotificationQueueJob` in cloud-api
   and `NotificationPayload` in cloud-worker. Any change must be applied to
   both, consistently; they are one contract with two declarations.
6. **Comment the why, not the what**, matching the density and voice of the
   surrounding files (see `queue-provider.interface.ts` for the house style).
7. **Tests for every new branch**, and the affected app's suite must pass
   before a task is done.

## Out of scope

- **Webhook channel.** It needs a new `notification_channel` enum value plus a
  migration, somewhere to store per-tenant endpoints and secrets, a signing
  scheme, and — critically — SSRF protection, since it would POST to
  tenant-supplied URLs from inside the cluster. That is a design decision, not
  a transcription of an existing pattern, and is deliberately left for its own
  plan.
- Email templating/branding. `notification_events` already carry `title` and
  `body`; this plan delivers those. HTML templates are a separate concern.
- Per-employee email verification/bounce handling.

---

## Task 1 — cloud-worker: email provider (interface + noop + HTTP)

**Files:** `apps/cloud-worker/src/notifications/email.types.ts` (new),
`noop-email.provider.ts` (new), `http-email.provider.ts` (new),
`src/config/index.ts`, `src/health/index.ts`, plus tests.

Mirror `src/notifications/types.ts` + `noop-push.provider.ts` +
`expo-push.provider.ts`:

- `EmailMessage`: `{ to: string; subject: string; body: string }`.
- `EmailDeliveryResult`: `{ status: 'sent' | 'failed'; providerMessageId?: string; error?: string }`.
- `EmailProvider`: `{ send(message: EmailMessage): Promise<EmailDeliveryResult> }`.
- `NoopEmailProvider`: returns `{ status: 'failed', error: 'EMAIL_PROVIDER=noop: ...' }` —
  the same honest-failure contract `noop-push.provider.ts` uses. It must NOT
  return `sent`.
- `HttpEmailProvider`: `POST` to `EMAIL_API_URL` with
  `{ from, to, subject, text }`, `Authorization: Bearer <EMAIL_API_TOKEN>` when
  the token is set, `AbortSignal.timeout(EMAIL_REQUEST_TIMEOUT_MS)`. Non-2xx
  and network/timeout errors both produce `status: 'failed'` with the reason in
  `error`. Never throw out of `send()`.

Config additions (zod, `src/config/index.ts`), following `pushConfig`'s shape:

```
EMAIL_PROVIDER: z.enum(['noop', 'http']).default('noop'),
EMAIL_API_URL: z.string().optional(),
EMAIL_API_TOKEN: z.string().optional(),
EMAIL_FROM: z.string().optional(),
EMAIL_REQUEST_TIMEOUT_MS: z.coerce.number().default(15000),
```

Export an `emailConfig` object mirroring `pushConfig`. Selecting `http`
without `EMAIL_API_URL` or `EMAIL_FROM` must fail loudly at config parse time
rather than at first send.

Health (`src/health/index.ts`): add a note mirroring the existing
`PUSH_PROVIDER=noop` line, e.g.
`EMAIL_PROVIDER=noop: emails are NOT sent; deliveries are recorded as failed.`

**Tests:** provider selection, noop returns failed (never sent), HTTP provider
success path, non-2xx, timeout/network error, Authorization header present
only when a token is configured.

---

## Task 2 — cloud-api: enqueue email instead of hard-failing

**Files:** `apps/cloud-api/src/modules/notifications/providers/queue-provider.interface.ts`,
`bullmq-queue.provider.ts`, `notification-dispatch.service.ts`, plus tests.

- Turn `NotificationQueueJob` into a discriminated union on `channel`:
  the existing push job (keeps `tokens`) and a new email job carrying
  `to: string` (the resolved recipient address) instead of `tokens`. Shared
  fields stay shared. Update `bullmq-queue.provider.ts` so an email job is
  enqueued under the reserved queue/job name `notification:email`, matching
  cloud-worker's `QUEUE_NAMES.NOTIFICATION_EMAIL`, and keeps producing the
  same `NotificationPayload` wire shape (`channel`, `recipient_id`,
  `tenant_id`, `template_id`, `variables`, `transport`) — the email address
  travels in `transport`.
- In `deliverOne`, replace the reserved-adapter branch for `channel === 'email'`:
  1. Resolve the recipient address from `employees.email`, scoped by tenant.
  2. If there is no address, mark the delivery `failed` with a clear error
     ("Employee has no email address on file.") — the same shape as push's
     "no active push token" branch. Do not enqueue.
  3. Otherwise enqueue, and handle `!result.queued` exactly as the push branch
     does (delivery `failed`, error carried through).
- Delete the now-false "reserved but not implemented" comments here.

**Tests:** email with an address enqueues (assert the job shape); email without
an address fails without enqueuing; a failed enqueue marks the delivery failed;
tenant scoping on the address lookup.

---

## Task 3 — cloud-worker: NotificationWorker delivers email jobs

**Files:** `apps/cloud-worker/src/workers/NotificationWorker.ts`,
`src/notifications/index.ts`, tests.

- Route on `payload.channel`: `push` keeps its current path untouched; `email`
  resolves the address from `transport`, calls the `EmailProvider`, and
  reconciles `notification_deliveries` (`sent` + `sentAt` + provider message id,
  or `failed` + `failedAt` + `error`) through the same `delivery.store.ts`
  seam push uses.
- Any other channel keeps today's explicit rejection — `in_app` must never
  arrive here, and a new channel must fail loudly rather than silently pass.
- An email job missing its address or `notificationDeliveryId` is a malformed
  job: fail it with a clear error, do not crash the worker.

**Tests:** extend `NotificationWorker.test.ts` — email success reconciles the
row as `sent`; provider failure reconciles as `failed` with the error; malformed
email job fails cleanly; the existing `channel: 'email'` rejection test is
updated (it currently asserts the behaviour this task removes); push behaviour
is unchanged.

---

## Task 4 — Surface the new configuration and correct the stale comments

**Files:** `.env.example` (cloud-worker's, and any compose/env docs that list
`PUSH_PROVIDER`), `apps/cloud-worker/src/workers/NotificationWorker.ts` header
comment, `apps/cloud-api/.../queue-provider.interface.ts` header comment,
`infrastructure/docker/*` if it enumerates worker env vars.

Document the five `EMAIL_*` variables next to the `PUSH_*` ones, with the same
level of explanation, and state plainly that `EMAIL_PROVIDER=noop` (the
default) records failures rather than sending. Fix every comment that still
calls email a reserved/unimplemented adapter — several are load-bearing
documentation that this plan makes false.

**Tests:** none of its own; the suites from Tasks 1-3 must still pass.
