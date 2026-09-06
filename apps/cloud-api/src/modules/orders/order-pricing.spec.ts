import { validate } from 'class-validator';
import { AddOrderItemDto, OrderModifierDto, UpdateItemQuantityDto } from './order.dto';
import { calculateOrderItemTotals, sumTotals } from './order-pricing';

describe('calculateOrderItemTotals', () => {
  it('obračunava osnovni iznos bez modifikatora i poreza', () => {
    const totals = calculateOrderItemTotals({ quantity: 2, unitPriceMinor: 1000 });
    expect(totals).toEqual({
      subtotalMinor: 2000,
      taxMinor: 0,
      discountMinor: 0,
      totalMinor: 2000,
    });
  });

  it('dodaje modifikatore na jediničnu cenu pre množenja količinom', () => {
    const totals = calculateOrderItemTotals({
      quantity: 2,
      unitPriceMinor: 1000,
      modifiers: [{ priceDeltaMinor: 300 }, { priceDeltaMinor: 200, quantity: 2 }],
    });
    // subtotal = (1000 + 300 + 400) * 2 = 3400
    expect(totals.subtotalMinor).toBe(3400);
  });

  it('obračunava porez u basis poena (2000 bps = 20%)', () => {
    const totals = calculateOrderItemTotals({
      quantity: 1,
      unitPriceMinor: 1000,
      taxRateBps: 2000,
    });
    expect(totals.taxMinor).toBe(200);
    expect(totals.totalMinor).toBe(1200);
  });

  it('obračunava porez nakon popusta (na oporezivu osnovicu)', () => {
    const totals = calculateOrderItemTotals({
      quantity: 1,
      unitPriceMinor: 1000,
      taxRateBps: 2000,
      discountMinor: 200,
    });
    expect(totals.discountMinor).toBe(200);
    expect(totals.taxMinor).toBe(160); // (1000-200) * 0.20
    expect(totals.totalMinor).toBe(960);
  });

  it('količina po defaultu je 1', () => {
    const totals = calculateOrderItemTotals({ unitPriceMinor: 500 });
    expect(totals.subtotalMinor).toBe(500);
  });

  it('popust ne može biti veći od subtotala', () => {
    const totals = calculateOrderItemTotals({
      quantity: 1,
      unitPriceMinor: 500,
      discountMinor: 1000,
    });
    expect(totals.discountMinor).toBe(500);
    expect(totals.totalMinor).toBe(0);
  });

  it('porez ne može biti negativan kad popust pokrije sve', () => {
    const totals = calculateOrderItemTotals({
      quantity: 1,
      unitPriceMinor: 100,
      taxRateBps: 2000,
      discountMinor: 200,
    });
    expect(totals.taxMinor).toBe(0);
    expect(totals.totalMinor).toBe(0);
  });
});

describe('sumTotals', () => {
  const itemA = calculateOrderItemTotals({ quantity: 2, unitPriceMinor: 1000, taxRateBps: 1000 });
  const itemB = calculateOrderItemTotals({ quantity: 1, unitPriceMinor: 500, taxRateBps: 1000 });

  it('sabira subtotal, porez, popust i ukupno', () => {
    const totals = sumTotals([itemA, itemB]);
    expect(totals.subtotalMinor).toBe(2500);
    expect(totals.taxMinor).toBe(250);
    expect(totals.totalMinor).toBe(2750);
  });

  it('dodaje napojnicu u ukupan iznos', () => {
    const totals = sumTotals([itemA], 500);
    expect(totals.totalMinor).toBe(2700);
    expect(totals.tipMinor).toBe(500);
  });

  it('prazan spisak stavki daje nulu', () => {
    expect(sumTotals([])).toEqual({
      subtotalMinor: 0,
      taxMinor: 0,
      discountMinor: 0,
      totalMinor: 0,
      tipMinor: 0,
    });
  });
});

