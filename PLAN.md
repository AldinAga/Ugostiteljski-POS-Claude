# PLAN v4 — Cash reconciliation + KDS performance analytics reports

Round 4. Round 3 found 0 new Critical + 9 Important + 3 Minor issues, and
explicitly verified every round-2 architectural fix as sound (lateral
join, pure-SQL SLA breach approach, date-span arithmetic, inner join to
orders, etc.) — every round-3 finding addressed below, marked **[R3]**.
`[R1]`/`[R2]` markers kept where that text is still the operative fix.

## Background (unchanged)

`PHASE_COMPLETENESS_AUDIT.md` (2026-08-19) called Phase 5+ (Analytics)
entirely unstarted. Verified stale: sales reporting already shipped in
commit `f14790d`, in `apps/cloud-api/src/modules/analytics/`. This plan
extends that module with **cash reconciliation variance** and **KDS
performance/SLA breach rate** reporting, per user decision. Both read data
that already exists — no new instrumentation, no new write paths.

Out of scope: inventory valuation/COGS, labor/shift reporting, station
utilization, new permission strings, charting libraries,
central-admin-web, a persisted/versioned SLA policy snapshot, fixing
`payment.service.ts`'s non-transactional cash-session close (Payments
module — **[R3] note:** round 3 confirms this remains real product debt
and recommends a tracked follow-up ticket, not just a source comment; log
one when this plan ships, separately from this build), adding IANA-
timezone write-validation to the Locations module.

## A. Backend — `apps/cloud-api/src/modules/analytics/`

### A.1 Cash reconciliation methods

```ts
async cashSessionVariance(filters: CashAnalyticsFilters): Promise<CashSessionVarianceRow[]>
async cashVarianceTrend(filters: CashAnalyticsFilters): Promise<CashVarianceTrendRow[]>
```

**[R1] Terminal statuses.** `status IN ('closed', 'reconciled')`, exclude
`open`, plus `closedAt IS NOT NULL`. Return `status` in every row.

**[R1] Date semantics.** `(closed_at AT TIME ZONE locations.timezone)::date`,
labeled "closing date." **[R2] Timezone-value robustness.** Wrap query
execution in a try/catch translating a Postgres invalid-timezone error
into a clear 500 naming the offending location — do not add write-side
IANA validation to Locations (out of scope, different module).

**[R1/R2] Both dates required, bounded range, real calendar validation.**
`from`/`to` required on all four report endpoints; DTO validates real
Gregorian dates, `from <= to`, inclusive span ≤ 92 days (verified in round
3: `2026-01-01`–`2026-04-02` = 91-day difference = 92 inclusive days =
passes; `2026-04-03` = 93 inclusive days = rejects — this arithmetic is
confirmed correct, keep as-is). **[R3] Minor #1, guard `Invalid Date`
before `toISOString()`:**

```ts
function isRealCalendarDate(value: string): boolean {
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}
```

(A string like `2026-99-99` produces `Invalid Date`; calling
`.toISOString()` on it throws — the `Number.isNaN` guard must run first.)

