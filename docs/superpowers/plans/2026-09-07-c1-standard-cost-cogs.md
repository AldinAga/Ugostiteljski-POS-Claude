# Standard-Cost COGS and Margin Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Report cost of goods sold and margin per sold item, using a standard
(planned) cost per inventory product, and report honestly which items have no
computable cost instead of pricing them at zero.

**Architecture:** A pure costing module that turns a recipe plus standard costs
into a per-unit cost, and an analytics report that joins it to sold items. No
schema change: the standard cost column already exists and is unused.

**Tech Stack:** NestJS 10 + Jest, Drizzle ORM 0.33, PostgreSQL 16.

**Spec:** `PHASE_COMPLETENESS_AUDIT.md` risk R2 ("inventory valuation/COGS —
needs a product→cost mapping decision"), and the costing-method decision
recorded below.

## Global Constraints

- **Never fake success.** This applies to numbers as strongly as to providers:
  an unknown cost is reported as unknown, never as zero.
- **Money is integer minor units** (`*Minor` fields). Never floats.
- **Tenant-scope every query.** Client-supplied ids are not authorization.
- **Analytics is read-only.** It never writes to orders, payments or inventory
  — see `docs/architecture/domain-boundaries.md`.
- **Serbian for user-facing strings, English for code comments.**
- **Before running cloud-api's tests or `tsc`**, build `packages/module-registry`,
  `packages/contracts` and `packages/entitlement-contracts`.

---

## The decision, and why it needs no migration

The costing method is **standard cost**: a planned cost per inventory product,
maintained by hand, against which actual purchases are a variance.

`inventory_products.default_cost_minor` already exists — added in migration
`0003`, settable through the inventory DTO, returned by the controller, and
populated by the seed. **Nothing reads it.** No valuation, no COGS, no report.
It is the standard-cost column, already in place and unused, so this work adds
no migration.

That also resolves the blocker the analytics service documents at its head, in
its own words: margin was left out of `salesByItem` because
`inventory_levels.average_cost_minor` is keyed by (warehouse, inventoryProduct)
rather than by the catalog product that was sold, and "bez pouzdanog,
jednoznačnog mapiranja proizvod → trošak po lokaciji, računanje margine bi
predstavljalo izmišljene brojeve".

A standard cost is per inventory product, not per warehouse. The mapping
becomes single-valued, and that objection goes away — for the products that
have a recipe. The ones that do not are handled below, and are the reason this
plan is mostly about honesty rather than arithmetic.

**Cost of a sold product** = Σ over its `product_ingredients` rows of
`quantityPerUnit × inventoryProducts.defaultCostMinor`.

## Ruling 1: zero is not a cost, it is a missing cost

`default_cost_minor` is `NOT NULL DEFAULT 0`. A product nobody has costed is
therefore indistinguishable, in the column, from one that is genuinely free.

Reporting COGS 0 for such an item yields a 100% margin — a fabricated number
that looks like excellent news and would be read as one. So: **an ingredient
whose standard cost is 0 makes the whole product's cost UNKNOWN**, and the
report names the ingredient that is missing a cost.

_Cost if wrong:_ a genuinely free ingredient (a garnish costed at nothing)
makes its product's margin unreportable until someone gives it a nominal cost.
That is the safe direction to be wrong in — a missing number prompts a
question, a wrong number does not.

## Ruling 2: no recipe means no cost, and the report says how many

Many catalog products have no `product_ingredients` rows at all. Their COGS is
unknown for the same reason and reported the same way.

Every response carries coverage counts — how many sold items had a computable
cost and how many did not — at the top level, not only per row. A margin total
computed over 40% of revenue is not wrong, but it is not the margin, and the
caller has to be able to tell.

_Cost if wrong:_ nothing. The counts are additive information.

## Ruling 3: round once, at the line

`quantityPerUnit` is `numeric(20,6)`; costs are integer minor units. Per-unit
cost is therefore fractional and must not be rounded before it is multiplied by
the quantity sold — rounding 0.4 to 0 per unit loses the entire cost of a
1000-unit line.

Cost per unit is carried as an exact fraction through the sum, multiplied by
the sold quantity, and rounded **once**, half-up, at the line. This mirrors
`order-pricing.ts`, which rounds tax per line for the same reason.

---

## File Structure

- `apps/cloud-api/src/modules/analytics/standard-cost.ts` — pure functions:
  recipe + costs in, per-line COGS or an explicit "unknown" out. No database,
  no Nest. This is where every rule above lives, and where they are tested.
- `apps/cloud-api/src/modules/analytics/standard-cost.spec.ts` — its tests.
- `apps/cloud-api/src/modules/analytics/analytics.service.ts` — one new method
  reading recipes and costs and calling the pure module.
- `apps/cloud-api/src/modules/analytics/analytics.dto.ts` — response types.
- `apps/cloud-api/src/modules/analytics/analytics.controller.ts` — the route.

Splitting the arithmetic out is what makes Rulings 1–3 testable without a
database, which matters because there is no Postgres on the development machine.

---

## Task 1: The costing arithmetic, as pure functions

**Files:**

- Create: `apps/cloud-api/src/modules/analytics/standard-cost.ts`
- Test: `apps/cloud-api/src/modules/analytics/standard-cost.spec.ts`

**Interfaces:**

- Consumes: nothing.
- Produces:
  - `interface RecipeLine { inventoryProductId: string; inventoryProductName: string; quantityPerUnit: number; standardCostMinor: number }`
  - `interface CostResult { status: 'known'; unitCostMinorExact: number } | { status: 'unknown'; reason: 'no-recipe' | 'ingredient-without-cost'; missingIngredients: string[] }`
  - `function unitCostFromRecipe(lines: RecipeLine[]): CostResult`
  - `function lineCogsMinor(unitCostMinorExact: number, quantitySold: number): number`

- [ ] **Step 1: Write the failing test**

Create `apps/cloud-api/src/modules/analytics/standard-cost.spec.ts`:

```ts
import { lineCogsMinor, unitCostFromRecipe, type RecipeLine } from './standard-cost';

function line(overrides: Partial<RecipeLine> = {}): RecipeLine {
  return {
    inventoryProductId: 'ip-1',
    inventoryProductName: 'Brašno',
    quantityPerUnit: 0.25,
    standardCostMinor: 400,
    ...overrides,
  };
}

describe('unitCostFromRecipe', () => {
  it('sums quantity times standard cost across the recipe', () => {
    const result = unitCostFromRecipe([
      line({ quantityPerUnit: 0.25, standardCostMinor: 400 }),
      line({ inventoryProductId: 'ip-2', quantityPerUnit: 2, standardCostMinor: 150 }),
    ]);
    expect(result).toEqual({ status: 'known', unitCostMinorExact: 400 });
  });

  it('keeps the per-unit cost exact rather than rounding it', () => {
    // 0.1 x 4 = 0.4 minor units. Rounded here it would be 0, and a line of
    // 1000 would report a cost of 0 instead of 400.
    const result = unitCostFromRecipe([line({ quantityPerUnit: 0.1, standardCostMinor: 4 })]);
    expect(result).toEqual({ status: 'known', unitCostMinorExact: 0.4 });
  });

  it('reports unknown, not zero, when the product has no recipe', () => {
    expect(unitCostFromRecipe([])).toEqual({
      status: 'unknown',
      reason: 'no-recipe',
      missingIngredients: [],
    });
  });

  it('reports unknown when any ingredient has no standard cost set', () => {
    // default_cost_minor is NOT NULL DEFAULT 0, so 0 means "nobody costed
    // this", not "free". Treating it as free would report a 100% margin.
    const result = unitCostFromRecipe([
      line({ standardCostMinor: 400 }),
      line({ inventoryProductId: 'ip-2', inventoryProductName: 'Kvasac', standardCostMinor: 0 }),
    ]);
    expect(result).toEqual({
      status: 'unknown',
      reason: 'ingredient-without-cost',
      missingIngredients: ['Kvasac'],
    });
  });

  it('names every uncosted ingredient, not only the first', () => {
    const result = unitCostFromRecipe([
      line({ inventoryProductName: 'Kvasac', standardCostMinor: 0 }),
      line({ inventoryProductId: 'ip-2', inventoryProductName: 'So', standardCostMinor: 0 }),
    ]);
    expect(result).toMatchObject({ missingIngredients: ['Kvasac', 'So'] });
  });
});

describe('lineCogsMinor', () => {
  it('multiplies before rounding, and rounds once at the line', () => {
    // 0.4 per unit x 1000 sold = 400, not 0.
    expect(lineCogsMinor(0.4, 1000)).toBe(400);
  });

  it('rounds half-up at the line', () => {
    expect(lineCogsMinor(0.5, 1)).toBe(1);
    expect(lineCogsMinor(0.4, 1)).toBe(0);
  });

  it('returns an integer for any input, so a total never carries a fraction', () => {
    expect(Number.isInteger(lineCogsMinor(1 / 3, 7))).toBe(true);
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

```bash
cd apps/cloud-api && npx jest src/modules/analytics/standard-cost.spec.ts
```

Expected: FAIL — `Cannot find module './standard-cost'`.

- [ ] **Step 3: Write the implementation**

Create `apps/cloud-api/src/modules/analytics/standard-cost.ts`:

```ts
/**
 * Standard-cost arithmetic for COGS and margin.
 *
 * Pure on purpose: every rule that decides whether a number is trustworthy
 * lives here, so it can be tested without a database — and there is no
 * Postgres on the development machine.
 *
 * The costing method is standard cost: a planned cost per inventory product
 * (`inventory_products.default_cost_minor`), maintained by hand. Actual
 * purchase prices are a variance against it, not an input to it.
 */

export interface RecipeLine {
  inventoryProductId: string;
  /** For naming what is missing in a report a human has to act on. */
  inventoryProductName: string;
  /** From product_ingredients.quantity_per_unit — numeric(20,6). */
  quantityPerUnit: number;
  /** From inventory_products.default_cost_minor. 0 means UNSET, see below. */
  standardCostMinor: number;
}

export type CostResult =
  | {
      status: 'known';
      /**
       * Deliberately NOT an integer. Rounding a per-unit cost before it is
       * multiplied by the quantity sold discards the entire cost of a long
       * line: 0.4 rounds to 0, and 0 x 1000 is 0. Round once, at the line —
       * see lineCogsMinor.
       */
      unitCostMinorExact: number;
    }
  | {
      status: 'unknown';
      reason: 'no-recipe' | 'ingredient-without-cost';
      /** Names of the ingredients with no standard cost, for the report. */
      missingIngredients: string[];
    };

export function unitCostFromRecipe(lines: RecipeLine[]): CostResult {
  if (lines.length === 0) {
    return { status: 'unknown', reason: 'no-recipe', missingIngredients: [] };
  }

  // `default_cost_minor` is NOT NULL DEFAULT 0, so a product nobody has costed
  // is indistinguishable from one that is genuinely free. Reporting 0 would
  // produce a 100% margin — a fabricated number that reads as good news. An
  // uncosted ingredient makes the whole product's cost unknown instead, and
  // the report says which ingredient to fix.
  const missingIngredients = lines
    .filter((l) => l.standardCostMinor <= 0)
    .map((l) => l.inventoryProductName);

  if (missingIngredients.length > 0) {
    return { status: 'unknown', reason: 'ingredient-without-cost', missingIngredients };
  }

  const unitCostMinorExact = lines.reduce(
    (sum, l) => sum + l.quantityPerUnit * l.standardCostMinor,
    0
  );

  return { status: 'known', unitCostMinorExact };
}

/**
 * Cost of one order line: exact per-unit cost times quantity sold, rounded
 * half-up exactly once. Mirrors order-pricing.ts, which rounds tax per line
 * for the same reason — each stored row carries its own integer amount.
 */
export function lineCogsMinor(unitCostMinorExact: number, quantitySold: number): number {
  return Math.round(unitCostMinorExact * quantitySold);
}
```

- [ ] **Step 4: Run the tests**

```bash
cd apps/cloud-api && npx jest src/modules/analytics/standard-cost.spec.ts
```

Expected: 8 passing.

- [ ] **Step 5: Prove the zero-cost rule is load-bearing**

Change the filter in `unitCostFromRecipe` from `l.standardCostMinor <= 0` to
`l.standardCostMinor < 0` and re-run. Expected: the "ingredient without cost"
and "names every uncosted ingredient" tests FAIL. Restore the file and confirm
`git status` shows it unmodified.

- [ ] **Step 6: Commit**

```bash
git add apps/cloud-api/src/modules/analytics/standard-cost.ts apps/cloud-api/src/modules/analytics/standard-cost.spec.ts
git commit -m "Add standard-cost arithmetic, with unknown costs reported as unknown"
```

---

## Task 2: The margin report

**Files:**

- Modify: `apps/cloud-api/src/modules/analytics/analytics.service.ts`
- Modify: `apps/cloud-api/src/modules/analytics/analytics.dto.ts`
- Modify: `apps/cloud-api/src/modules/analytics/analytics.controller.ts`
- Test: `apps/cloud-api/src/modules/analytics/analytics.service.spec.ts` (extend)

**Interfaces:**

- Consumes: `unitCostFromRecipe`, `lineCogsMinor`, `RecipeLine` from Task 1.
- Produces: `AnalyticsService.marginByItem(filters: AnalyticsRangeFilters):
Promise<MarginByItemResponse>` where

  ```ts
  interface MarginByItemRow {
    productId: string;
    productName: string;
    quantitySold: number;
    revenueMinor: number;
    /** null when the cost is unknown — never 0 as a stand-in. */
    cogsMinor: number | null;
    marginMinor: number | null;
    /** Present only when cogsMinor is null. */
    costUnknownReason?: 'no-recipe' | 'ingredient-without-cost';
    missingIngredients?: string[];
  }

  interface MarginByItemResponse {
    rows: MarginByItemRow[];
    coverage: {
      itemsWithKnownCost: number;
      itemsWithUnknownCost: number;
      /** Revenue the margin total actually covers, against the range total. */
      revenueWithKnownCostMinor: number;
      totalRevenueMinor: number;
    };
  }
  ```

- [ ] **Step 1: Write the failing test**

Extend `analytics.service.spec.ts`, following the fake-store pattern already in
that file. Seed two catalog products: one with a full recipe and costed
ingredients, one with no recipe. Then:

```ts
describe('marginByItem', () => {
  it('reports margin for a costed product and null for an uncosted one', async () => {
    const result = await service.marginByItem({ tenantId: TENANT, from: FROM, to: TO });

    const costed = result.rows.find((r) => r.productId === PRODUCT_WITH_RECIPE)!;
    expect(costed.cogsMinor).toBe(2000);
    expect(costed.marginMinor).toBe(costed.revenueMinor - 2000);

    const uncosted = result.rows.find((r) => r.productId === PRODUCT_WITHOUT_RECIPE)!;
    // Not 0, and not the revenue as margin. Unknown.
    expect(uncosted.cogsMinor).toBeNull();
    expect(uncosted.marginMinor).toBeNull();
    expect(uncosted.costUnknownReason).toBe('no-recipe');
  });

  it('reports how much revenue the margin actually covers', async () => {
    const result = await service.marginByItem({ tenantId: TENANT, from: FROM, to: TO });
    expect(result.coverage.itemsWithKnownCost).toBe(1);
    expect(result.coverage.itemsWithUnknownCost).toBe(1);
    expect(result.coverage.revenueWithKnownCostMinor).toBeLessThan(
      result.coverage.totalRevenueMinor
    );
  });

  it('is tenant-scoped', async () => {
    // Seed the OTHER tenant's rows first, so a predicate-less query returns
    // the wrong ones and this test fails with the scoping deleted.
    const result = await service.marginByItem({ tenantId: TENANT, from: FROM, to: TO });
    expect(result.rows.every((r) => r.productId !== OTHER_TENANT_PRODUCT)).toBe(true);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

```bash
cd apps/cloud-api && npx jest src/modules/analytics/analytics.service.spec.ts -t marginByItem
```

Expected: FAIL — `service.marginByItem is not a function`.

- [ ] **Step 3: Implement the service method**

Read sold quantities and revenue per product over the range from `orderItems`
joined to `orders`, tenant-scoped, the same way `salesByItem` already does.
Read `product_ingredients` joined to `inventory_products` for those products,
tenant-scoped. Build `RecipeLine[]` per product, call `unitCostFromRecipe`, and
for a `known` result call `lineCogsMinor(unitCostMinorExact, quantitySold)`.
Accumulate coverage while iterating.

Update the header comment of `analytics.service.ts`: the paragraph explaining
why margin is omitted describes `average_cost_minor` keyed by (warehouse,
product). Standard cost removes that objection — say so, and say what replaced
it, rather than deleting the paragraph.

- [ ] **Step 4: Run the tests**

```bash
cd apps/cloud-api && npx jest src/modules/analytics/analytics.service.spec.ts
```

Expected: all passing.

- [ ] **Step 5: Prove the tenant scoping is load-bearing**

Delete the `tenantId` predicate from the recipe query, run the spec, and
confirm the tenant-scoping test fails. Restore and confirm `git status` is
clean for that file.

- [ ] **Step 6: Expose the route**

Add `GET /analytics/margin-by-item` to the controller with the same guards,
DTO validation and Swagger annotations the neighbouring analytics routes use.

- [ ] **Step 7: Full suite and commit**

```bash
cd apps/cloud-api && npx jest && npx tsc --noEmit
git add apps/cloud-api/src/modules/analytics
git commit -m "Report margin by item from standard cost, with coverage"
```

---

## Task 3: Close R2's costing half in the audit

**Files:**

- Modify: `PHASE_COMPLETENESS_AUDIT.md`

- [ ] **Step 1: Update R2**

Strike the inventory-valuation half, record that the method is standard cost,
that it needed no migration because `default_cost_minor` already existed
unused, and that uncosted products are reported as unknown rather than free.
Leave the labor/shift half open — that is C2 and has its own plan.

- [ ] **Step 2: Commit**

```bash
git add PHASE_COMPLETENESS_AUDIT.md
git commit -m "Close R2's costing half in the audit"
```

---

## What this plan does not do

- **No FIFO.** Considered and rejected in the decision above; it would need a
  per-receipt cost-layer table and a migration.
- **No variance report.** Standard cost implies purchase-price variance is
  worth reporting, but that is a second report with its own shape, and this one
  has to exist first.
- **No admin UI for maintaining standard costs.** `defaultCostMinor` is already
  settable through the existing inventory endpoints.
- **No back-dated costs.** A standard cost is current, not historical, so
  re-running a past range after changing a cost changes the answer. Recording
  cost history is a schema change and a separate decision.

---

## Self-review

**Spec coverage.** R2's costing half is Tasks 1–3. The decision (standard cost)
is recorded with the reason it needs no migration. The three rulings each have
a test.

**Placeholder scan.** Tasks 1 and 3 carry literal content. Task 2's Step 3
describes the query shape rather than the SQL, because it must follow
`salesByItem`'s existing predicates, which the implementer will have in front
of them — the interfaces, the assertions and the coverage arithmetic are all
given exactly.

**Type consistency.** `unitCostMinorExact` is the name in the interface, in the
implementation and in `lineCogsMinor`'s parameter. `cogsMinor` and
`marginMinor` are nullable in the row type and asserted null in the test.
