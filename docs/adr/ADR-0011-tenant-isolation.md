# ADR-0011: Tenant Isolation Strategy

## Status

Accepted (application-layer enforcement); PostgreSQL Row-Level Security is **PROPOSED**, not yet decided (see Phase 0 §36 RLS spike)

## Date

2026-08-17

## Owners

- Technical Lead
- Backend Team
- Security Team

## Context

Ugostiteljski POS is a multi-tenant SaaS platform: every restaurant (tenant) shares the same Cloud API deployment and PostgreSQL database (per ADR-0001, ADR-0003). Phase 0 §35 requires every request to pass through an explicit isolation chain before it reaches business logic:

```text
Identity
↓
Tenant Context
↓
Location Scope
↓
SubscriptionGuard
↓
ModuleAccessResolver
↓
RBAC
↓
Business rule
```

Phase 0 §35 states explicitly: **"Frontend filtering nije security boundary"** (frontend filtering is not a security boundary) — isolation must be enforced server-side, on every request, regardless of what the client sends or omits.

Phase 1 §43 ("Multi-tenant isolation — obavezni testovi") calls cross-tenant leakage "the worst class of error in a SaaS system" and mandates specific test coverage:

- tenant A cannot read tenant B's location;
- tenant A cannot modify tenant B's module setting;
- a location manager only sees permitted locations;
- tenant A's entitlement cannot be applied to tenant B;
- a Site Gateway token is bound to a specific tenant/location;
- audit queries are tenant-scoped;
- an export for one tenant never contains another tenant's data.

Phase 0 §36 separately raises PostgreSQL Row-Level Security (RLS) as a **spike**, not a settled decision: "Napraviti Phase 0 test i ADR: `USE_POSTGRES_RLS = YES / NO`. RLS ne zamenjuje application authorization." — i.e. RLS, if adopted, would be defense-in-depth on top of application-layer checks, never a replacement for them.

## Decision

We enforce tenant isolation at the **application layer today**, and treat PostgreSQL RLS as a **proposed, not-yet-decided** defense-in-depth layer.

### Current, accepted implementation

1. **Every table that carries tenant-scoped data has a `tenant_id` column** (confirmed in `apps/cloud-api/src/database/schema/index.ts`, e.g. `legal_entities.tenant_id`, `locations.tenant_id`, `subscriptions.tenant_id`, each with a `tenant_idx` index and a `references(() => tenants.id, { onDelete: 'cascade' })` foreign key).
2. **A global NestJS guard (`TenancyGuard`, `apps/cloud-api/src/common/guards/tenancy.guard.ts`) is registered as `APP_GUARD`** in `app.module.ts`, so it runs on every route by default:
   - Resolves `tenantId` in priority order: `request.tenantId` (set by upstream middleware) → `x-tenant-id` header → `tenantId` query param → route param → body field.
   - Throws `403 ForbiddenException` if no tenant context is present.
   - Normalizes and attaches the resolved `tenantId` to `request.tenantId` for downstream service/repository code to use in every query's `WHERE tenant_id = ...` clause.
   - Can be bypassed only via an explicit `@SkipTenancy()` decorator for genuinely tenant-agnostic routes (health checks, platform-admin endpoints).
3. **Query-level filtering is the actual isolation mechanism**: module services build Drizzle queries that always include `eq(table.tenantId, tenantId)`. There is no database-enforced fallback yet — a service that forgets the `WHERE` clause would leak data. This is a known, accepted risk mitigated by the Phase 1 §43 test suite (mandatory tenant-isolation integration tests) and code review discipline (module boundary rules from ADR-0001).
4. This chain composes with **SubscriptionGuard** and **ModuleAccessResolver** (ADR-0018) and RBAC (Phase 0 §37) as the later stages of the Phase 0 §35 request pipeline — tenant isolation answers "which tenant's data," the later stages answer "is this tenant/module/user allowed to act at all."
5. **Device/Gateway tokens are bound to `tenant_id` + `location_id`** at issuance (ADR-0010, ADR-0019) so a Site Gateway physically cannot request another tenant's data with its credential, independent of the API-side guard.

### Proposed, not yet decided: PostgreSQL RLS

Per Phase 0 §36, whether to additionally enable PostgreSQL Row-Level Security (`USE_POSTGRES_RLS = YES / NO`) is an open spike. If adopted, the design intent is:

