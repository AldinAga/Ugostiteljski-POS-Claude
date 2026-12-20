import { describe, expect, it } from 'vitest';
import {
  billRemaining,
  buildAllocations,
  claimAmount,
  localBalances,
  selectionTotal,
  stepParts,
  type ItemBalance,
} from './itemSplitMath';

const balance = (id: string, total: number, allocated = 0): ItemBalance => ({
  orderItemId: id,
  lineTotalMinor: total,
  allocatedMinor: allocated,
  remainingMinor: total - allocated,
});

describe('localBalances', () => {
  it('subtracts what is booked on each line and never goes negative', () => {
    const result = localBalances(
      [
        { orderItemId: 'a', lineTotalMinor: 1000 },
        { orderItemId: 'b', lineTotalMinor: 500 },
      ],
      [
        { orderItemId: 'a', amountMinor: 300 },
        { orderItemId: 'a', amountMinor: 200 },
        { orderItemId: 'b', amountMinor: 900 },
      ]
    );
    expect(result.map((r) => r.remainingMinor)).toEqual([500, 0]);
    expect(result[1].allocatedMinor).toBe(500);
  });
});

describe('stepParts', () => {
  it('goes from the whole line to 2 parts, not 3, and back', () => {
    const two = stepParts({ kind: 'all' }, 1);
    expect(two).toEqual({ kind: 'share', parts: 2, index: 0 });
    expect(stepParts(two, -1)).toEqual({ kind: 'all' });
    expect(stepParts({ kind: 'all' }, -1)).toEqual({ kind: 'all' });
  });

  it('stops at 20 parts', () => {
    expect(stepParts({ kind: 'share', parts: 20, index: 0 }, 1)).toEqual({
      kind: 'share',
      parts: 20,
      index: 0,
    });
  });
});

describe('claimAmount', () => {
  it('takes the whole remainder for "all"', () => {
    expect(claimAmount(balance('a', 1000, 250), { kind: 'all' })).toBe(750);
  });

  it('splits what is still owed, first shares absorb the odd para', () => {
    const b = balance('a', 10000);
    const parts = [0, 1, 2].map((index) => claimAmount(b, { kind: 'share', parts: 3, index }));
    expect(parts).toEqual([3334, 3333, 3333]);
    expect(parts.reduce((s, n) => s + n, 0)).toBe(10000);
  });

  it('shares only the remainder after a partial payment', () => {
    const b = balance('a', 10000, 4000);
    expect(claimAmount(b, { kind: 'share', parts: 2, index: 0 })).toBe(3000);
  });

  it('clamps an out-of-range share index instead of returning nothing', () => {
    expect(claimAmount(balance('a', 900), { kind: 'share', parts: 3, index: 9 })).toBe(300);
  });
});

describe('buildAllocations / selectionTotal', () => {
  const balances = [balance('a', 1200), balance('b', 800, 800), balance('c', 500)];

  it('keeps only selected lines that still owe something', () => {
    const selection = { a: { kind: 'all' }, b: { kind: 'all' } } as const;
    expect(buildAllocations(balances, selection)).toEqual([
      { orderItemId: 'a', amountMinor: 1200 },
    ]);
  });

  it('adds up to the exact sum of the allocations', () => {
    const selection = {
      a: { kind: 'share', parts: 3, index: 1 },
      c: { kind: 'all' },
    } as const;
    expect(selectionTotal(balances, selection)).toBe(400 + 500);
  });

  it('is zero for an empty selection, and billRemaining is the rest of the bill', () => {
    expect(selectionTotal(balances, {})).toBe(0);
    expect(billRemaining(balances)).toBe(1700);
  });
});
