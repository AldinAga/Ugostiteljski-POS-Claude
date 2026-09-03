# Client crash reporting

## Status

The **client half is implemented and disabled by default.** The **server half
is implemented** (`POST /api/v1/telemetry/crash`,
`apps/cloud-api/src/modules/telemetry/`) **and is also disabled by default** —
see "Enabling the ingest route" below for what turning it on actually
requires. This document is the contract cloud-api implements.

No client is configured with a default endpoint either — see "Why disabled by
default" for the client side of that, and "Enabling the ingest route" for the
server side.

## What exists today

| App               | Boundary                                 | Reporter                                       |
| ----------------- | ---------------------------------------- | ---------------------------------------------- |
| pos-web           | `src/components/ErrorBoundary.tsx`       | `src/utils/crashReporter.ts`                   |
| kds-web           | `src/components/ErrorBoundary.tsx`       | `src/utils/crashReporter.ts`                   |
| owner-mobile      | `src/components/ErrorBoundary.tsx`       | `src/utils/crashReporter.ts`                   |
| admin-web         | `app/error.tsx` + `app/global-error.tsx` | `lib/crash-reporter.ts`, `lib/report-crash.ts` |
| central-admin-web | `app/error.tsx` + `app/global-error.tsx` | `lib/crash-reporter.ts`, `lib/report-crash.ts` |

The two Next apps already had a route-segment `app/error.tsx`. What they lacked
was `app/global-error.tsx`, the App Router's root boundary — the only thing that
catches a throw in the root layout or its provider tree. Without it, a failure
in `app/layout.tsx` produced a genuinely blank page.

## Why disabled by default

Each client reads an endpoint from the environment and installs a no-op
transport when it is absent:

| App                          | Variable                       |
| ---------------------------- | ------------------------------ |
| pos-web, kds-web             | `VITE_CRASH_REPORT_URL`        |
| admin-web, central-admin-web | `NEXT_PUBLIC_CRASH_REPORT_URL` |
| owner-mobile                 | `EXPO_PUBLIC_CRASH_REPORT_URL` |

No client defaults to `${API_URL}/telemetry/crash`. A default pointing at a route
that does not exist would make every deployment 404 on every crash while looking,
in code review, exactly like working observability. Opting in is one env var once
the route below is real.

## The route cloud-api must implement

```
POST /api/v1/telemetry/crash
```

**Auth:** none. Deliberately. A crash in the auth bootstrap — the case that
matters most — happens before a token exists, and requiring one would silently
drop exactly those reports. The client sends `credentials: 'omit'`, so no cookie
rides along and this route cannot become a second way to leak a session.

**Because it is unauthenticated it must be:**

- **rate limited per IP**, aggressively — two stacked fixed-window throttlers,
  `short` (120 requests/60s) and `long` (300 requests/1h), on top of the
  existing global limiter (`app.module.ts`, 100 requests/60s per IP). See
  `apps/cloud-api/src/modules/telemetry/crash-throttle.guard.ts` for the full
  reasoning and how the three interact.
- **body-size capped at 64 KB**, pre-parse — mounted as its own body parser
  ahead of Nest's default for this one path (see
  `apps/cloud-api/src/common/middleware/crash-ingest-body-limit.middleware.ts`
  and its mount point in `main.ts`). 64 KB, not 16 KB: this product's UI
  language is Serbian, and Cyrillic/Latin-extended text costs 2 bytes/char in
  UTF-8 — 16 KB would 413 legitimate payloads once the field caps below
  (~7.3k characters) and JSON overhead are counted.
