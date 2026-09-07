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
    // 1000 would then report a cost of 0 instead of 400.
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

  it('treats a negative standard cost as missing too, rather than crediting it', () => {
    // Nothing prevents a negative value reaching the column, and a negative
    // ingredient cost would REDUCE the product's COGS — inflating margin with
    // a number that cannot be right.
    const result = unitCostFromRecipe([
      line({ inventoryProductName: 'Greška', standardCostMinor: -100 }),
    ]);
    expect(result).toMatchObject({
      status: 'unknown',
      reason: 'ingredient-without-cost',
    });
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

  it('costs nothing for a line of nothing', () => {
    expect(lineCogsMinor(400, 0)).toBe(0);
  });
});
