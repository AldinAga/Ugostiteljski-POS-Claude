import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveFiscalUiOutcome, resolveFiscalUiOutcomeForError } from './fiscalComplianceUi';
import type { FiscalDocument } from './fiscal';

const postMock = vi.fn();
const getMock = vi.fn();

vi.mock('@/api/gatewayClient', () => ({
  gatewayClient: {
    post: (...args: unknown[]) => postMock(...args),
    get: (...args: unknown[]) => getMock(...args),
  },
}));

const {
  listFiscalDocuments,
  listRecentFiscalDocuments,
  refundFiscalInvoice,
  copyFiscalInvoice,
  issueAdvance,
} = await import('./fiscal');

function doc(overrides: Partial<FiscalDocument> = {}): FiscalDocument {
  return {
    id: 'doc-1',
    tenant_id: 't1',
    location_id: 'l1',
    order_id: 'order-1',
    invoice_type: 'Normal',
    transaction_type: 'Sale',
    total_amount_minor: 1000,
    invoice_number: null,
    verification_url: null,
    qr_code_base64: null,
    signature: null,
    tax_items: null,
    invoice_image_base64: null,
    sdc_date_time: null,
    referent_document_number: null,
    status: 'pending',
    attempt_count: 1,
    last_error: null,
    next_attempt_at: null,
    created_at: '2026-12-08T10:00:00.000Z',
    completed_at: null,
    ...overrides,
  };
}

describe('till flow calls (contract: spec 2026-12-08 section 3)', () => {
  beforeEach(() => {
    postMock.mockReset();
    getMock.mockReset();
  });

  it('listFiscalDocuments asks for the order and unwraps { documents }', async () => {
    getMock.mockResolvedValueOnce({ documents: [{ id: 'd1', refundedBy: null }] });
    const docs = await listFiscalDocuments('order-1');
    expect(getMock).toHaveBeenCalledWith('/fiscal/invoices', { params: { orderId: 'order-1' } });
    expect(docs).toEqual([{ id: 'd1', refundedBy: null }]);
  });

  it('listRecentFiscalDocuments asks for a bounded list and sends no location ids', async () => {
    getMock.mockResolvedValueOnce({ documents: [] });
    await listRecentFiscalDocuments();
    expect(getMock).toHaveBeenCalledWith('/fiscal/invoices', { params: { limit: 50 } });
  });

  it('refund and copy post to the document id and send no client-built amounts', async () => {
    postMock.mockResolvedValue({ document: { id: 'r1' } });
    await expect(refundFiscalInvoice('doc 1', 'emp-1')).resolves.toEqual({ id: 'r1' });
    expect(postMock).toHaveBeenLastCalledWith('/fiscal/invoices/doc%201/refund', {
      employeeId: 'emp-1',
    });
    await copyFiscalInvoice('doc-1', 'emp-1');
    expect(postMock).toHaveBeenLastCalledWith('/fiscal/invoices/doc-1/copy', {
      employeeId: 'emp-1',
    });
  });

  it('issueAdvance sends an Advance Sale under a fresh id, never the bill order id', async () => {
    postMock.mockResolvedValueOnce({ document: { id: 'a1' } });
    const { document, advanceKey } = await issueAdvance({
      tenantId: 't',
      locationId: 'l',
      amountMinor: 50000,
      paymentType: 'Cash',
      taxLabel: 'Đ',
      cashier: 'e1',
    });
    expect(document).toEqual({ id: 'a1' });
    expect(advanceKey).toMatch(/^[0-9a-f-]{36}$/);
    const [url, body] = postMock.mock.calls[0];
    expect(url).toBe('/fiscal/invoices');
    expect(body).toMatchObject({
      orderId: advanceKey,
      invoiceType: 'Advance',
      transactionType: 'Sale',
      totalAmountMinor: 50000,
      items: [{ name: 'Avans', totalAmountMinor: 50000, unitPriceMinor: 50000, quantity: 1 }],
      payments: [{ amountMinor: 50000, paymentType: 'Cash' }],
    });
  });

  it('issueAdvance refuses a non-positive or fractional amount before any call', async () => {
    for (const amountMinor of [0, -5, 10.5]) {
      await expect(
        issueAdvance({ amountMinor, paymentType: 'Cash', taxLabel: 'Đ' })
      ).rejects.toThrow();
    }
    expect(postMock).not.toHaveBeenCalled();
  });
});

