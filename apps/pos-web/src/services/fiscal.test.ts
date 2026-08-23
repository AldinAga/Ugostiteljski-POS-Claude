import { beforeEach, describe, expect, it, vi } from 'vitest';

const postMock = vi.fn();
const getMock = vi.fn();

vi.mock('@/api/gatewayClient', () => ({
  gatewayClient: {
    post: (...args: unknown[]) => postMock(...args),
    get: (...args: unknown[]) => getMock(...args),
  },
}));

const { issueFiscalInvoice, getFiscalComplianceMode } = await import('./fiscal');

describe('issueFiscalInvoice', () => {
  beforeEach(() => {
    postMock.mockReset();
    getMock.mockReset();
  });

  it('posts the payload to /fiscal/invoices with money kept in minor units (no client-side division)', async () => {
    postMock.mockResolvedValueOnce({
      document: {
        id: 'doc-1',
        tenant_id: 'tenant-1',
        location_id: 'loc-1',
        order_id: 'order-1',
        invoice_type: 'Normal',
        transaction_type: 'Sale',
        total_amount_minor: 25000,
        invoice_number: 'INV-1',
        verification_url: 'https://suf.purs.gov.rs/v/?vl=abc',
        qr_code_base64: 'base64qr',
        signature: null,
        tax_items: null,
        invoice_image_base64: null,
        sdc_date_time: null,
        referent_document_number: null,
        status: 'succeeded',
        attempt_count: 1,
        last_error: null,
        next_attempt_at: null,
        created_at: '2026-08-17T10:00:00.000Z',
        completed_at: '2026-08-17T10:00:01.000Z',
      },
    });

    const input = {
      tenantId: 'tenant-1',
      locationId: 'loc-1',
      orderId: 'order-1',
      totalAmountMinor: 25000,
      items: [
        {
          name: 'Espresso',
          taxLabel: 'Đ',
          totalAmountMinor: 25000,
          unitPriceMinor: 25000,
          quantity: 1,
        },
      ],
      payments: [{ amountMinor: 25000, paymentType: 'Cash' as const }],
    };

    const document = await issueFiscalInvoice(input);

    expect(postMock).toHaveBeenCalledWith('/fiscal/invoices', input);
    // Regression guard: make sure nothing divides minor units by 100 before sending.
    expect(postMock.mock.calls[0][1].totalAmountMinor).toBe(25000);
    expect(postMock.mock.calls[0][1].items[0].totalAmountMinor).toBe(25000);
    expect(postMock.mock.calls[0][1].payments[0].amountMinor).toBe(25000);

    expect(document.id).toBe('doc-1');
    expect(document.status).toBe('succeeded');
    expect(document.invoice_number).toBe('INV-1');
    expect(document.verification_url).toBe('https://suf.purs.gov.rs/v/?vl=abc');
  });

  it('returns the document even when the gateway responds 202 (pending, will retry)', async () => {
    postMock.mockResolvedValueOnce({
      document: {
        id: 'doc-2',
        tenant_id: 'tenant-1',
        location_id: 'loc-1',
        order_id: 'order-2',
        invoice_type: 'Normal',
        transaction_type: 'Sale',
        total_amount_minor: 10000,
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
        created_at: '2026-08-17T10:00:00.000Z',
        completed_at: null,
      },
    });

    const document = await issueFiscalInvoice({
      orderId: 'order-2',
      totalAmountMinor: 10000,
      items: [
        {
          name: 'Cola',
          taxLabel: 'Đ',
          totalAmountMinor: 10000,
          unitPriceMinor: 10000,
          quantity: 1,
        },
      ],
      payments: [{ amountMinor: 10000, paymentType: 'Cash' }],
    });

    expect(document.status).toBe('pending');
    expect(document.invoice_number).toBeNull();
  });
});

describe('getFiscalComplianceMode', () => {
  beforeEach(() => {
    getMock.mockReset();
  });

  it("returns the active profile's fiscal_compliance_mode", async () => {
    getMock.mockResolvedValueOnce({
      profiles: [
        {
          id: 'profile-1',
          tenant_id: 't1',
          location_id: 'l1',
          provider: 'http',
          base_url: 'http://127.0.0.1:9000',
          api_key_ref: 'FISCAL_PROFILE_profile-1_API_KEY',
          pfr_type: 'LPFR',
          business_name: 'Test Bar',
          tin: '123',
          active: 1,
          fiscal_compliance_mode: 'required',
          created_at: '',
          updated_at: '',
        },
      ],
    });

    const mode = await getFiscalComplianceMode('t1', 'l1');

    expect(mode).toBe('required');
    expect(getMock).toHaveBeenCalledWith('/fiscal/profiles', {
      params: { tenantId: 't1', locationId: 'l1' },
    });
  });

  it('defaults to "optional" when no profile is configured', async () => {
    getMock.mockResolvedValueOnce({ profiles: [] });

    const mode = await getFiscalComplianceMode('t1', 'l1');

    expect(mode).toBe('optional');
  });

  it('defaults to "optional" when the lookup itself fails (must never block checkout)', async () => {
    getMock.mockRejectedValueOnce(new Error('network error'));

    const mode = await getFiscalComplianceMode('t1', 'l1');

    expect(mode).toBe('optional');
  });
});
