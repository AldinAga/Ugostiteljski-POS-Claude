# Client crash reporting

## Status

The **client half is implemented and disabled by default.** The **server half does
not exist.** This document is the contract cloud-api must implement to turn it on.

Verified at time of writing: no controller under `apps/cloud-api/src/modules/`
handles a crash-ingest route. Nothing in this repo claims otherwise, and no
client is configured with a default endpoint — see "Why disabled by default".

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

- **rate limited per IP**, aggressively. A few reports per minute is plenty;
  this is a device-level signal, not a metrics firehose.
- **body-size capped** (16 KB is generous — the client caps its own stack at
  4 KB and its queue at 20 entries).
- **treated as untrusted input.** Every string in the payload originates on a
  device the operator controls. Do not interpolate it into anything, and run it
  through `apps/cloud-api/src/common/logging/redaction.ts` before logging it —
  the client redacts, but the server must not trust that it did.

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
  trustworthy. Record a server receipt timestamp too and prefer it for ordering.
- `fingerprint` is the dedupe key. Collapse repeats into one incident with a
  count and first/last-seen; a crash loop on one till otherwise looks like an
  outage.
- Expect `occurredAt` well in the past — queued reports arrive when the café's
  uplink returns, sometimes hours later.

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
