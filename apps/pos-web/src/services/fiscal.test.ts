import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const postMock = vi.fn();
const getMock = vi.fn();

vi.mock('@/api/gatewayClient', () => ({
  gatewayClient: {
    post: (...args: unknown[]) => postMock(...args),
    get: (...args: unknown[]) => getMock(...args),
  },
}));

const { issueFiscalInvoice, getFiscalComplianceMode, __resetComplianceModeCacheForTests } =
  await import('./fiscal');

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

  describe('503 LockStateUnknown from the gateway (lock state unreadable right now)', () => {
    const input = {
      orderId: 'order-3',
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
      payments: [{ amountMinor: 10000, paymentType: 'Cash' as const }],
    };
    const unknown503 = (retryAfter: unknown = 5) =>
      Object.assign(new Error('503'), {
        response: { status: 503, data: { error: 'LockStateUnknown', retryAfter } },
      });
    const issued = { document: { id: 'doc-3', status: 'succeeded', invoice_number: 'INV-3' } };

    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('503, 503, 200: waits retryAfter between tries and the invoice is issued', async () => {
      postMock
        .mockRejectedValueOnce(unknown503())
        .mockRejectedValueOnce(unknown503())
        .mockResolvedValueOnce(issued);
      const promise = issueFiscalInvoice(input);
      await vi.advanceTimersByTimeAsync(0);
      expect(postMock).toHaveBeenCalledTimes(1); // second try only after 5 s
      await vi.advanceTimersByTimeAsync(4999);
      expect(postMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(postMock).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(5000);
      await expect(promise).resolves.toMatchObject({ id: 'doc-3', status: 'succeeded' });
      expect(postMock).toHaveBeenCalledTimes(3);
    });

    it('gives up after 3 retries (4 calls) and throws, so the till shows its error/blocked state', async () => {
      postMock.mockRejectedValue(unknown503());
      const promise = issueFiscalInvoice(input);
      const settled = expect(promise).rejects.toMatchObject({ response: { status: 503 } });
      await vi.advanceTimersByTimeAsync(5000 * 3);
      await settled;
      expect(postMock).toHaveBeenCalledTimes(4);
    });

    it('423 (a real lock) is final: one call, no waiting', async () => {
      postMock.mockRejectedValue(
        Object.assign(new Error('423'), { response: { status: 423, data: { error: 'Locked' } } })
      );
      await expect(issueFiscalInvoice(input)).rejects.toMatchObject({ response: { status: 423 } });
      expect(postMock).toHaveBeenCalledTimes(1);
    });

    it('a 503 that is not LockStateUnknown (gateway down) is not retried here', async () => {
      postMock.mockRejectedValue(
        Object.assign(new Error('503'), { response: { status: 503, data: { error: 'Other' } } })
      );
      await expect(issueFiscalInvoice(input)).rejects.toBeTruthy();
      expect(postMock).toHaveBeenCalledTimes(1);
    });

    it('a network error with no response (the request may have landed) is never repeated', async () => {
      postMock.mockRejectedValue(new Error('Network Error'));
      await expect(issueFiscalInvoice(input)).rejects.toThrow('Network Error');
      expect(postMock).toHaveBeenCalledTimes(1);
    });

    it('every try sends the very same input, and onRetry reports 1/3, 2/3, 3/3', async () => {
      postMock.mockRejectedValue(unknown503());
      const seen: Array<[number, number]> = [];
      const promise = issueFiscalInvoice(input, { onRetry: (r, m) => seen.push([r, m]) });
      const settled = expect(promise).rejects.toBeTruthy();
      await vi.advanceTimersByTimeAsync(15_000);
      await settled;
      expect(seen).toEqual([
        [1, 3],
        [2, 3],
        [3, 3],
      ]);
      for (const n of [1, 2, 3, 4]) {
        // No third argument: the request itself is never tied to the abort signal.
        expect(postMock).toHaveBeenNthCalledWith(n, '/fiscal/invoices', input);
      }
    });

    it('onResend fires after each wait, and an abort never touches a request already sent', async () => {
      const controller = new AbortController();
      let release!: () => void;
      postMock.mockRejectedValueOnce(unknown503()).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => resolve(issued);
          })
      );
      const resent = vi.fn();
      const promise = issueFiscalInvoice(input, { signal: controller.signal, onResend: resent });
      await vi.advanceTimersByTimeAsync(5000);
      expect(resent).toHaveBeenCalledTimes(1);
      expect(postMock).toHaveBeenCalledTimes(2);
      // The second request is on its way: aborting now must not cut it off or throw.
      controller.abort();
      release();
      await expect(promise).resolves.toMatchObject({ id: 'doc-3' });
    });

    it.each([
      ['0', 0, 1000],
      ['negative', -5, 1000],
      ['0.5', 0.5, 1000],
      ['2', 2, 2000],
      ['Infinity', Infinity, 5000],
      ['NaN', Number.NaN, 5000],
      ['a string', '7', 5000],
      ['null', null, 5000],
      ['missing', undefined, 5000],
    ])('retryAfter %s waits %i ms', async (_n, retryAfter, expectedMs) => {
      postMock.mockRejectedValueOnce(unknown503(retryAfter)).mockResolvedValueOnce(issued);
      const promise = issueFiscalInvoice(input);
      await vi.advanceTimersByTimeAsync(expectedMs - 1);
      expect(postMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(promise).resolves.toMatchObject({ id: 'doc-3' });
      expect(postMock).toHaveBeenCalledTimes(2);
    });

    it('aborting during the wait stops the retries at once', async () => {
      postMock.mockRejectedValue(unknown503());
      const controller = new AbortController();
      const promise = issueFiscalInvoice(input, { signal: controller.signal });
      const settled = expect(promise).rejects.toMatchObject({ name: 'AbortError' });
      await vi.advanceTimersByTimeAsync(1000);
      controller.abort();
      await settled;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(postMock).toHaveBeenCalledTimes(1);
    });

    it('an already aborted signal sends nothing', async () => {
      const controller = new AbortController();
      controller.abort();
      await expect(issueFiscalInvoice(input, { signal: controller.signal })).rejects.toMatchObject({
        name: 'AbortError',
      });
      expect(postMock).not.toHaveBeenCalled();
    });

    it('a nonsense retryAfter is clamped to 1-10 s', async () => {
      postMock.mockRejectedValueOnce(unknown503(9999)).mockResolvedValueOnce(issued);
      const promise = issueFiscalInvoice(input);
      await vi.advanceTimersByTimeAsync(9999);
      expect(postMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(promise).resolves.toMatchObject({ id: 'doc-3' });
    });
  });
});