**[R2] Employee attribution — lateral join, verified sound (round 3: "the
lateral `ORDER BY created_at DESC, id DESC LIMIT 1` is valid... emits the
expected `LEFT JOIN LATERAL (...) ON true`... prevents row fanout").**
Keep the lateral join exactly as in v3:

```sql
LEFT JOIN LATERAL (
  SELECT employee_id
  FROM cash_movements
  WHERE cash_movements.cash_session_id = cash_sessions.id
    AND cash_movements.type = 'close_count'
  ORDER BY created_at DESC, id DESC
  LIMIT 1
) closer ON true
```

Fields renamed `latestCloseCountByEmployeeId`/`latestCloseCountByEmployeeName`,
documented as best-effort.

**[R3] Important #1, employee filter must match the lateral-selected
closer, not any historical close.** v3's `EXISTS`-based filter was wrong:
it matches _any_ `close_count` movement's employee, not the specific one
the lateral join resolved as "latest" — with an older close by employee A
and the latest close by employee B, filtering for A would incorrectly
still return the session (attributed to B in the output, but matched by
A's stale movement). Fix: filter directly against the already
cardinality-safe lateral alias, reusing the exact same "latest" definition
the output uses:

```sql
WHERE cash_sessions.employee_id = :employeeId
   OR closer.employee_id = :employeeId
```

(`closer` is the same lateral join used for the output columns — no
second subquery needed, and no risk of the filter and the output
disagreeing on which movement is "latest.") Add a regression test: a
session with an older `close_count` by employee A and a newer one by
employee B — filtering by A must NOT return the session; filtering by B
must return it, attributed to B.

`cashSessionVariance` returns: `sessionId, status, openedByEmployeeId,
openedByEmployeeName, latestCloseCountByEmployeeId,
latestCloseCountByEmployeeName, openedAt, closedAt, openingFloatMinor,
closingCountMinor, expectedCashMinor, varianceMinor`. Order by
`closedAt DESC`.

`cashVarianceTrend` groups by the same local-closing-date, returns `date,
sessionCount, totalVarianceMinor, avgVarianceMinor` per day. **[R2]**
coerce all three with `Number(...)`.

### A.2 KDS performance methods

```ts
async kdsTicketPerformance(filters: KdsAnalyticsFilters): Promise<KdsTicketPerformanceRow[]>
async kdsSlaBreachRate(filters: KdsAnalyticsFilters): Promise<KdsSlaBreachRow[]>
```

```ts
export interface KdsAnalyticsFilters {
  locationId: string;
  tenantId?: string;
  stationId?: string; // optional — omit to include all stations; result is always grouped per station
  from: string;
  to: string;
}
```

**[R2] Date axis, verified sound (round 3 confirmed: "the inner join to
orders, nullable-business-date exclusion... are sound").** `INNER JOIN
orders ON orders.id = production_tickets.source_order_id` (safe — FK is
`NOT NULL`, always resolvable), filter/group on `orders.businessDate`,
`AND orders.business_date IS NOT NULL` as a defensive exclusion (documented,
not expected to ever exclude real rows).

**[R1] Item-level metrics, ticket vs. item counts kept separate.** As v2/v3.

**[R1] Elapsed-time calculation.** As v2/v3 — `readyAt IS NOT NULL` only,
`coalesce(queued_at, ticket.sent_at)` defensive-parity fallback,
`percentile_cont` expression inlined or via subquery/CTE (never
alias-referenced flat), `Number(...)` coercion on every aggregate,
non-integer-forced `breachRatePercent`.

**[R2] SLA breach computation, pure-SQL with bound thresholds — verified
sound (round 3: "PostgreSQL permits `percentile_cont` and `COUNT(...)
FILTER (...)` in the same grouped query. The two-step station-settings
fetch plus parameterized CTE is materially clearer than v2's mixed
JS/SQL classification"; also confirmed "not N+1, ... not concerning" at
realistic station counts). **[R3] Important #2, fix the CTE's type cast
and the empty-map edge case:**

- `getStationSlaThresholds()`'s `Number(value)` coercion accepts **any**
  finite positive JS number, including non-integers (e.g. `12.5`) and
  values outside Postgres `integer` range — binding thresholds as
  `$N::int` disagrees with that contract and can fail or silently
  truncate. **Cast as `double precision` (or `numeric`) instead of
  `::int`** in the `VALUES` list, matching `Number(value)`'s actual
  numeric domain exactly.
- If the resolved `Map<stationId, number>` of thresholds is **empty**
  (e.g. `stationId` filter narrows to a station with no in-scope items,
  or the location has zero stations in scope), an empty `VALUES (...)`
  list is invalid SQL — **short-circuit and return `[]` before
  constructing the CTE/query** when the threshold map has zero entries.

```sql
WITH station_thresholds(station_id, critical_seconds) AS (
  VALUES ($1::uuid, $2::double precision), ($3::uuid, $4::double precision), ...
)
SELECT
  pti.station_id,
  count(*) FILTER (WHERE elapsed >= st.critical_seconds) AS breach_count,
  count(*) AS total_count,
  100.0 * count(*) FILTER (WHERE elapsed >= st.critical_seconds)
    / nullif(count(*), 0) AS breach_rate_percent
FROM (<elapsed-seconds subquery, filtered readyAt IS NOT NULL>) pti
JOIN station_thresholds st ON st.station_id = pti.station_id
GROUP BY pti.station_id
```

**[R2] Shared SLA-threshold coercion utility, verified extractable.**
Extract `getStationSlaThresholds()`'s numeric-coercion logic and
`DEFAULT_SLA_CRITICAL_SECONDS` into `apps/cloud-api/src/modules/kds/kds-sla.util.ts`,
imported by both `kds.service.ts` and the analytics module.

**[R1] Historical-agreement limitation.** As v2/v3, labeled "SLA breach
rate under current station settings."

**[R2] Row shape when `stationId` is omitted.** Always grouped per
station; `stationId`/`stationName` present in every row.

### A.3 CSV export wiring

Seven export keys total (**[R3] Minor #2 correction — v3 miscounted this
as six**: three existing + four new = **seven**): `'daily'`, `'by-item'`,
`'by-employee'` (existing) plus `'cash-sessions'`, `'cash-trend'`,
`'kds-performance'`, `'kds-sla-breach'` (new). Extend `toCsv()`'s if/else
dispatch with four new branches.

**[R2] `buildCsv()` fix, verified non-breaking.** Change row-cell type to
`string | number`; apply `=`/`+`/`-`/`@`-prefix neutralization only when
`typeof cell === 'string'`; numbers always written via `String(cell)`
regardless of sign. Tests: existing string-injection cases still pass;
`-100` (number) stays numeric; **[R2]** explicit tests for all four
trigger characters as leading characters of a string value.

**[R3] Important #4, export filters must actually reach the service — new,
critical wiring gap.** Adding `employeeId`/`stationId` to the export DTO
(A.4) is not sufficient by itself: the existing CSV export controller
method's `buildFilters()` helper currently copies only `locationId`,
`tenantId`, `from`, `to` from the validated DTO into the filters object
passed to `toCsv()` — it does **not** know about the two new fields, so
without an explicit change, a filtered cash/KDS CSV export would silently
export **unfiltered** data (the request would validate fine, but the
filter would be dropped before reaching the service). Required fix:
explicitly extend `buildFilters()` (or add a small export-specific mapper
used only for the four new report keys) to forward `employeeId` into
`CashAnalyticsFilters` and `stationId` into `KdsAnalyticsFilters` when
`report` is one of the four new keys. Add a controller-level test proving
`?report=cash-sessions&employeeId=<id>` actually produces a filters object
containing that `employeeId` when it reaches the service call (a spy/mock
on the service method, asserting the argument shape) — not just that the
HTTP request returns 200.

### A.4 DTOs

**[R1] Sibling DTOs** `CashAnalyticsRangeDto`, `KdsAnalyticsRangeDto` —
unchanged from v3.

**[R2] Export DTO extended with `employeeId?`/`stationId?`** (`@IsOptional()
@IsUUID()`), avoiding the global `ValidationPipe`'s whitelist rejection.

**[R3] Important #3, replace the `@ValidateIf`-based conditional
required-range rule — it does not actually enforce what v3 claimed.**
Verified against the installed class-validator version: `@ValidateIf` is
a **property-level** decorator, and critically, `@IsOptional()` on `from`/
`to` causes **all** validators on those properties to be skipped when the
value is absent — meaning combining `@IsOptional()` + `@ValidateIf(isNewReportKey)`

- `@IsString()` on `from` still accepts a missing `from` for one of the
  four new report keys, silently defeating the "required for new keys"
  rule. Fix: remove per-property conditional logic for this rule entirely.
  Instead, add **one class-level custom validator attached to the
  always-present `report` property** (a `@Validate(RequiredRangeForNewReportsConstraint)`
  decorator on `report`, whose `validate(value, args)` receives the full
  object via `args.object`): it returns `true` immediately for the three
  existing sales-report keys (preserving their current optional-date
  behavior unchanged), and for the four new keys checks presence of both
  `from`/`to`, real-calendar-date validity (A.1's `isRealCalendarDate`),
  `from <= to`, and the ≤92-day span — returning a descriptive validation
  message naming which specific check failed. Required tests: each of the
  three old keys with neither/only-`from`/only-`to` supplied (all must
  still pass, unchanged behavior); each of the four new keys with
  neither/only-`from`/only-`to` (all must now fail with 400); a new-key
  request with an invalid or reversed range; a new-key request at the 92/93
  day boundary.

**[R3] Important #6, add a validated query DTO for the station-filter
route.** A.6's `/analytics/filters/kds-stations?locationId=...` route was
described only as accepting `{ locationId: string }` with no
class-validator metadata — an invalid UUID would reach the database
directly and surface as an unhandled driver error instead of a clean 400.
Add `AnalyticsKdsStationOptionsDto { locationId: string }` with
`@IsUUID()`, used as this route's query DTO, gated by the same global
`ValidationPipe`.

### A.5 Filter-option endpoints

`GET /analytics/filters/employees`, `GET /analytics/filters/kds-stations`
(now using `AnalyticsKdsStationOptionsDto` per A.4), both gated by
`analytics.reports.view` only.

**[R3] Important #9, employees endpoint must not silently exclude
deactivated employees who appear in report data.** v3 said "return all
active tenant employees," but a cash session inside the 92-day report
window can reference an employee who has since been deactivated — that
employee legitimately appears in `cashSessionVariance`/`cashVarianceTrend`
rows but, under an active-only dropdown, could never be selected as a
filter value. Fix: return **all** tenant employees (active and inactive),
each with an `isActive: boolean` field, so the frontend can render
inactive employees distinctly (e.g. grayed out or suffixed "(inactive)")
while still allowing them to be selected as a filter — this is a
deliberate acknowledgment that reporting has different needs than an
active-roster picker, not an oversight.

### A.6 Route paths and contracts

Six new routes as v3's table (`/analytics/cash/sessions`,
`/analytics/cash/trend`, `/analytics/kds/performance`,
`/analytics/kds/sla-breach`, `/analytics/filters/employees`,
`/analytics/filters/kds-stations`), gated by `analytics.reports.view`;
existing `/analytics/export/csv?report=...` reused for all seven keys,
gated by `analytics.reports.export`.

**[R3] Important #5, response envelope must match the real existing
contract, not be left as "confirm and match" — the existing sales routes
and the frontend's `AnalyticsReportEnvelope<T>` type both expect a
specific shape, not a bare array.** State unambiguously: **all four new
report endpoints return `{ locationId, from, to, rows }`**, matching the
existing sales-report envelope shape exactly (`rows` holding the
respective row-type array; `from`/`to` always non-null on these
endpoints, since A.4 makes them required for these report types). The two
filter-option endpoints (`/analytics/filters/employees`,
`/analytics/filters/kds-stations`) return bare arrays (`{id, name}[]` /
`{id, name, isActive}[]`) — they are lookups, not reports, and have no
existing envelope convention to match.

## B. Frontend — `apps/admin-web`

### B.1 Hooks, types, barrel exports

Add all six new report/filter hooks to `hooks/index.ts`'s barrel; row/param
types in `types/index.ts`, matching the `{ locationId, from, to, rows }`
envelope per A.6. **[R3] Minor #2 correction:** `AnalyticsReportType`
(export keys) has **seven** values total (three existing + four new), not
six as v3 stated.

`ReportTab` union (`'daily' | 'by-item' | 'by-employee' | 'cash' | 'kds'`)
stays separate from `AnalyticsReportType`. Extend `buildAnalyticsQuery`/
`buildAnalyticsExportUrl` for the new fields/keys.

### B.2 UI changes

One shared filter row, tab-conditional employee/station selects (employee
select shows inactive employees distinctly per A.5). Cash tab: session
list + daily trend together. KDS tab: performance + SLA breach tables,
item-level labeling, "under current station settings" wording. Reuse
existing `PermissionGate`-wrapped export buttons. Reuse existing
currency-formatting helper.

**[R2/R3] Important #7, timezone-aware default date range — corrected
implementation, not just "use Intl.DateTimeFormat".** `date-fns` is
installed in `admin-web`, but plain `date-fns` does **not** format in
arbitrary IANA zones (`date-fns-tz` is not installed) — `Intl.DateTimeFormat`
is the only available mechanism; do not add a new dependency for this.
Required implementation details (round 3 found the v3 description
incomplete, not just "needs an example"):

- A small helper using `new Intl.DateTimeFormat('en-CA', { timeZone:
location.timezone, year: 'numeric', month: '2-digit', day: '2-digit'
}).formatToParts(date)` to build a `YYYY-MM-DD` string reliably (do not
  rely on locale-string formatting quirks — build the string from the
  parts explicitly).
- **Invalid-timezone guard:** `Intl.DateTimeFormat` **throws a
  `RangeError`** if `location.timezone` is not a recognized IANA zone
  name (possible today since nothing validates it at write time, per
  A.1's earlier note). Wrap the helper in try/catch; on failure, fall
  back to UTC-based computation and log a non-fatal console warning
  naming the malformed location — never let this crash the reports page.
- **Automatic vs. manual range state:** track whether the current
  `from`/`to` values are the "automatic default" or were "manually
  edited" by the user (a simple boolean flag alongside the existing date
  state). Only recompute the default when the selected location changes
  **while still in automatic mode** — switching locations must never
  silently overwrite a range the user deliberately picked. Whatever
  "reset to last 7 days" control already exists (if any) explicitly
  returns to automatic mode using the currently selected location's
  timezone.
- **Sequencing:** do not fire the initial report query before the
  first location-aware default range has been resolved (avoids an
  initial request firing with a UTC guess and then immediately refiring
  once the location-local range resolves).

This corrected default applies to **all** tabs including the existing
sales tabs, since their `businessDate` semantics were already subtly
UTC-wrong before this plan touched the code — call this out as an
in-scope side-effect fix (B.2 already owns this exact code path), not
scope creep.

## C. Tests

**Unit tests** (fake-chain-builder): predicate construction (status `IN`
list, the corrected lateral-alias employee filter per A.1, required-range

- calendar-validity + 92-day-boundary rejection via the new class-level
  `report`-attached validator, testing all seven report keys' required/
  optional-date behavior per A.4), CSV dispatch/headers for all seven
  export keys plus `buildFilters()`'s employeeId/stationId forwarding (A.3),
  `buildCsv()`'s string-vs-number distinction (all four injection
  characters + negative-number-stays-numeric), and the extracted SLA-
  threshold coercion utility in isolation (0, negative, `NaN`, non-numeric
  JSON, non-integer e.g. `12.5`, valid positive override).

**[R2] Integration tests against real Postgres — [R3] Important #8,
isolation from ordinary Jest made explicit.** Verified in round 3 as
proportionate (Postgres-only features: lateral joins, `AT TIME ZONE`,
ordered-set aggregates, `FILTER`) and confirmed no existing lever
(env-var or otherwise) already exists in this repo's e2e infra to
repurpose instead — a new tier is genuinely required. Concrete structure:

- Test files live under **`apps/cloud-api/test/postgres/`** (not
  co-located under `src/` with the ordinary `*.spec.ts` glob — v3 didn't
  say where they'd physically live, and round 3 found that
  `*.postgres-spec.ts` under `src/` would still match the package's
  default `.*\.spec\.ts$` Jest pattern, breaking the promise that
  ordinary `pnpm test` stays database-free).
- A dedicated Jest config (e.g. `apps/cloud-api/test/jest-postgres.config.js`)
  with `rootDir: '..'` and an exact `testMatch` scoped to
  `test/postgres/**/*.spec.ts` only — does not load `setup-e2e.ts`.
- A direct `pg.Pool` + Drizzle client harness connecting to a real
  `DATABASE_URL` from the environment (no override); fixture
  setup/cleanup per test (transaction-wrapped-and-rolled-back, or
  truncate-between-tests — implementer's call, state which); serial
  execution (`--runInBand`) to avoid cross-test fixture interference;
  explicit `pool.end()` in a global teardown.
- New npm script `test:analytics:postgres` running only this config.
- CI wiring: in the existing Postgres-service CI job, before running the
  new script, run migrations:
  ```sh
  pnpm --filter @ugostiteljski-pos/cloud-api db:migrate
  pnpm --filter @ugostiteljski-pos/cloud-api test:analytics:postgres
  ```
  (confirm the exact migration script name in `package.json` at
  implementation time — `db:migrate` here is illustrative of the pattern,
  not a guaranteed exact match).
- Explicit, stated fallback: this suite requires an externally running,
  migrated Postgres and is **not** expected to run in a sandboxed/offline
  dev environment without Docker (confirmed unavailable in this
  worktree's own sandbox) — document as CI-only, never block local
  `pnpm test` on it; if Sol's build sandbox also lacks Postgres access,
  these tests are written but verified green in CI, not in the build
  sandbox, and that should be stated plainly in the build handoff rather
  than treated as a gap.

**[R3] Minor #3, correct the `setup-e2e.ts` causal description.** State as
two separate, independently-true facts (v3 conflated them): (1)
`setup-e2e.ts` overwrites `DATABASE_URL` with a placeholder; (2) each
existing `*.e2e-spec.ts` suite separately overrides its Drizzle/database
providers with in-memory stores in its own test module setup. Together
these mean no real Postgres is ever touched by the existing e2e suites —
but they are two distinct mechanisms, not one.

Required real-Postgres cases (unchanged from v3, plus one new): timezone-
aware closing-date bucketing across local midnight; `percentile_cont`
median against a hand-computable fixture; `readyAt IS NULL` exclusion;
`>=` SLA breach boundary exactly at threshold; per-station
`slaCriticalSeconds` override, including a non-integer override (e.g.
`12.5`) to prove the `double precision` cast fix (A.2); empty threshold
map (a station-filtered query where the station has zero in-scope items)
returns `[]` without a SQL error; `cashSessionVariance` includes
`closed`+`reconciled`, excludes `open`; a session with **two** distinct-
employee `close_count` movements resolves to the latest one both in
output AND in the employee filter (A.1's Important #1 regression case);
opener/closer as different employees both attributed correctly.

**Controller/permission tests** for all six new routes plus the CSV
export route (permission rejection), plus **[R3]** the new
`buildFilters()` forwarding test (A.3) and the class-level `report`-
validator's per-key required/optional behavior (A.4).

Frontend: hook query-string tests (including `employeeId`/`stationId`),
`enabled`-gate tests, and a test for B.2's corrected timezone-aware
default-range logic (automatic-vs-manual tracking, invalid-timezone
fallback, no premature initial fetch).

## D. Verification

`tsc --noEmit` clean in cloud-api and admin-web; `eslint`/`next lint`
clean; existing analytics test suite plus all new unit tests green (the
Postgres integration suite verified in CI, not required in a sandboxed
build environment); the SLA-threshold coercion utility has exactly one
implementation — grep specifically for a second definition of
`getStationSlaThresholds`/`DEFAULT_SLA_CRITICAL_SECONDS` (named symbols),
not the literal `900`.

## E. Out of scope

Inventory valuation/COGS, labor/shift reporting, station utilization
metric, new permission strings, charting libraries, central-admin-web, a
persisted/versioned SLA policy snapshot, fixing `payment.service.ts`'s
non-transactional close (tracked as a separate follow-up per round 3's
recommendation, not fixed here), adding IANA-timezone write-validation to
Locations.
