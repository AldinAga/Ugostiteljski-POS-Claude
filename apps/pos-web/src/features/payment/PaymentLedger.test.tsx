import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { PaymentLedger } from './PaymentLedger';
import type { PaymentSummary } from './usePaymentSummary';

function payment(id: string, methodType: 'cash' | 'card', amountMinor: number, adopted: boolean) {
  return {
    id,
    orderId: 'order-1',
    methodType,
    status: 'captured' as const,
    amountMinor,
    tipMinor: 0,
    currency: 'RSD',
    reference: null,
    employeeId: null,
    cashSessionId: null,
    createdAt: '2026-10-01T12:00:00Z',
    synced: true,
    adopted,
  };
}

describe('PaymentLedger — payments adopted from a QR bill', () => {
  it('offers no void for a payment the guest made in the cloud, but keeps it for local ones', () => {
    const summary: PaymentSummary = {
      totalMinor: 100000,
      paidMinor: 50000,
      remainingMinor: 50000,
      closed: false,
      payments: [payment('cloud-1', 'card', 30000, true), payment('local-1', 'cash', 20000, false)],
    };

    const html = renderToStaticMarkup(
      <PaymentLedger
        summary={summary}
        currency="RSD"
        busy={false}
        canVoid
        onVoid={async () => true}
      />
    );

    expect(html.match(/>Storniraj</g)).toHaveLength(1);
    expect(html).toContain('QR uplata');
  });
});
