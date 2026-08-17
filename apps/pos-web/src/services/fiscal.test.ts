import { beforeEach, describe, expect, it, vi } from 'vitest'

const postMock = vi.fn()

vi.mock('@/api/gatewayClient', () => ({
  gatewayClient: {
    post: (...args: unknown[]) => postMock(...args),
  },
}))

const { issueFiscalInvoice } = await import('./fiscal')

describe('issueFiscalInvoice', () => {
  beforeEach(() => {
    postMock.mockReset()
  })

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
    })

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
    }

    const document = await issueFiscalInvoice(input)

    expect(postMock).toHaveBeenCalledWith('/fiscal/invoices', input)
    // Regression guard: make sure nothing divides minor units by 100 before sending.
    expect(postMock.mock.calls[0][1].totalAmountMinor).toBe(25000)
    expect(postMock.mock.calls[0][1].items[0].totalAmountMinor).toBe(25000)
    expect(postMock.mock.calls[0][1].payments[0].amountMinor).toBe(25000)

    expect(document.id).toBe('doc-1')
    expect(document.status).toBe('succeeded')
    expect(document.invoice_number).toBe('INV-1')
    expect(document.verification_url).toBe('https://suf.purs.gov.rs/v/?vl=abc')
  })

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
    })

    const document = await issueFiscalInvoice({
      orderId: 'order-2',
      totalAmountMinor: 10000,
      items: [
        { name: 'Cola', taxLabel: 'Đ', totalAmountMinor: 10000, unitPriceMinor: 10000, quantity: 1 },
      ],
      payments: [{ amountMinor: 10000, paymentType: 'Cash' }],
    })

    expect(document.status).toBe('pending')
    expect(document.invoice_number).toBeNull()
  })
})