describe('getFiscalComplianceMode', () => {
  beforeEach(() => {
    getMock.mockReset();
    __resetComplianceModeCacheForTests();
  });

  it("prefers the gateway's authoritative effectiveComplianceMode over the profile row", async () => {
    // fiscal-routes.ts sends both; `effectiveComplianceMode` is the field that also covers the
    // unconfigured case, so it wins whenever present.
    getMock.mockResolvedValueOnce({
      profiles: [{ active: 1, fiscal_compliance_mode: 'optional' }],
      effectiveComplianceMode: 'required',
    });

    expect(await getFiscalComplianceMode('t1', 'l1')).toBe('required');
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

  it('honours an explicit opt-down to "optional"', async () => {
    getMock.mockResolvedValueOnce({ profiles: [], effectiveComplianceMode: 'optional' });

    expect(await getFiscalComplianceMode('t1', 'l1')).toBe('optional');
  });

  it('fails CLOSED when no profile is configured, even on a gateway too old to send the field', async () => {
    // Regression guard for the client-side fail-open: an unconfigured location is not an
    // "optional" location, it is one nobody has set up yet.
    getMock.mockResolvedValueOnce({ profiles: [] });

    expect(await getFiscalComplianceMode('t1', 'l1')).toBe('required');
  });

  it('fails CLOSED when the lookup throws and this terminal has never had an answer', async () => {
    // "I could not reach the gateway" is not evidence that fiscalization is optional — and it is
    // exactly the condition under which fiscalization cannot happen.
    getMock.mockRejectedValueOnce(new Error('network error'));

    expect(await getFiscalComplianceMode('t1', 'l1')).toBe('required');
  });

  it('keeps the last confirmed mode when a re-read blips, so a hiccup never blocks the till', async () => {
    getMock.mockResolvedValueOnce({ profiles: [], effectiveComplianceMode: 'optional' });
    expect(await getFiscalComplianceMode('t1', 'l1')).toBe('optional');

    getMock.mockRejectedValueOnce(new Error('network error'));
    expect(await getFiscalComplianceMode('t1', 'l1')).toBe('optional');
  });

  it('scopes the last-known-good answer per location', async () => {
    getMock.mockResolvedValueOnce({ profiles: [], effectiveComplianceMode: 'optional' });
    await getFiscalComplianceMode('t1', 'l1');

    // A different location has never answered, so its unknown state fails closed on its own.
    getMock.mockRejectedValueOnce(new Error('network error'));
    expect(await getFiscalComplianceMode('t1', 'l2')).toBe('required');
  });

  it('never blocks checkout by throwing — a failed lookup always resolves to a mode', async () => {
    getMock.mockRejectedValueOnce(new Error('network error'));

    await expect(getFiscalComplianceMode('t1', 'l9')).resolves.toBeTruthy();
  });
});