/**
 * R5 — modifier / variant pricing matrix.
 *
 * The audit called for "matrix tests" over discount and modifier stacking.
 * The cases below are the combinations where the ORDER of operations is what
 * decides the answer, not the arithmetic: modifiers join the unit price before
 * quantity multiplies, discount lands on the multiplied subtotal, and tax is
 * charged on what is left after the discount. Change any one of those orders
 * and a case here moves.
 */
describe('calculateOrderItemTotals — modifier and discount matrix', () => {
  it('multiplies modifiers by line quantity, because they join the unit price first', () => {
    // 800 base + 150 + 50 = 1000 per unit, x3 = 3000.
    // If modifiers were added AFTER the multiplication this would be 2600.
    const totals = calculateOrderItemTotals({
      quantity: 3,
      unitPriceMinor: 800,
      modifiers: [{ priceDeltaMinor: 150 }, { priceDeltaMinor: 50 }],
    });
    expect(totals.subtotalMinor).toBe(3000);
  });

  it('multiplies a modifier by its OWN quantity and then by the line quantity', () => {
    // A double shot of syrup on two coffees: 200 base + (60 x 2) = 320, x2 = 640.
    const totals = calculateOrderItemTotals({
      quantity: 2,
      unitPriceMinor: 200,
      modifiers: [{ priceDeltaMinor: 60, quantity: 2 }],
    });
    expect(totals.subtotalMinor).toBe(640);
  });

  it('treats a modifier quantity of 0 as zero, not as one', () => {
    const totals = calculateOrderItemTotals({
      quantity: 1,
      unitPriceMinor: 500,
      modifiers: [{ priceDeltaMinor: 200, quantity: 0 }],
    });
    expect(totals.subtotalMinor).toBe(500);
  });

  it('treats a line quantity of 0 as zero, not as one', () => {
    // Pins the `??` default. With `||` this returned 500 — a line of zero items
    // priced as one. Unreachable through the DTO layer, reachable from any
    // caller that skips it.
    const totals = calculateOrderItemTotals({ quantity: 0, unitPriceMinor: 500 });
    expect(totals.subtotalMinor).toBe(0);
    expect(totals.totalMinor).toBe(0);
  });

  it('applies the discount to the multiplied subtotal, not to the unit price', () => {
    // 1000 per unit x 4 = 4000, less 500 = 3500. Discounting per unit would
    // take 2000 off and leave 2000.
    const totals = calculateOrderItemTotals({
      quantity: 4,
      unitPriceMinor: 1000,
      discountMinor: 500,
    });
    expect(totals.subtotalMinor).toBe(4000);
    expect(totals.discountMinor).toBe(500);
    expect(totals.totalMinor).toBe(3500);
  });

  it('taxes the discounted amount, so discount and tax stack in that order', () => {
    // (2000 + 500) x 2 = 5000 subtotal, less 1000 = 4000 taxable, 20% = 800.
    const totals = calculateOrderItemTotals({
      quantity: 2,
      unitPriceMinor: 2000,
      modifiers: [{ priceDeltaMinor: 500 }],
      discountMinor: 1000,
      taxRateBps: 2000,
    });
    expect(totals.subtotalMinor).toBe(5000);
    expect(totals.discountMinor).toBe(1000);
    expect(totals.taxMinor).toBe(800);
    expect(totals.totalMinor).toBe(4800);
    // Taxing before the discount would have charged 1000 in tax. The 200
    // difference is the whole point of the ordering.
    expect(totals.taxMinor).not.toBe(1000);
  });

  it('clamps a discount larger than the subtotal and leaves no negative tax', () => {
    const totals = calculateOrderItemTotals({
      quantity: 1,
      unitPriceMinor: 1000,
      modifiers: [{ priceDeltaMinor: 200 }],
      discountMinor: 99_999,
      taxRateBps: 2000,
    });
    expect(totals.discountMinor).toBe(1200);
    expect(totals.taxMinor).toBe(0);
    expect(totals.totalMinor).toBe(0);
  });

  it('rounds tax half-up per line, so a line total is never a fraction of a minor unit', () => {
    // 333 x 20% = 66.6 -> 67.
    expect(calculateOrderItemTotals({ unitPriceMinor: 333, taxRateBps: 2000 }).taxMinor).toBe(67);
    // 5 x 5% = 0.25 -> 0. Small enough lines are tax-free by rounding, which is
    // a consequence of integer minor units and is asserted rather than assumed.
    expect(calculateOrderItemTotals({ unitPriceMinor: 5, taxRateBps: 500 }).taxMinor).toBe(0);
  });

  it('rounds per line, so three lines can differ by a minor unit from one combined line', () => {
    const perLine = [1, 2, 3].map(() =>
      calculateOrderItemTotals({ unitPriceMinor: 333, taxRateBps: 2000 })
    );
    const summed = sumTotals(perLine);
    const combined = calculateOrderItemTotals({
      quantity: 3,
      unitPriceMinor: 333,
      taxRateBps: 2000,
    });

    // 67 x 3 = 201, against 999 x 20% = 199.8 -> 200. Not a defect: rounding
    // has to happen somewhere, and per line is what this codebase does because
    // each order_items row stores its own tax. Pinned so that moving the
    // rounding point is a decision someone makes on purpose.
    expect(summed.taxMinor).toBe(201);
    expect(combined.taxMinor).toBe(200);
  });

  it('records a negative discount when a negative modifier sinks the subtotal', () => {
    // Documents a real hazard rather than endorsing it. `Math.min(discount,
    // subtotal)` against a negative subtotal yields a negative discount: the
    // total is still clamped to 0, so no money is wrong, but the row now claims
    // a discount of -300 and any report summing that column is corrupted.
    //
    // Unreachable through the API — order.dto.ts puts @Min(0) on
    // priceDeltaMinor — which is exactly why the next test pins that decorator.
    const totals = calculateOrderItemTotals({
      quantity: 1,
      unitPriceMinor: 200,
      modifiers: [{ priceDeltaMinor: -500 }],
    });
    expect(totals.subtotalMinor).toBe(-300);
    expect(totals.discountMinor).toBe(-300);
    expect(totals.totalMinor).toBe(0);
  });
});