describe('till flow outcomes: wording follows the action, kinds stay honest', () => {
  it('sale wording is unchanged when no action is given', () => {
    expect(resolveFiscalUiOutcome('optional', doc()).message).toBe(
      'Fiskalni račun će biti izdat naknadno.'
    );
  });

  it.each([
    ['refund', 'Storno račun izdat.'],
    ['copy', 'Kopija izdata.'],
    ['advance', 'Avansni račun izdat.'],
  ] as const)('%s succeeded -> success', (action, message) => {
    expect(
      resolveFiscalUiOutcome(
        'optional',
        doc({ status: 'succeeded', invoice_number: 'N-1' }),
        action
      )
    ).toMatchObject({ kind: 'success', message, invoiceNumber: 'N-1' });
  });

  it.each([
    ['refund', 'Storno će biti izdat naknadno. Ne storniraj ponovo.'],
    ['copy', 'Kopija će biti izdata naknadno.'],
    ['advance', 'Avans će biti fiskalizovan naknadno.'],
  ] as const)('%s pending/failed_retryable -> retry-later', (action, message) => {
    for (const status of ['pending', 'failed_retryable'] as const) {
      expect(resolveFiscalUiOutcome('optional', doc({ status }), action)).toMatchObject({
        kind: 'retry-later',
        message,
        blocked: false,
      });
    }
  });

  it.each([
    ['refund', 'Storno nije izdat. Obavestite supervizora.'],
    ['copy', 'Kopija nije izdata.'],
    ['advance', 'Avansni račun nije izdat.'],
  ] as const)('%s failed_terminal -> not-issued', (action, message) => {
    expect(
      resolveFiscalUiOutcome('optional', doc({ status: 'failed_terminal' }), action)
    ).toMatchObject({ kind: 'not-issued', message, blocked: false });
  });

  it.each([
    ['refund', 'Ne znamo da li je storno izdat'],
    ['copy', 'Ne znamo da li je kopija izdata'],
    ['advance', 'Ne znamo da li je avansni račun izdat'],
  ] as const)('%s gateway call threw -> unknown, never "done"', (action, start) => {
    const outcome = resolveFiscalUiOutcomeForError('optional', action);
    expect(outcome.kind).toBe('unknown');
    expect(outcome.message.startsWith(start)).toBe(true);
    expect(outcome.message).toContain('Proverite listu računa');
  });

  it('refund and copy are never blocked in required mode: they are not part of closing a sale', () => {
    for (const action of ['refund', 'copy'] as const) {
      expect(
        resolveFiscalUiOutcome('required', doc({ status: 'failed_terminal' }), action).kind
      ).toBe('not-issued');
      expect(resolveFiscalUiOutcomeForError('required', action).kind).toBe('unknown');
    }
  });

  it('a call that threw is unknown in EVERY mode for refund, copy and advance, with no sale wording', () => {
    for (const mode of ['required', 'optional', 'disabled'] as const) {
      for (const action of ['refund', 'copy', 'advance'] as const) {
        const outcome = resolveFiscalUiOutcomeForError(mode, action);
        expect(outcome.kind).toBe('unknown');
        expect(outcome.message).not.toContain('Uplata je evidentirana');
      }
    }
    expect(resolveFiscalUiOutcomeForError('required', 'sale').kind).toBe('blocked');
  });

  it('advance in required mode keeps the blocked state for a terminal document (no receipt-less advance)', () => {
    expect(
      resolveFiscalUiOutcome('required', doc({ status: 'failed_terminal' }), 'advance').kind
    ).toBe('blocked');
    expect(
      resolveFiscalUiOutcome('required', doc({ status: 'failed_terminal' }), 'advance').message
    ).not.toContain('Uplata je evidentirana');
  });
});
