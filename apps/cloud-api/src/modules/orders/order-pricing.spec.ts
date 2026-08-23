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
