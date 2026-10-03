import { describe, expect, it } from 'vitest';
import {
  buildCardReference,
  cashBooking,
  nextShare,
  splitShares,
  toFiscalPayments,
} from './paymentMath';

describe('splitShares', () => {
  it('splitShares sums exactly', () => {
    expect(splitShares(10000, 3)).toEqual([3334, 3333, 3333]);
    expect(splitShares(10001, 4)).toEqual([2501, 2500, 2500, 2500]);
    expect(splitShares(2, 3)).toEqual([1, 1, 0]);
    for (const [r, n] of [
      [9999, 7],
      [1, 1],
      [123457, 10],
    ]) {
      const shares = splitShares(r, n);
      expect(shares).toHaveLength(n);
      expect(shares.reduce((a, b) => a + b, 0)).toBe(r);
    }
  });

  it('rejects a part count below one and non-integer input', () => {
    expect(() => splitShares(10000, 0)).toThrow(RangeError);
    expect(() => splitShares(10000, 2.5)).toThrow(RangeError);
    expect(() => splitShares(100.5, 2)).toThrow(RangeError);
    expect(() => splitShares(-1, 2)).toThrow(RangeError);
  });
});

describe('nextShare', () => {
  it('nextShare rebalances after a custom payment', () => {
    expect(nextShare(10000, 3)).toBe(3334);
    expect(nextShare(10000 - 5000, 2)).toBe(2500); // guest 1 paid 50,00 instead of 33,34
    expect(nextShare(1, 3)).toBe(1);
  });

  it('rounds the share up, never down, so the last guest never owes more than the others', () => {
    // 6666 / 2 = 3333 exactly; 6667 / 2 must round UP to 3334, not down to 3333.
    expect(nextShare(6667, 2)).toBe(3334);
    expect(nextShare(10001, 4)).toBe(2501);
  });

  it('never suggests more than what is left', () => {
    expect(nextShare(500, 1)).toBe(500);
    expect(nextShare(0, 3)).toBe(0);
  });
});

describe('cashBooking', () => {
  it('change is never booked', () => {
    expect(cashBooking(5000, 3334)).toEqual({ bookedMinor: 3334, changeMinor: 1666 });
    expect(cashBooking(2000, 3334)).toEqual({ bookedMinor: 2000, changeMinor: 0 });
    expect(cashBooking(3334, 3334)).toEqual({ bookedMinor: 3334, changeMinor: 0 });
  });
});

describe('toFiscalPayments', () => {
  it('maps mixed tenders to one fiscal payments list', () => {
    expect(
      toFiscalPayments([
        { methodType: 'cash', amountMinor: 200000 },
        { methodType: 'card', amountMinor: 150000 },
        { methodType: 'cash', amountMinor: 100 },
      ])
    ).toEqual([
      { paymentType: 'Cash', amountMinor: 200100 },
      { paymentType: 'Card', amountMinor: 150000 },
    ]);
    // A method nobody mapped is still refused rather than guessed.
    expect(() => toFiscalPayments([{ methodType: 'crypto', amountMinor: 1 }])).toThrow();
    expect(() => toFiscalPayments([{ methodType: 'toString', amountMinor: 1 }])).toThrow();
  });

  it('maps the tenders a QR bill can arrive with from the cloud', () => {
    expect(
      toFiscalPayments([
        { methodType: 'other', amountMinor: 50 },
        { methodType: 'online', amountMinor: 1000 },
        { methodType: 'bank_transfer', amountMinor: 2000 },
        { methodType: 'voucher', amountMinor: 3000 },
        { methodType: 'cash', amountMinor: 4000 },
      ])
    ).toEqual([
      { paymentType: 'Cash', amountMinor: 4000 },
      // ESIR: an online card payment is a card tender.
      { paymentType: 'Card', amountMinor: 1000 },
      { paymentType: 'Voucher', amountMinor: 3000 },
      { paymentType: 'WireTransfer', amountMinor: 2000 },
      { paymentType: 'Other', amountMinor: 50 },
    ]);
  });

  it('builds the closing tender list for an adopted online payment plus till cash', () => {
    // QR guest paid 600,00 online before the till took the bill; the till takes 1.260,00 cash.
    const payments = [
      { methodType: 'online', amountMinor: 60000 },
      { methodType: 'cash', amountMinor: 126000 },
    ];
    const tenders = toFiscalPayments(payments);
    expect(tenders).toEqual([
      { paymentType: 'Cash', amountMinor: 126000 },
      { paymentType: 'Card', amountMinor: 60000 },
    ]);
    // The gateway's fiscal guard requires the tenders to sum to the invoice total.
    expect(tenders.reduce((s, t) => s + t.amountMinor, 0)).toBe(186000);
  });

  it('orders Cash before Card whatever the capture order, and drops empty groups', () => {
    expect(
      toFiscalPayments([
        { methodType: 'card', amountMinor: 700 },
        { methodType: 'cash', amountMinor: 300 },
      ])
    ).toEqual([
      { paymentType: 'Cash', amountMinor: 300 },
      { paymentType: 'Card', amountMinor: 700 },
    ]);
    expect(toFiscalPayments([{ methodType: 'card', amountMinor: 1200 }])).toEqual([
      { paymentType: 'Card', amountMinor: 1200 },
    ]);
    expect(toFiscalPayments([{ methodType: 'cash', amountMinor: 0 }])).toEqual([]);
  });
});

describe('buildCardReference', () => {
  it('card reference drops malformed parts', () => {
    expect(buildCardReference({ last4: '1234', authCode: 'ab12cd' })).toBe(
      'kartica;last4=1234;auth=AB12CD'
    );
    expect(buildCardReference({ last4: '12a4' })).toBe('kartica');
  });

  it('keeps each valid part on its own and trims whitespace', () => {
    expect(buildCardReference({})).toBe('kartica');
    expect(buildCardReference({ last4: ' 9876 ' })).toBe('kartica;last4=9876');
    expect(buildCardReference({ authCode: 'x9' })).toBe('kartica;auth=X9');
    expect(buildCardReference({ last4: '12345', authCode: 'TOO-LONG!' })).toBe('kartica');
    expect(buildCardReference({ authCode: 'ABCDEFGHIJKLM' })).toBe('kartica'); // 13 chars
    expect(
      buildCardReference({ last4: '0001', authCode: 'ABCDEFGHIJKL' }).length
    ).toBeLessThanOrEqual(150);
  });
});
