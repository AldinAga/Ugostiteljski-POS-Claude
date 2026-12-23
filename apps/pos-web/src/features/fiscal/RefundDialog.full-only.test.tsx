import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const cloud = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const gateway = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: cloud }));
vi.mock('@/api/gatewayClient', () => ({ gatewayClient: gateway }));

import { RefundDialog } from './RefundDialog';
import { refundEligibility } from './fiscalFlow';
import type { FiscalDocumentListItem } from '@/services/fiscal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * PARTIAL REFUND IS NOT OFFERED (owner decision 2026-12-08, "full refund only"). The tests marked
 * PIN record what the till does today when a partial refund would be wanted: it offers none. They
 * are not a specification of a partial refund; if one is ever built they are meant to fail and be
 * replaced.
 */

function doc(overrides: Partial<FiscalDocumentListItem> = {}): FiscalDocumentListItem {
  return {
    id: 'doc-1',
    tenant_id: 't',
    location_id: 'loc-1',
    order_id: 'order-1',
    invoice_type: 'Normal',
    transaction_type: 'Sale',
    total_amount_minor: 12345,
    invoice_number: 'ABCD-1',
    verification_url: null,
    qr_code_base64: null,
    signature: null,
    tax_items: null,
    invoice_image_base64: null,
    sdc_date_time: '2026-12-08T10:00:00.000Z',
    referent_document_number: null,
    status: 'succeeded',
    attempt_count: 1,
    last_error: null,
    next_attempt_at: null,
    created_at: '2026-12-08T10:00:00.000Z',
    completed_at: '2026-12-08T10:00:01.000Z',
    refundedBy: null,
    ...overrides,
  };
}

describe('refundEligibility (full storno only)', () => {
  it.each([
    ['a succeeded Normal sale', doc(), { ok: true }],
    ['a succeeded Advance', doc({ invoice_type: 'Advance' }), { ok: true }],
  ])('%s may be stornoed', (_n, d, expected) => {
    expect(refundEligibility(d)).toEqual(expected);
  });

  it.each(['pending', 'failed_retryable', 'failed_terminal'] as const)(
    'a %s sale is not fiscalized: reason shown, no storno',
    (status) => {
      expect(refundEligibility(doc({ status }))).toEqual({
        ok: false,
        reason: 'Račun još nije fiskalizovan — storno nije moguć.',
      });
    }
  );

  it('PIN: once a storno exists the document is simply done, whatever amount it covered', () => {
    expect(refundEligibility(doc({ refundedBy: 'r-1' }))).toEqual({
      ok: false,
      reason: 'Račun je već storniran.',
    });
  });

  it('not-yet-fiscalized wins over refunded (the first reason is the one the cashier sees)', () => {
    expect(refundEligibility(doc({ status: 'pending', refundedBy: 'r-1' })).ok).toBe(false);
    expect(
      (refundEligibility(doc({ status: 'pending', refundedBy: 'r-1' })) as { reason: string })
        .reason
    ).toBe('Račun još nije fiskalizovan — storno nije moguć.');
  });

  it.each([
    ['a Refund', doc({ transaction_type: 'Refund' })],
    ['a Copy', doc({ invoice_type: 'Copy' })],
    ['a Refund of an Advance', doc({ transaction_type: 'Refund', invoice_type: 'Advance' })],
  ])('%s is not a document a storno applies to: no button, no explanation', (_n, d) => {
    expect(refundEligibility(d)).toEqual({ ok: false, reason: null });
  });
});

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  cloud.post.mockReset();
  gateway.get.mockReset();
  gateway.post.mockReset();
  // A threshold above the sale: no supervisor PIN field, so any input left would be an amount field.
  gateway.get.mockResolvedValue({
    profiles: [],
    effectiveComplianceMode: 'optional',
    stornoApprovalThresholdMinor: 99999999,
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function open(d: FiscalDocumentListItem) {
  await act(async () => {
    root.render(
      <RefundDialog
        document={d}
        mode="optional"
        currency="RSD"
        locationId="loc-1"
        employeeId="emp-1"
        warnPossiblyIssued={false}
        loadList={async () => null}
        onClose={() => {}}
      />
    );
  });
}
const button = (label: string) =>
  [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === label);

describe('RefundDialog offers a full storno only', () => {
  it('PIN: no amount, quantity or item input; the whole total is named in the confirmation', async () => {
    await open(doc());
    expect(host.querySelectorAll('input, select, textarea')).toHaveLength(0);
    expect(host.textContent).toContain('Storniraćete fiskalni račun br. ABCD-1');
    expect(host.textContent).toMatch(/123,45/); // 12345 minor units, the full amount
    expect(host.textContent?.toLowerCase()).not.toContain('delimičn');
  });

  it('PIN: Storniraj sends only the document id and the employee, never an amount', async () => {
    gateway.post.mockResolvedValue({ document: doc({ id: 'r-1', transaction_type: 'Refund' }) });
    await open(doc());
    await act(async () => button('Storniraj')!.click());

    expect(gateway.post).toHaveBeenCalledTimes(1);
    expect(gateway.post).toHaveBeenCalledWith('/fiscal/invoices/doc-1/refund', {
      employeeId: 'emp-1',
    });
  });

  it('an already stornoed document shows the reason and no Storniraj button', async () => {
    await open(doc({ refundedBy: 'r-1' }));
    expect(host.textContent).toContain('Račun je već storniran.');
    expect(button('Storniraj')).toBeUndefined();
    expect(gateway.post).not.toHaveBeenCalled();
  });

  it('an unfiscalized document shows the reason and sends nothing', async () => {
    await open(doc({ status: 'failed_terminal' }));
    expect(host.textContent).toContain('Račun još nije fiskalizovan');
    expect(button('Storniraj')).toBeUndefined();
    expect(gateway.post).not.toHaveBeenCalled();
  });
});