- **treated as untrusted input.** Every string in the payload originates on a
  device the operator controls. Do not interpolate it into anything, and run it
  through `apps/cloud-api/src/common/logging/redaction.ts` before logging it —
  the client redacts, but the server must not trust that it did. `context.route`
  is additionally re-templated server-side
  (`apps/cloud-api/src/modules/telemetry/route-template.ts`, ported from the
  client's own templating) — the client's claim that it already templated the
  route is not trusted either.

**Request body** (`schemaVersion: 1`):

```jsonc
{
  "schemaVersion": 1,
  "app": "pos-web", // enum: pos-web | kds-web | admin-web | central-admin-web | owner-mobile
  "appVersion": "0.1.0",
  "occurredAt": "2026-08-25T10:00:00.000Z", // client clock — see below
  "error": {
    "name": "TypeError",
    "message": "x is not a function", // redacted, <= 1000 chars
    "stack": "TypeError: ...", // optional, redacted, <= 4000 chars
  },
  "componentStack": "\n    at Till ...", // optional, redacted, <= 2000 chars
  "context": {
    "route": "/orders/:id", // templated: no query, no fragment, no ids
    "userAgent": "Mozilla/5.0 ...", // optional, <= 256 chars
    "viewport": { "width": 1024, "height": 768 }, // optional
    "online": false, // optional
  },
  "fingerprint": "a1b2c3d4", // FNV-1a over app|name|normalized message|route|top frame
}
```

**Responses:**

| Status                            | Meaning                                              | Client behaviour                                  |
| --------------------------------- | ---------------------------------------------------- | ------------------------------------------------- |
| `202 Accepted`                    | stored                                               | settled, dropped from the queue                   |
| any `4xx`                         | rejected permanently (incl. `404` = not implemented) | **settled, dropped** — no retry                   |
| any `5xx`, timeout, network error | transient                                            | **queued and retried** on `online` and at startup |

The 4xx-is-settled rule is what makes the client safe to ship before the route
exists: a 404 drains the queue instead of growing it without bound and hammering
the API on every reconnect.

**Server-side notes:**

- `occurredAt` is the **client's** clock, and a POS tablet's clock is not
  trustworthy. The server records its own receipt timestamps
  (`first_reported_at`/`last_reported_at`) and those, not `occurredAt`, are
  authoritative for ordering and retention.
- **The dedupe key is `(app, appVersion, fingerprint)`, not `fingerprint`
  alone** — a deliberate divergence from what this contract originally
  implied. Without `appVersion`, an incident fixed in one release and
  reintroduced in a later one would look like one continuous incident instead
  of a fresh regression, and the row's `first_seen_at` would falsely claim it
  never stopped. Collapse repeats of the SAME key into one incident row with a
  count and first/last-seen; a crash loop on one till otherwise looks like an
  outage.
- Expect `occurredAt` well in the past — queued reports arrive when the café's
  uplink returns, sometimes hours later. `occurredAt` is validated server-side
  with a bounded skew (up to ~400 days in the past, a few minutes into the
  future) rather than accepted unconditionally.
- Each row keeps **two samples**, not one mutable slot: the first-received
  sample (immutable after insert) and the latest-received sample (refreshed on
  every accepted report for the same key, guarded so an older report's write
  can never overwrite a newer one even if it is processed second — see
  `apps/cloud-api/src/modules/telemetry/crash-report.service.ts`). Read routes
  (Task 4) expose both.

## Enabling the ingest route

The route exists and is fully wired up, but **stays disabled — 404 on every
request — until `CRASH_REPORTING_ENABLED=true` is set** (cloud-api config:
`crashReporting.enabled`, `apps/cloud-api/src/config/config.schema.ts`; see
`.env.example` for the exact variable). 404 rather than 503 is deliberate: it
is indistinguishable, from the client's point of view, from the route
genuinely not existing, which is the exact safe behaviour documented in the
"Responses" table above — a 503 would instead tell the client this is
transient and worth retrying forever, which is wrong for "this deployment has
chosen not to turn this on."

Do not set `CRASH_REPORTING_ENABLED=true` until **both** of these hold — this
is not a formality, it is the actual condition that keeps the rate limiter
above meaningful, per the plan's rate-limiting design (PLAN.md R4 point 2):

1. **`req.ip` is the real client IP for this deployment.** No trusted-proxy
   configuration exists anywhere in this repo today (no `app.set('trust
proxy', ...)`, no custom `getTracker`). Behind the documented reverse
   proxy, `req.ip` may resolve to the proxy's own address, which collapses
   every client behind it into one rate-limit bucket — the crash route would
   then throttle itself after a handful of tills report in the same minute.
   Either deploy with direct ingress (no proxy in front of cloud-api), or add
   an explicit, trustworthy trusted-hop configuration before enabling this.
2. **The deployment-wide rate limit is actually enforced.** Both this route's
   own throttler (`crash-throttle.guard.ts`) and the app-wide default
   throttler (`app.module.ts`) use `@nestjs/throttler`'s default storage,
   which is **process-local** (an in-memory `Map`/store per process — no
   `storage:` option is configured anywhere in this repo). This means:
   - With N replicas, the real ceiling is **N × the stated limits** — 120/60s
     and 300/1h become N × those numbers in aggregate, because each replica
     counts independently.
   - **Every restart resets both windows to zero** — a rolling deploy is
     functionally equivalent to the rate limiter never having run.
   - Because any accepted request with a fresh `(app, appVersion,
fingerprint)` mints a new row, this is a storage-exhaustion path for the
     `crash_reports` table, not just a rate-limit accounting nuance.

   One of the following must hold before enabling the route:
   - **Recommended: the reverse proxy enforces the deployment-wide burst and
     sustained limits itself**, with a trustworthy client-IP configuration
     (satisfying precondition 1 above at the same time). This is the only
     option that scales correctly with replica count without further backend
     work.
   - Or: cloud-api runs **single-replica**, with a stated, accepted capacity
     assumption (~120 requests/60s and ~300 requests/hour per client IP,
     reset on every restart/deploy).

   A shared/distributed throttler store (e.g. Redis-backed) would also
   satisfy this, but is explicitly out of scope for this implementation (see
   PLAN.md section F) — do not add one to work around this precondition
   without revisiting that scope decision first.

This is a genuine, load-bearing limitation of the current implementation, not
a footnote: an unauthenticated write endpoint with a per-replica, restart-reset
rate limit is not safely "on" just because the env var is set, unless one of
the two conditions above is actually true for the deployment in question.

## What the payload deliberately does not contain

There is no `userId`, no `employeeId`, no `tenantId`, no `deviceId`, no session
token, no cookie, no request/response body, no `localStorage` contents, and no
open `extra`/`metadata` map a future caller could stuff any of those into.
`buildCrashReport` enumerates every field it emits; a field that does not exist
cannot leak.

Three layers, strongest first:

1. **Allowlist at construction.** The builder never reads storage or cookies and
   accepts no user/tenant object.
2. **Route templating.** Query string and fragment are _dropped wholesale_ —
   not redacted, dropped. UUID, numeric and long opaque path segments become
   `:id`, so `/tenants/<uuid>/orders/4821` reports as `/tenants/:id/orders/:id`.
   This removes tenant ids and is a better grouping key than the literal URL.
3. **Denylist at the sink**, using the _same vocabulary_ as
   `apps/cloud-api/src/common/logging/redaction.ts`: the same `eyJ…` JWT rule,
   the same `Bearer|Basic|Digest …` rule, the same sensitive query-parameter
   names. Not a second vocabulary — a divergence between the two lists is a leak
   waiting to happen. Applied to the message, the stack and the component stack.

## Known duplication

`crashReporter.ts` / `crash-reporter.ts` is currently five near-identical copies
rather than a shared package. This is deliberate but not permanent:

- `packages/logging` is an unbuilt placeholder (`main` points at a `dist/` that
  does not exist and nothing imports it), so consolidating there means adding a
  build step that all five apps' typecheck and test runs would depend on.
- kds-web does not depend on `@pos/logging` at all.

The copies are kept byte-identical apart from a documented handful of
app-specific lines (the module header, and owner-mobile's React Native
adaptations: no `location`/`navigator`, plus `createDurableCrashQueue`). When
`packages/logging` becomes a real built package, this is a cut-and-paste move.

## Follow-ups not done here

- `window.onerror` / `unhandledrejection` handlers. A React error boundary only
  catches errors thrown during render, lifecycle and constructors — not an
  async rejection in an event handler, which is a large share of real crashes.
  The reporter is ready for it; the entry points were out of scope.
- Source maps. Minified stacks group correctly (the fingerprint is stable) but
  are not human-readable without an uploaded map.
