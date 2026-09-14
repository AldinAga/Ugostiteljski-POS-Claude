# Handler audit: `location`, `legal-entity`, `catalog`

**Date:** 2026-09-08. Task 1 of
`docs/superpowers/plans/2026-09-08-client-supplied-tenant.md`.

The scoping hook flagged **six** handlers. Reading every handler in the three
controllers found **sixteen**, and the six the hook saw are not the worst of
them.

## Why the hook missed ten of them

The hook recognises two shapes: a handler that takes the tenant FROM the client,
and a handler that reads a client-supplied scoping id while never touching the
authenticated principal. A handler that takes **nothing** — no tenant, no
scoping id, just `@Param('id')` — matches neither. There is no client-supplied
tenant to object to and no scoping id to notice, so the audit is silent while
the row is fetched, updated or deleted by id across every tenant.

**R3 has the same blind spot, for the same reason.** That sweep made 62
_optional_ `tenantId?` parameters required. `LocationService` and
`LegalEntityService` were never in the list, because they carry no tenant
parameter **at all** — and you cannot find an absent parameter by searching for
optional ones. Both services are untouched by R3 to this day.

## `tenant/location.controller.ts` — 5 handlers, 5 defective

| Handler                                            | Shape                                            | Consequence                         |
| -------------------------------------------------- | ------------------------------------------------ | ----------------------------------- |
| `create(@Body)` → `create(data)`                   | client-tenant, via `CreateLocationDto.tenantId!` | writes a location into ANY tenant   |
| `findAll(@Query('tenantId'))`                      | client-tenant                                    | reads any tenant's locations        |
| `findById(@Param('id'))` → `findById(id)`          | **unscoped**                                     | reads any tenant's location by id   |
| `update(@Param('id'), @Body)` → `update(id, data)` | **unscoped WRITE**                               | edits any tenant's location by id   |
| `delete(@Param('id'))` → `delete(id)`              | **unscoped DELETE**                              | deletes any tenant's location by id |

## `tenant/legal-entity.controller.ts` — 6 handlers, 6 defective

| Handler                           | Shape                      | Consequence                          |
| --------------------------------- | -------------------------- | ------------------------------------ |
| `create(@Body)`                   | client-tenant, via DTO     | creates a legal entity in any tenant |
| `findAll(@Query('tenantId'))`     | client-tenant              | reads any tenant's legal entities    |
| `findDefault(@Param('tenantId'))` | client-tenant, in the PATH | reads any tenant's default entity    |
| `findById(@Param('id'))`          | **unscoped**               | reads any tenant's entity            |
| `update(@Param('id'), @Body)`     | **unscoped WRITE**         | edits any tenant's entity            |
| `delete(@Param('id'))`            | **unscoped DELETE**        | deletes any tenant's entity          |

A legal entity carries the tax identity a fiscal receipt is issued under.

## `catalog/catalog.controller.ts` — mixed, and the split is informative

**Client-tenant via `@Query`:** `listTaxProfiles`, `listCategories`,
`listProducts`.

**Client-tenant via the DTO body:** `createTaxProfile`, `createCategory`,
`createProduct`, `createModifierGroup`, `upsertPriceList` — each takes only
`@Body()` and the DTO carries the tenant.

**Correct:** `getProduct`, `updateProduct`, `addVariant`,
`assignModifierGroup` — all four read `request.tenantId`.

The correct four are exactly the ones touched during the R3 sweep. The
defective ones are the ones nobody had reason to open.

## Severity ordering

1. **`delete` and `update` on locations and legal entities** — unauthenticated
   by tenant, addressed purely by id, and destructive. Worse than every read
   leak found so far, and invisible to both the hook and R3.
2. **`create` via a DTO carrying `tenantId`** — writes into a chosen tenant.
   The DTO field is `tenantId!: string`, i.e. required and client-supplied.
3. **The six read leaks** the hook flagged.

## Consequence for the plan

Tasks 3 and 4 are no longer "six handlers, then whatever Task 1 turns up". They
are sixteen handlers across three controllers, plus two services that need the
R3 treatment from scratch, plus two DTOs that must stop carrying a tenant.
