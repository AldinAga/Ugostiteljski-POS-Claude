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
 *
 * That column already existed, unused, since migration 0003. Using it is also
 * what answers the objection recorded at the head of analytics.service.ts:
 * margin was left out of `salesByItem` because `inventory_levels.
 * average_cost_minor` is keyed by (warehouse, inventoryProduct) rather than by
 * the catalog product sold, so there was no single-valued product-to-cost
 * mapping and the numbers would have been invented. A standard cost is per
 * product, not per warehouse. The mapping exists.
 */

export interface RecipeLine {
  inventoryProductId: string;
  /** Carried so a report can name what is missing to whoever has to fix it. */
  inventoryProductName: string;
  /** From product_ingredients.quantity_per_unit — numeric(20,6). */
  quantityPerUnit: number;
  /** From inventory_products.default_cost_minor. 0 means UNSET — see below. */
  standardCostMinor: number;
}

export type CostResult =
  | {
      status: 'known';
      /**
       * Deliberately NOT rounded to an integer. Rounding a per-unit cost
       * before it is multiplied by the quantity sold discards the entire cost
       * of a long line: 0.4 rounds to 0, and 0 x 1000 is 0. Round once, at the
       * line — see lineCogsMinor.
       */
      unitCostMinorExact: number;
    }
  | {
      status: 'unknown';
      reason: 'no-recipe' | 'ingredient-without-cost';
      /** Ingredients with no usable standard cost, named for the report. */
      missingIngredients: string[];
    };

export function unitCostFromRecipe(lines: RecipeLine[]): CostResult {
  if (lines.length === 0) {
    return { status: 'unknown', reason: 'no-recipe', missingIngredients: [] };
  }

  /*
   * Zero is not a cost, it is a missing cost.
   *
   * `default_cost_minor` is NOT NULL DEFAULT 0, so a product nobody has costed
   * is indistinguishable in the column from one that is genuinely free.
   * Reporting COGS 0 for it produces a 100% margin — a fabricated number that
   * reads as excellent news, which is the worst way for a number to be wrong.
   * An uncosted ingredient makes the whole product's cost unknown instead, and
   * the caller is told which ingredient to fix.
   *
   * Negative is covered by the same test rather than a separate one: nothing
   * prevents a negative value reaching the column, and a negative ingredient
   * cost would REDUCE the product's COGS and inflate its margin.
   *
   * The direction of the error matters. A genuinely free garnish makes its
   * product unreportable until someone gives it a nominal cost — annoying, and
   * it prompts a question. A fabricated margin prompts nothing.
   */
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
 * Cost of one order line: the exact per-unit cost times the quantity sold,
 * rounded half-up exactly once.
 *
 * Mirrors order-pricing.ts, which rounds tax per line for the same reason —
 * each stored row carries its own integer amount, so the rounding point has to
 * be the line and not the unit or the total.
 */
export function lineCogsMinor(unitCostMinorExact: number, quantitySold: number): number {
  return Math.round(unitCostMinorExact * quantitySold);
}