- RLS policies would set `tenant_id = current_setting('app.tenant_id')` per-connection/transaction, providing a second, database-native enforcement layer.
- RLS would **not** replace the `TenancyGuard` + query-filtering pattern above — Phase 0 §36 is explicit that RLS is defense-in-depth, not a substitute for application authorization.
- A YES decision requires: setting `app.tenant_id` via `SET LOCAL` on every transaction (compatible with connection pooling), auditing that Drizzle's query builder doesn't fight RLS policies, and a migration plan for existing tables.

This ADR will be superseded or amended once the RLS spike concludes with a concrete `USE_POSTGRES_RLS` decision.

## Alternatives Considered

### Separate database per tenant

**Pros:** Strongest possible isolation; trivial "no cross-tenant query is even possible."

**Cons:** Operationally expensive at scale (hundreds of restaurant tenants); complicates migrations, connection pooling, and cross-tenant platform analytics; contradicts the modular-monolith-with-shared-infrastructure choice in ADR-0001.

**Verdict:** Rejected for V1. Revisit only if a single large tenant needs dedicated infrastructure for compliance/performance reasons.

### Separate schema per tenant (shared database)

**Pros:** Stronger isolation than row-level filtering without full database-per-tenant cost.

**Cons:** Migration tooling (drizzle-kit) must run per-schema; connection/schema-search-path management adds operational complexity; still doesn't remove the need for application-level tenant context resolution for cross-schema platform operations (billing, platform admin).

**Verdict:** Rejected for V1 as unnecessary complexity given expected tenant count and workload.

### Rely solely on RLS, skip application-layer filtering

**Pros:** Single enforcement point; harder for a buggy service to "forget" the filter.

**Cons:** Explicitly rejected by Phase 0 §36 ("RLS ne zamenjuje application authorization"); would still require correct `SET LOCAL app.tenant_id` on every connection, and testing/debugging RLS policy failures is harder than testing application code.

**Verdict:** Rejected as the sole mechanism; RLS is additive at most, pending the spike decision.

## Consequences

### Positive

- Single, centrally testable enforcement point (`TenancyGuard`) that every route passes through by default (fail-closed: no tenant context → 403).
- Straightforward to unit/integration test per Phase 1 §43's mandatory test list.
- No additional infrastructure or operational burden today.
- Composable with SubscriptionGuard/ModuleAccessResolver/RBAC in the documented pipeline order.

### Negative

- Isolation correctness currently depends on every module service consistently applying `WHERE tenant_id = ...` — a missed filter in new code is a real cross-tenant leak risk, not caught by the type system.
- No database-level backstop today if application code has a bug (until/unless RLS is adopted).

### Mitigations

| Concern                                | Mitigation                                                                                |
| -------------------------------------- | ----------------------------------------------------------------------------------------- |
| Missed `tenant_id` filter in a service | Phase 1 §43 mandatory cross-tenant isolation test suite; code review checklist per module |
| No DB-level backstop                   | RLS spike (Phase 0 §36) — this ADR to be revisited once decided                           |
| Guard bypass misuse                    | `@SkipTenancy()` usage restricted to explicitly tenant-agnostic routes, reviewed in PR    |

## Migration / Reversal Plan

### Adopting PostgreSQL RLS (if the spike concludes YES)

1. Add `app.tenant_id` session variable convention; wrap all Drizzle transactions to `SET LOCAL app.tenant_id = $1`.
2. Write `CREATE POLICY` statements per tenant-scoped table, enabled via `ALTER TABLE ... ENABLE ROW LEVEL SECURITY`.
3. Verify existing service-layer queries still behave correctly with RLS active (regression pass on Phase 1 §43 test suite).
4. Roll out per-table, starting with highest-risk tables (orders, payments), monitored via query performance metrics.
5. Update this ADR's Status to `Accepted` for the RLS section once verified in production.

**Trigger conditions:** RLS spike concludes RLS is warranted as defense-in-depth; a security review or incident raises the bar for isolation guarantees.

### Reversal (dropping RLS if adopted and later found problematic)

`ALTER TABLE ... DISABLE ROW LEVEL SECURITY` per table; application-layer filtering remains the primary mechanism regardless, so reversal has no functional isolation impact — only removes the defense-in-depth layer.

## References

- Phase 0 §35 (Tenant isolation request chain), §36 (PostgreSQL RLS spike)
- Phase 1 §43 (Multi-tenant isolation — obavezni testovi)
- `apps/cloud-api/src/common/guards/tenancy.guard.ts`
- `apps/cloud-api/src/database/schema/index.ts`
- ADR-0001 (Modular Monolith), ADR-0003 (Cloud Database), ADR-0010 (Authentication), ADR-0018 (Module/Entitlement Boundary), ADR-0019 (Device Identity)
