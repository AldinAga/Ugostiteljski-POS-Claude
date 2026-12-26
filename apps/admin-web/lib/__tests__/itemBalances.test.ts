import { describe, expect, it } from 'vitest';
import { isOrderId, isRetryable, mergeItemBalances, receiptErrorMessage } from '../itemBalances';

const order = {
  id: 'o1',
  items: [
    { id: 'a', productName: 'Pivo', variantName: '0,5 l', quantity: 2 },
    { id: 'b', productName: 'Kafa', variantName: null, quantity: 1 },
    { id: 'c', productName: 'Sok', quantity: 3 },
  ],
};

describe('mergeItemBalances', () => {
  it('joins on orderItemId === item.id and names the variant', () => {
    const lines = mergeItemBalances(order, [
      { orderItemId: 'a', lineTotalMinor: 60000, allocatedMinor: 20000, remainingMinor: 40000 },
      { orderItemId: 'b', lineTotalMinor: 30000, allocatedMinor: 30000, remainingMinor: 0 },
    ]);
    expect(lines[0]).toMatchObject({
      name: 'Pivo (0,5 l)',
      paidMinor: 20000,
      remainingMinor: 40000,
      paid: false,
    });
    expect(lines[1]).toMatchObject({
      name: 'Kafa',
      paidMinor: 30000,
      remainingMinor: 0,
      paid: true,
    });
  });

  it('a line with no balance is unknown (null), never 0 and never paid', () => {
    const [c] = mergeItemBalances(order, []).slice(2);
    expect(c).toMatchObject({ paidMinor: null, remainingMinor: null, paid: false });
  });

  it('a non-integer balance is unknown, not rounded', () => {
    const [a] = mergeItemBalances(order, [
      { orderItemId: 'a', lineTotalMinor: 1, allocatedMinor: 0.5, remainingMinor: 0 },
    ]);
    expect(a).toMatchObject({ paidMinor: null, remainingMinor: null, paid: false });
  });

  it('paid only when remainingMinor is exactly 0', () => {
    const [a] = mergeItemBalances(order, [
      { orderItemId: 'a', lineTotalMinor: 100, allocatedMinor: 100, remainingMinor: 1 },
    ]);
    expect(a.paid).toBe(false);
  });

  it('an order without items gives no lines', () => {
    expect(mergeItemBalances({ id: 'x' }, [])).toEqual([]);
  });
});

describe('helpers', () => {
  it('maps statuses to Serbian messages and retryability', () => {
    expect(receiptErrorMessage(404)).toBe('Račun nije pronađen.');
    expect(receiptErrorMessage(403)).toBe('Nemate dozvolu za pregled računa.');
    expect(receiptErrorMessage(undefined)).toMatch(/Proverite vezu/);
    expect(isRetryable(404)).toBe(false);
    expect(isRetryable(403)).toBe(false);
    expect(isRetryable(500)).toBe(true);
    expect(isRetryable(undefined)).toBe(true);
  });
  it('accepts only uuids', () => {
    expect(isOrderId(' 123e4567-e89b-12d3-a456-426614174000 ')).toBe(true);
    expect(isOrderId('123')).toBe(false);
  });
});
