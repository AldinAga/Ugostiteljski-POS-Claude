# Load Testing — `pos-critical-path.js`

**Status:** Written and reviewed against the real cloud-api code in this
session. **Not executed** — no live cloud-api/Postgres instance is
available in the environment this was authored in (no Docker daemon
either, so `docker compose up` isn't possible here — see
`docs/runbooks/production-deployment.md` for this project's honesty-first
convention on what "written" vs. "verified" means). What _was_ checked:
the script parses as valid ES-module JavaScript (`node --check`, run
against a copy with a `.mjs` extension since k6 scripts use `import`
syntax) and a careful manual read-through against the real controller/DTO
code it targets (endpoints, required fields, auth flow, throttle limits —
see the file's own header comment for the exact line-by-line reasoning).
Run it for real against a local dev stack before trusting its thresholds.

---

## What it exercises

The realistic "ring in a sale" critical path, end to end, against a real
`apps/cloud-api` instance:

1. **Employee PIN login** — `POST /employees/verify-pin`
2. Resolve a location and a sellable product (once, in `setup()`, not
   per-request)
3. **Create an order** — `POST /orders`
4. **Add an item** — `POST /orders/:id/items`
5. **Send to kitchen** — `POST /orders/:id/send-to-kitchen`
6. **Capture payment (cash)** — `POST /payments`

This is the cloud-direct path (what `apps/pos-web` calls today for
everything except order _creation_, which has an offline-first alternative
as of this session — see
`docs/superpowers/specs/2026-08-18-offline-order-creation.md`). This
script deliberately targets cloud-api directly, not a Site Gateway, because
Site Gateway has no payment-capture or add-item local path yet (see that
spec's "Deferred" section) — there is no local-only version of this full
flow to load-test today.

## Requirements

- **k6** (https://k6.io) — a single static binary, no runtime dependency
  chain, which is why it's the reasonable choice here for a repo that
  otherwise has zero load-testing infrastructure. Install:
  - macOS: `brew install k6`
  - Windows: `winget install k6` or `choco install k6`
  - Linux: see https://k6.io/docs/get-started/installation/ (apt/yum repos,
    or download the binary directly)
  - k6 was **not confirmed installed or runnable in this environment**
    (`which k6` found nothing here) — this is a documented environment gap,
    not a claim that k6 itself is broken or unavailable in general.
- A running `apps/cloud-api` instance with a reachable Postgres, seeded via
  `pnpm --filter @pos/cloud-api db:seed` (see
  `apps/cloud-api/src/database/seed.ts`). The seed script is idempotent —
  safe to run again if unsure whether it already ran.

## Getting the required environment variables

`TENANT_ID` **must** be the real UUID of the seeded demo tenant, not the
slug `demo`. The seed script creates a tenant with `slug = 'demo'` but only
logs the slug to the console, not the UUID — and there is no
unauthenticated way to resolve a UUID from a slug through the API itself
(`GET /tenants/slug/:slug` requires a bearer token, and getting a token
requires `tenantId` already — see the script's own header comment for why
this is a real chicken-and-egg constraint, not an oversight in the script).
Look it up directly:

```bash
psql "$DATABASE_URL" -c "SELECT id FROM tenants WHERE slug = 'demo';"
```

Everything else the script needs (a location, a product) it resolves for
itself once in `setup()` — you only need to provide `LOCATION_ID` /
`PRODUCT_ID` if you want to pin the test to a specific one instead of
"whatever's seeded first."

## Running it

```bash
cd infrastructure/load-testing

k6 run \
  -e BASE_URL=http://localhost:3000/api/v1 \
  -e TENANT_ID=<real-tenant-uuid-from-psql-above> \
  pos-critical-path.js
```

Optional overrides (defaults shown):

| Var              | Default                        | Notes                                                                                                                                                                                                                                                               |
| ---------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BASE_URL`       | `http://localhost:3000/api/v1` | Must include the `/api/v1` prefix (`app.setGlobalPrefix('api/v1')` in `apps/cloud-api/src/main.ts`).                                                                                                                                                                |
| `TENANT_ID`      | _(none — required)_            | Real UUID, see above.                                                                                                                                                                                                                                               |
| `EMPLOYEE_CODES` | `EMP002,EMP003`                | Comma-separated. These are the seeded cashier/waiter (they have `orders.*`/`payments.create` permissions per `seed.ts`'s `roleSpecs`; the seeded owner `EMP001` does not, by design of the seed data's RBAC setup, so it's deliberately excluded from the default). |
| `EMPLOYEE_PINS`  | `2345,3456`                    | Same order as `EMPLOYEE_CODES`. Each seeded employee has their own PIN (EMP001 1234, EMP002 2345, EMP003 3456) because PINs are unique per restaurant.                                                                                                              |
| `LOCATION_ID`    | _(resolved automatically)_     | Pin to a specific location if you have more than the one seeded by default.                                                                                                                                                                                         |
| `PRODUCT_ID`     | _(resolved automatically)_     | Pin to a specific product if desired.                                                                                                                                                                                                                               |

## Ramp profile

```
30s ramp 0 → 20 VUs
1m  hold at 20 VUs
20s ramp 20 → 0 VUs
```

Deliberately modest. This is meant to validate the critical path behaves
correctly and within a reasonable latency budget under light-to-moderate
concurrent load, not to find cloud-api's absolute breaking point — there is
no capacity/sizing target documented anywhere in this repo to test against
yet (no SLO doc exists), so a large-scale stress profile would just be
guessing at a number with no basis for judging pass/fail.

## Thresholds (what "good" looks like)

- `http_req_duration`: p95 < 500ms — a starting budget, not a
  contractually-derived SLO (none exists in this repo yet). Tighten or
  loosen once real production/staging numbers exist.
- `http_req_failed`: overall HTTP failure rate < 5%.
- `order_create_fail_rate` / `payment_capture_fail_rate` (custom metrics):
  < 5% — these specifically exclude `429` responses (see below), so they
  measure genuine failures (5xx, validation errors, connection failures),
  not throttle-correctness.

## Read this before diagnosing any 429s — they may be correct, not a bug

`apps/cloud-api/src/app.module.ts` wires a **global rate limit of 100
requests / 60s per IP+route** via `@nestjs/throttler`'s `ThrottlerModule.
forRoot()` — this is real, already-shipped brute-force/abuse protection,
not a load-test artifact. On top of that, `POST /employees/verify-pin` has
its own **stricter** limit of **5 requests / 60s** (`employee.controller.ts`
— PIN brute-force protection, same class of endpoint as a password login).

This script is designed around both limits:

- **Login happens once per employee in `setup()`, not per iteration** —
  precisely to avoid slamming the 5/60s `verify-pin` limit with concurrent
  VUs. See the script's header comment for the full reasoning. If you
  modify the script to log in per-iteration instead, expect the large
  majority of login attempts to legitimately 429 once VU count exceeds ~5
  within any 60s window — **that would be the throttle working as
  designed**, not a defect to chase.
- **The transactional path (order create/add-item/send/payment) can still
  hit the 100/60s per-route limit** at higher VU counts or longer hold
  durations than the default profile above — each of those is a distinct
  route, so the limit applies per-route, not to the whole flow combined.
  The script's checks explicitly accept `429` as a non-failing outcome
  (tracked separately via the `rate_limited_429_rate` custom metric) for
  exactly this reason.

**How to read the results:**

- **Near-zero 429s, thresholds green** → the critical path is healthy at
  this concurrency, on this hardware, against this DB.
- **A meaningful `rate_limited_429_rate` with `order_create_fail_rate` /
  `payment_capture_fail_rate` still near zero** → the system is behaving
  exactly as designed (rate limiting correctly rejecting excess traffic
  before it reaches business logic) — **do not** file this as a bug. If
  this rate matters (e.g. you're specifically trying to characterize
  throughput ceilings), it's a signal to either lower VU count/hold
  duration to stay under the real limits, or to treat "requests
  successfully processed before hitting the throttle" as the actual
  capacity number for this configuration.
- **A rising `order_create_fail_rate`/`payment_capture_fail_rate` (i.e.
  real 4xx-excluding-429/5xx failures) or `http_req_duration` p95 blowing
  past the threshold with 429s staying low** → this is a genuine
  regression/capacity problem worth investigating, not throttle noise.

## Known gaps / what this does NOT cover

- **No offline/Site Gateway path.** As noted above, there is no
  local-first add-item/send/payment flow yet to load-test against a
  Gateway — only order _creation_ has that today.
- **No sustained/soak test.** The ramp profile above is a short
  correctness-under-load check (under 2 minutes total), not a multi-hour
  soak for memory leaks / connection-pool exhaustion / slow degradation.
  Extending the `stages` array to a longer `hold` duration is
  straightforward if that's needed later, but has not been authored or
  tuned here.
- **No chaos/fault-injection testing** (killing Postgres mid-run, network
  partition simulation, etc.) — this script is a functional load test
  only. Real chaos coverage (cloud-api-unreachable, outbox
  retry/redelivery idempotency) lives separately in
  `apps/site-gateway/src/components/orders/chaos-wan-partition.test.ts`
  and `apps/site-gateway/src/components/chaos-outbox-redelivery.test.ts`
  (real, executable `vitest` tests, not k6) — see
  `docs/runbooks/chaos-testing.md` for what's proven there vs. what still
  needs a real deployed stack.
- **Single item per order, cash payment only** — does not exercise
  multi-item orders, modifiers, discounts, card/voucher payment methods,
  or partial/split payments. A reasonable next extension, not built here.
- **Never run in this environment** — see the Status note at the top.
  Treat every number in this README (thresholds, ramp targets) as
  reasoned-about starting points, not numbers validated against a real
  run.
