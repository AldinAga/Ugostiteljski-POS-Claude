import {
  consumedScaled,
  fromScaled,
  lineCostMicro,
  pickUnitCost,
  resolveUnitConversion,
  summarize,
  toScaled,
  type UnitRow,
} from './cogs-math';

describe('cogs-math', () => {
  it('round-trips numeric(20,6) strings without a float', () => {
    expect(toScaled('0.100000')).toBe(100000n);
    expect(toScaled('12')).toBe(12_000_000n);
    expect(toScaled(0.3)).toBe(300000n);
    expect(fromScaled(toScaled('1.500000'))).toBe('1.500000');
  });

  const kg: UnitRow = { id: 'kg', baseUnitId: null, conversionFactorToBase: null };
  const g: UnitRow = { id: 'g', baseUnitId: 'kg', conversionFactorToBase: '0.001000' };
  const units = new Map([
    ['kg', kg],
    ['g', g],
  ]);

  it('converts grams to a kg ingredient by multiplying with the factor (seed direction)', () => {
    const conv = resolveUnitConversion('g', 'kg', units);
    expect(conv.ok).toBe(true);
    // 18 g per unit, 2 sold -> 0.036 kg
    expect(fromScaled(consumedScaled(toScaled('18'), conv as any, 2))).toBe('0.036000');
  });

  it('converts a kg recipe line to a gram ingredient by dividing', () => {
    const conv = resolveUnitConversion('kg', 'g', units);
    expect(fromScaled(consumedScaled(toScaled('0.5'), conv as any, 1))).toBe('500.000000');
  });

  it('treats a null recipe unit and an equal unit as already in the base unit', () => {
    expect(resolveUnitConversion(null, 'kg', units)).toEqual({ ok: true, mode: 'identity' });
    expect(resolveUnitConversion('kg', 'kg', units)).toEqual({ ok: true, mode: 'identity' });
  });

  it('refuses unrelated or incomplete units instead of guessing', () => {
    const l: UnitRow = { id: 'l', baseUnitId: null, conversionFactorToBase: null };
    const noFactor: UnitRow = { id: 'x', baseUnitId: 'kg', conversionFactorToBase: null };
    const all = new Map([...units, ['l', l], ['x', noFactor]]);
    expect(resolveUnitConversion('l', 'kg', all)).toEqual({ ok: false });
    expect(resolveUnitConversion('x', 'kg', all)).toEqual({ ok: false });
    expect(resolveUnitConversion('g', null, all)).toEqual({ ok: false });
    expect(resolveUnitConversion('missing', 'kg', all)).toEqual({ ok: false });
  });

  it('keeps sub-minor prices: 0.4 minor per gram * 1000 g is 400 minor, not 0', () => {
    expect(lineCostMicro(toScaled('1000'), 400_000n)).toBe(400_000_000n);
  });

  it('prices from the average, flags negative stock, falls back to standard, else none', () => {
    const base = { stockAfter: 5, defaultCostMinor: 10 };
    expect(pickUnitCost({ ...base, inserted: false, averageMicro: 2_500_000n })).toEqual({
      basis: 'average',
      unitCostMicro: 2_500_000n,
    });
    expect(
      pickUnitCost({ ...base, stockAfter: -1, inserted: false, averageMicro: 2_500_000n }).basis
    ).toBe('average_negative_stock');
    expect(pickUnitCost({ ...base, inserted: true, averageMicro: 10_000_000n })).toEqual({
      basis: 'standard_fallback',
      unitCostMicro: 10_000_000n,
    });
    expect(pickUnitCost({ ...base, inserted: false, averageMicro: 0n }).basis).toBe(
      'standard_fallback'
    );
    expect(
      pickUnitCost({ stockAfter: 1, defaultCostMinor: 0, inserted: false, averageMicro: 0n })
    ).toEqual({ basis: 'none', unitCostMicro: null });
  });

  it('summarises with one rounding and NULL (never 0) for unknown cost', () => {
    expect(summarize([])).toEqual({ status: 'no_recipe', cogsMinor: null });
    expect(
      summarize([
        { basis: 'average', costMicro: 400_000n },
        { basis: 'average', costMicro: 400_000n },
      ])
    ).toEqual({ status: 'costed', cogsMinor: 1n });
    expect(summarize([{ basis: 'standard_fallback', costMicro: 5_000_000n }]).status).toBe(
      'estimated'
    );
    expect(
      summarize([
        { basis: 'average', costMicro: 5_000_000n },
        { basis: 'none', costMicro: null },
      ])
    ).toEqual({ status: 'ingredient_without_cost', cogsMinor: null });
    expect(summarize([{ basis: 'unit_mismatch', costMicro: null }]).cogsMinor).toBeNull();
  });
});