/**
 * The arithmetic above is only safe because something upstream refuses the
 * inputs it cannot handle. Nothing tied the two files together, so relaxing a
 * decorator in order.dto.ts would have widened what reaches this function with
 * no test anywhere noticing. These assertions are that tie.
 */
describe('order.dto.ts guards the pricing arithmetic', () => {
  it('rejects a quantity below 1 on every quantity field', async () => {
    const addItem = Object.assign(new AddOrderItemDto(), {
      productId: '00000000-0000-0000-0000-000000000001',
      quantity: 0,
      unitPriceMinor: 100,
    });
    const errors = await validate(addItem, { skipMissingProperties: true });
    expect(errors.map((e) => e.property)).toContain('quantity');

    const updateQty = Object.assign(new UpdateItemQuantityDto(), { quantity: 0 });
    const qtyErrors = await validate(updateQty, { skipMissingProperties: true });
    expect(qtyErrors.map((e) => e.property)).toContain('quantity');
  });

  it('rejects a negative priceDeltaMinor, which is what keeps the subtotal non-negative', async () => {
    const modifier = Object.assign(new OrderModifierDto(), {
      name: 'bez sira',
      priceDeltaMinor: -500,
    });
    const errors = await validate(modifier, { skipMissingProperties: true });
    expect(errors.map((e) => e.property)).toContain('priceDeltaMinor');
  });

  it('accepts the boundary values the arithmetic is built for', async () => {
    const modifier = Object.assign(new OrderModifierDto(), {
      name: 'duplo',
      priceDeltaMinor: 0,
      quantity: 1,
    });
    expect(await validate(modifier, { skipMissingProperties: true })).toHaveLength(0);
  });
});
