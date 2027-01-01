import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const cloud = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const gateway = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: cloud }));
vi.mock('@/api/gatewayClient', () => ({ gatewayClient: gateway }));

import { RecentReceipts } from './RecentReceipts';
import { useUnfiscalizedStore } from '@/stores/unfiscalized';
import { useLicenceLockStore } from '@/stores/licenceLock';
import { parseAmountMinor } from './AdvanceDialog';
import { __resetComplianceModeCacheForTests } from '@/services/fiscal';
import type { FiscalDocumentListItem } from '@/services/fiscal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ALL = ['pos.payments.refund', 'pos.fiscal.copy', 'pos.fiscal.advance'];

function doc(overrides: Partial<FiscalDocumentListItem> = {}): FiscalDocumentListItem {
  return {
    id: 'doc-1',
    tenant_id: 't',
    location_id: 'loc-1',
    order_id: 'order-1',
    invoice_type: 'Normal',
    transaction_type: 'Sale',
    total_amount_minor: 12000,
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

let host: HTMLDivElement;
let root: Root;

async function mount(permissions: string[] | undefined) {
  await act(async () => {
    root.render(
      <RecentReceipts
        locationId="loc-1"
        currency="RSD"
        employeeId="emp-1"
        permissions={permissions}
      />
    );
  });
}

function button(label: string | RegExp): HTMLButtonElement | undefined {
  return [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
    typeof label === 'string' ? b.textContent === label : label.test(b.textContent ?? '')
  );
}

async function click(label: string | RegExp) {
  const b = button(label);
  if (!b) throw new Error(`No button ${label} in: ${host.textContent}`);
  await act(async () => {
    b.click();
  });
}

/** A gateway call the test settles by hand, to observe the in-flight state. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  cloud.get.mockReset();
  cloud.post.mockReset();
  gateway.get.mockReset();
  gateway.post.mockReset();
  __resetComplianceModeCacheForTests();
  gateway.get.mockImplementation(async (url: string) => {
    if (url === '/fiscal/profiles') return { profiles: [], effectiveComplianceMode: 'optional' };
    return { documents: [doc()] };
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('recent receipts list', () => {
  it('offers only storno from the restricted list while suspended', async () => {
    gateway.get.mockImplementation(async (url: string) => {
      if (url === '/fiscal/profiles') return { profiles: [], effectiveComplianceMode: 'optional' };
      if (url === '/fiscal/storno-candidates') return { documents: [doc()] };
      throw {
        response: {
          status: 423,
          data: { error: 'Locked', reasonCode: 'ENTITLEMENT_SUSPENDED' },
        },
      };
    });
    await mount(ALL);
    expect(button('Storno')).toBeDefined();
    expect(button('Kopija')).toBeUndefined();
    expect(button('Novi avans')).toBeUndefined();
  });

  it.each([
    [true, 'Proverite u PFR-u da li je račun izdat'],
    [false, 'nije izdat'],
    [undefined, 'nije izdat'],
  ])('a gave-up receipt with needsPfrCheck=%s reads "%s"', async (needsPfrCheck, text) => {
    gateway.get.mockImplementation(async (url: string) =>
      url === '/fiscal/profiles'
        ? { profiles: [], effectiveComplianceMode: 'optional' }
        : { documents: [doc({ status: 'failed_terminal', needsPfrCheck })] }
    );
    await mount(ALL);
    const row = host.querySelector('.fiscal-doc-row')!.textContent!;
    expect(row).toContain(text);
    // The check wording replaces "nije izdat", it does not sit beside it.
    if (needsPfrCheck) expect(row).not.toContain('nije izdat');
  });

  it('reads the location list (bounded) and shows number, amount and the storniran marker', async () => {
    gateway.get.mockImplementation(async (url: string) =>
      url === '/fiscal/profiles'
        ? { profiles: [], effectiveComplianceMode: 'optional' }
        : { documents: [doc({ refundedBy: 'r1' }), doc({ id: 'doc-2', invoice_number: 'ABCD-2' })] }
    );
    await mount(ALL);
    expect(gateway.get).toHaveBeenCalledWith('/fiscal/invoices', { params: { limit: 50 } });
    expect(host.textContent).toContain('ABCD-1');
    expect(host.textContent).toContain('ABCD-2');
    expect(host.textContent).toContain('storniran');
    expect(host.textContent).toMatch(/120,00/);
  });

  it('an empty answer is an honest empty state, not an error', async () => {
    gateway.get.mockImplementation(async (url: string) =>
      url === '/fiscal/profiles'
        ? { profiles: [], effectiveComplianceMode: 'optional' }
        : { documents: [] }
    );
    await mount(ALL);
    expect(host.textContent).toContain('Nema nedavnih fiskalnih računa.');
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('lists advances from the same read, under their own heading, and offers Storno for a succeeded one', async () => {
    gateway.get.mockImplementation(async (url: string) =>
      url === '/fiscal/profiles'
        ? { profiles: [], effectiveComplianceMode: 'optional' }
        : { documents: [doc({ id: 'adv-1', invoice_type: 'Advance', invoice_number: 'AV-1' })] }
    );
    await mount(ALL);
    expect(host.textContent).toContain('Avansi');
    expect(host.textContent).toContain('Avans — AV-1');
    expect(button('Storno')).toBeDefined();
  });
});

describe('permission gating', () => {
  it('shows Kopija, Storno and Novi avans with all three permissions', async () => {
    await mount(ALL);
    expect(button('Kopija')).toBeDefined();
    expect(button('Storno')).toBeDefined();
    expect(button('Novi avans')).toBeDefined();
  });

  it('shows no action buttons without the permissions (or with no permission list at all)', async () => {
    for (const permissions of [[], undefined, ['orders.read']]) {
      await mount(permissions);
      expect(button('Kopija')).toBeUndefined();
      expect(button('Storno')).toBeUndefined();
      expect(button('Novi avans')).toBeUndefined();
    }
  });

  it('each button follows its own key', async () => {
    await mount(['pos.fiscal.copy']);
    expect(button('Kopija')).toBeDefined();
    expect(button('Storno')).toBeUndefined();
    expect(button('Novi avans')).toBeUndefined();
    await mount(['pos.payments.refund']);
    expect(button('Kopija')).toBeUndefined();
    expect(button('Storno')).toBeDefined();
  });
});

describe('refund eligibility', () => {
  it('an already refunded document has no Storno button, only the reason', async () => {
    gateway.get.mockImplementation(async (url: string) =>
      url === '/fiscal/profiles'
        ? { profiles: [], effectiveComplianceMode: 'optional' }
        : { documents: [doc({ refundedBy: 'refund-1' })] }
    );
    await mount(ALL);
    expect(button('Storno')).toBeUndefined();
    expect(host.textContent).toContain('Račun je već storniran.');
  });

  it('a pending document cannot be stornoed and says why, without an error', async () => {
    gateway.get.mockImplementation(async (url: string) =>
      url === '/fiscal/profiles'
        ? { profiles: [], effectiveComplianceMode: 'optional' }
        : { documents: [doc({ status: 'pending', invoice_number: null })] }
    );
    await mount(ALL);
    expect(button('Storno')).toBeUndefined();
    expect(host.textContent).toContain('Račun još nije fiskalizovan — storno nije moguć.');
    expect(host.textContent).toContain('Original još nije fiskalizovan.');
  });

  it('Copy documents and Refund-side Normal documents get no Storno', async () => {
    gateway.get.mockImplementation(async (url: string) =>
      url === '/fiscal/profiles'
        ? { profiles: [], effectiveComplianceMode: 'optional' }
        : {
            documents: [
              doc({ id: 'c', invoice_type: 'Copy' }),
              doc({ id: 'r', transaction_type: 'Refund' }),
            ],
          }
    );
    await mount(ALL);
    expect(button('Storno')).toBeUndefined();
  });

  it('a gateway that cannot be asked is not shown as an empty list', async () => {
    gateway.get.mockImplementation(async (url: string) => {
      if (url === '/fiscal/profiles') return { profiles: [], effectiveComplianceMode: 'optional' };
      throw new Error('network');
    });
    await mount(ALL);
    expect(host.textContent).toContain('Ne znamo stanje računa');
    expect(host.textContent).not.toContain('Nema fiskalnih računa.');
  });

  it.each([
    [
      'a gateway 423',
      423,
      { error: 'Locked', reasonCode: 'ENTITLEMENT_SUSPENDED' },
      'pretplata je suspendovana',
    ],
    ['a cloud 402', 402, { code: 'subscription_expired' }, 'Licenca je istekla'],
  ])('%s is told as the licence, not as a lost connection', async (_n, status, data, text) => {
    gateway.get.mockImplementation(async (url: string) => {
      if (url === '/fiscal/profiles') return { profiles: [], effectiveComplianceMode: 'optional' };
      throw Object.assign(new Error(String(status)), {
        isAxiosError: true,
        response: { status, data },
      });
    });
    await mount(ALL);
    expect(host.textContent).toContain(text);
    expect(host.textContent).toContain('Spisak računa trenutno nije dostupan');
    expect(host.textContent).not.toContain('veza sa fiskalnim servisom');
  });
});

/**
 * Owner's decision: a restaurant whose licence expired or was suspended may still storno a wrong
 * fiscal receipt. The lock closes new sales and new items, not the correction of one already
 * issued, so the storno button must not follow the lock.
 */
describe('storno under a licence lock', () => {
  const failure = (status: number, data: unknown) =>
    Object.assign(new Error(String(status)), { isAxiosError: true, response: { status, data } });
  const GATEWAY_LOCK = failure(423, { error: 'Locked', reasonCode: 'ENTITLEMENT_SUSPENDED' });
  const CLOUD_LOCK = failure(402, { code: 'subscription_expired' });

  afterEach(() => useLicenceLockStore.getState().clear());

  it.each([
    ['a gateway lock (423)', GATEWAY_LOCK, 'gateway'],
    ['a cloud lock (402)', CLOUD_LOCK, 'cloud'],
  ])('keeps the Storno button with %s', async (_n, error, source) => {
    useLicenceLockStore.getState().report(error);
    expect(useLicenceLockStore.getState()[source as 'gateway' | 'cloud']).not.toBeNull();
    await mount(ALL);
    expect(button('Storno')).toBeDefined();
  });

  it('still sends the storno while the gateway lock is on', async () => {
    useLicenceLockStore.getState().report(GATEWAY_LOCK);
    gateway.post.mockResolvedValue({ document: doc({ id: 'r1', invoice_number: 'ST-1' }) });
    await mount(ALL);
    await click('Storno');
    await click('Storniraj');
    expect(gateway.post).toHaveBeenCalledWith('/fiscal/invoices/doc-1/refund', {
      employeeId: 'emp-1',
    });
    expect(host.querySelector('[data-outcome="success"]')?.textContent).toContain('ST-1');
  });

  it('a storno the gateway still refuses under the lock says the licence reason, not the label', async () => {
    gateway.post.mockRejectedValue(GATEWAY_LOCK);
    await mount(ALL);
    await click('Storno');
    await click('Storniraj');
    expect(host.textContent).toContain('pretplata je suspendovana');
    expect(host.textContent).not.toContain('Locked');
  });
});

describe('Refund dialog', () => {
  async function openRefund() {
    await mount(ALL);
    await click('Storno');
  }

  it('asks for confirmation naming the document before anything is sent', async () => {
    await openRefund();
    expect(host.textContent).toContain('Storniraćete fiskalni račun br. ABCD-1');
    expect(host.textContent).toContain('Ova radnja se ne može poništiti.');
    expect(gateway.post).not.toHaveBeenCalled();
  });

  it('single-flight: two taps while in flight send one storno', async () => {
    const pending = deferred<{ document: FiscalDocumentListItem }>();
    gateway.post.mockReturnValue(pending.promise);
    await openRefund();
    await act(async () => {
      button('Storniraj')!.click();
      button('Storniraj')!.click();
    });
    expect(gateway.post).toHaveBeenCalledTimes(1);
    expect(gateway.post).toHaveBeenCalledWith('/fiscal/invoices/doc-1/refund', {
      employeeId: 'emp-1',
    });
    expect(host.textContent).toContain('Fiskalizacija storna…');
    await act(async () => pending.resolve({ document: doc({ id: 'r1' }) }));
    expect(host.textContent).toContain('Storno račun izdat.');
  });

  it('success -> success notice, then an explicit cash-out step that posts a refund movement', async () => {
    gateway.post.mockResolvedValue({
      document: doc({
        id: 'r1',
        invoice_number: 'ST-1',
        payments: [{ paymentType: 'Cash', amountMinor: 12000 }],
      }),
    });
    cloud.get.mockResolvedValue({ items: [{ id: 'shift-1', status: 'open' }] });
    cloud.post.mockResolvedValue({});
    await openRefund();
    await click('Storniraj');
    expect(host.querySelector('[data-outcome="success"]')?.textContent).toContain('ST-1');
    // The fiscal storno has NOT moved money by itself.
    expect(cloud.post).not.toHaveBeenCalled();
    await click('Isplati gotovinu iz kase');
    expect(cloud.post).toHaveBeenCalledWith('/payments/cash-sessions/shift-1/movements', {
      type: 'refund',
      amountMinor: 12000,
      employeeId: 'emp-1',
      note: 'Storno računa ST-1 [r1]',
      idempotencyKey: 'fiscal-refund-cashout:r1',
    });
    expect(host.textContent).toContain('Povraćaj novca evidentiran.');
  });

  it('a failed cash-out says so and never claims the money moved', async () => {
    gateway.post.mockResolvedValue({
      document: doc({ id: 'r1', payments: [{ paymentType: 'Cash', amountMinor: 12000 }] }),
    });
    cloud.get.mockResolvedValue({ items: [{ id: 'shift-1', status: 'open' }] });
    cloud.post.mockRejectedValue(new Error('boom'));
    await openRefund();
    await click('Storniraj');
    await click('Isplati gotovinu iz kase');
    expect(host.textContent).toContain('Povraćaj novca nije evidentiran');
    expect(host.textContent).not.toContain('Povraćaj novca evidentiran.');
  });

  it('202/pending -> retry-later, no cash-out offered, no second storno', async () => {
    gateway.post.mockResolvedValue({ document: doc({ id: 'r1', status: 'pending' }) });
    await openRefund();
    await click('Storniraj');
    expect(host.querySelector('[data-outcome="retry-later"]')?.textContent).toContain(
      'Ne storniraj ponovo.'
    );
    expect(button('Isplati gotovinu iz kase')).toBeUndefined();
    expect(button('Storniraj')).toBeUndefined();
  });

  it('terminal failure -> not-issued, supervisor message, no cash-out', async () => {
    gateway.post.mockResolvedValue({ document: doc({ id: 'r1', status: 'failed_terminal' }) });
    await openRefund();
    await click('Storniraj');
    expect(host.querySelector('[data-outcome="not-issued"]')?.textContent).toContain(
      'Obavestite supervizora.'
    );
    expect(button('Isplati gotovinu iz kase')).toBeUndefined();
  });

  it('gateway unreachable -> unknown, never "done", and no second tap', async () => {
    gateway.post.mockRejectedValue(new Error('Network Error'));
    await openRefund();
    await click('Storniraj');
    expect(host.querySelector('[data-outcome="unknown"]')?.textContent).toContain(
      'Ne znamo da li je storno izdat'
    );
    expect(host.textContent).not.toContain('Storno račun izdat.');
    expect(button('Storniraj')).toBeUndefined();
  });

  it('a 409 ALREADY_REFUNDED refusal is not-issued, never success', async () => {
    gateway.post.mockRejectedValue({
      response: {
        status: 409,
        data: { error: 'Račun je već storniran.', code: 'ALREADY_REFUNDED' },
      },
      isAxiosError: true,
    });
    await openRefund();
    await click('Storniraj');
    expect(host.querySelector('[data-outcome="not-issued"]')).not.toBeNull();
    expect(host.textContent).not.toContain('Storno račun izdat.');
  });

  it('a first-call terminal failure answered with a code is not-issued, never retry-later', async () => {
    gateway.post.mockRejectedValue({
      response: { status: 502, data: { error: 'PFR je odbio storno.', code: 'REFUND_FAILED' } },
      isAxiosError: true,
    });
    await openRefund();
    await click('Storniraj');
    expect(host.querySelector('[data-outcome="not-issued"]')?.textContent).toContain(
      'PFR je odbio storno.'
    );
    expect(host.textContent).not.toContain('naknadno');
  });

  it('a 409 refusal from the gateway is reported as not issued with its reason', async () => {
    gateway.post.mockRejectedValue({
      response: { status: 409, data: { message: 'Račun je već storniran' } },
      isAxiosError: true,
    });
    await openRefund();
    await click('Storniraj');
    expect(host.querySelector('[data-outcome="not-issued"]')?.textContent).toContain(
      'Račun je već storniran'
    );
  });
});

describe('Copy dialog', () => {
  it('confirms, issues once even on a double tap, and shows success', async () => {
    const pending = deferred<{ document: FiscalDocumentListItem }>();
    gateway.post.mockReturnValue(pending.promise);
    await mount(ALL);
    await click('Kopija');
    expect(host.textContent).toContain('Izdaćete KOPIJU računa br. ABCD-1');
    await act(async () => {
      button('Izdaj kopiju')!.click();
      button('Izdaj kopiju')!.click();
    });
    expect(gateway.post).toHaveBeenCalledTimes(1);
    expect(gateway.post).toHaveBeenCalledWith('/fiscal/invoices/doc-1/copy', {
      employeeId: 'emp-1',
    });
    await act(async () => pending.resolve({ document: doc({ id: 'c1', invoice_type: 'Copy' }) }));
    expect(host.textContent).toContain('Kopija izdata.');
    expect(button('Izdaj kopiju')).toBeUndefined();
  });

  it.each([
    ['pending', 'retry-later', 'Kopija će biti izdata naknadno.'],
    ['failed_terminal', 'not-issued', 'Kopija nije izdata.'],
  ] as const)('%s -> %s', async (status, kind, text) => {
    gateway.post.mockResolvedValue({ document: doc({ id: 'c1', status }) });
    await mount(ALL);
    await click('Kopija');
    await click('Izdaj kopiju');
    expect(host.querySelector(`[data-outcome="${kind}"]`)?.textContent).toContain(text);
  });

  it('unreachable gateway -> unknown', async () => {
    gateway.post.mockRejectedValue(new Error('Network Error'));
    await mount(ALL);
    await click('Kopija');
    await click('Izdaj kopiju');
    expect(host.querySelector('[data-outcome="unknown"]')?.textContent).toContain(
      'Ne znamo da li je kopija izdata'
    );
  });
});

describe('Advance dialog', () => {
  function typeAmount(value: string) {
    const input = host.querySelector<HTMLInputElement>('input[type="text"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    return act(async () => {
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  it('parseAmountMinor reads dinars into integer minor units and refuses junk', () => {
    expect(parseAmountMinor('5000')).toBe(500000);
    expect(parseAmountMinor('1.250,50')).toBe(125050);
    expect(parseAmountMinor('10,5')).toBe(1050);
    for (const bad of ['', '0', '-5', 'abc', '1,234', '1e3']) {
      expect(parseAmountMinor(bad)).toBeNull();
    }
  });

  it('cannot proceed without a valid amount', async () => {
    await mount(ALL);
    await click('Novi avans');
    expect(button('Dalje')!.disabled).toBe(true);
    await typeAmount('abc');
    expect(button('Dalje')!.disabled).toBe(true);
  });

  it('confirm text states it is not the final invoice; issues once; keeps the advance key listed', async () => {
    const pending = deferred<{ document: FiscalDocumentListItem }>();
    gateway.post.mockReturnValue(pending.promise);
    await mount(ALL);
    await click('Novi avans');
    await typeAmount('5000');
    await click('Dalje');
    expect(host.textContent).toContain('Izdajete AVANSNI račun');
    expect(host.textContent).toContain('Ovo nije konačan račun.');
    await act(async () => {
      button('Izdaj avans')!.click();
      button('Izdaj avans')!.click();
    });
    expect(gateway.post).toHaveBeenCalledTimes(1);
    const body = gateway.post.mock.calls[0][1];
    expect(body).toMatchObject({
      invoiceType: 'Advance',
      transactionType: 'Sale',
      totalAmountMinor: 500000,
    });
    expect(body.orderId).toMatch(/^[0-9a-f-]{36}$/);
    await act(async () =>
      pending.resolve({
        document: doc({ id: 'a1', invoice_type: 'Advance', order_id: body.orderId }),
      })
    );
    expect(host.textContent).toContain('Avansni račun izdat.');
  });

  it('unreachable gateway -> unknown; the retry reuses the same advance key', async () => {
    gateway.post.mockRejectedValueOnce(new Error('Network Error'));
    await mount(ALL);
    await click('Novi avans');
    await typeAmount('100');
    await click('Dalje');
    await click('Izdaj avans');
    expect(host.querySelector('[data-outcome="unknown"]')).not.toBeNull();
    gateway.post.mockResolvedValueOnce({ document: doc({ id: 'a1', invoice_type: 'Advance' }) });
    await click('Pokušaj ponovo');
    expect(gateway.post).toHaveBeenCalledTimes(2);
    expect(gateway.post.mock.calls[1][1].orderId).toBe(gateway.post.mock.calls[0][1].orderId);
  });

  it('an unknown advance keeps its key through Zatvori, Odustani on the resumed dialog and leaving the screen', async () => {
    gateway.post.mockRejectedValueOnce(new Error('Network Error'));
    await mount(ALL);
    await click('Novi avans');
    await typeAmount('100');
    await click('Dalje');
    await click('Izdaj avans');
    const key = gateway.post.mock.calls[0][1].orderId as string;

    await click('Zatvori');
    await click('Novi avans'); // resumes the unconfirmed attempt
    await click('Odustani'); // must NOT throw the key away: the first request may have been issued

    // Leaving the screen (another route) and coming back.
    await act(async () => root.unmount());
    root = createRoot(host);
    await mount(ALL);
    expect(host.textContent).toContain('nije potvrđen');

    await click('Novi avans');
    gateway.post.mockResolvedValueOnce({
      document: doc({ id: 'a1', invoice_type: 'Advance', order_id: key }),
    });
    await click('Pokušaj ponovo');
    expect(gateway.post).toHaveBeenCalledTimes(2);
    expect(gateway.post.mock.calls[1][1].orderId).toBe(key);
  });

  it('a definitive answer releases the key: nothing is kept for the next advance', async () => {
    gateway.post.mockResolvedValueOnce({
      document: doc({ id: 'a1', invoice_type: 'Advance', order_id: 'whatever' }),
    });
    await mount(ALL);
    await click('Novi avans');
    await typeAmount('100');
    await click('Dalje');
    await click('Izdaj avans');
    await click('Zatvori');
    // Written before the request, removed only by the definitive answer.
    expect(localStorage.getItem('pos.fiscal.advanceDraft.loc-1')).toBeNull();
    expect(host.textContent).not.toContain('nije potvrđen');
  });

  describe('the kept key and a reload', () => {
    const DRAFT = { key: 'k-reload', amountText: '100', paymentType: 'Cash' };

    async function mountWithLocation(locationId: string | null) {
      await act(async () => {
        root.render(
          <RecentReceipts
            locationId={locationId}
            currency="RSD"
            employeeId="emp-1"
            permissions={ALL}
          />
        );
      });
    }

    it('after F5 the location arrives late (first null): the stored key is still found', async () => {
      localStorage.setItem('pos.fiscal.advanceDraft.loc-1', JSON.stringify(DRAFT));
      await mountWithLocation(null);
      // Nowhere to send or keep a key yet: the button waits.
      expect(button('Novi avans')!.disabled).toBe(true);
      await mountWithLocation('loc-1');
      expect(host.textContent).toContain('nije potvrđen');
      gateway.post.mockResolvedValueOnce({
        document: doc({ id: 'a1', invoice_type: 'Advance', order_id: DRAFT.key }),
      });
      await click('Novi avans');
      await click('Pokušaj ponovo');
      expect(gateway.post.mock.calls[0][1].orderId).toBe(DRAFT.key);
    });

    it('a draft of another location is neither shown nor sent', async () => {
      localStorage.setItem('pos.fiscal.advanceDraft.loc-2', JSON.stringify(DRAFT));
      await mountWithLocation('loc-1');
      expect(host.textContent).not.toContain('nije potvrđen');
      await click('Novi avans');
      expect(button('Dalje')).toBeTruthy(); // a fresh dialog, not a resumed one
    });

    it('the key is stored while the request is still in flight, so F5 then finds it', async () => {
      gateway.post.mockImplementation(() => new Promise(() => {}));
      await mountWithLocation('loc-1');
      await click('Novi avans');
      await typeAmount('100');
      await click('Dalje');
      await click('Izdaj avans');
      const key = gateway.post.mock.calls[0][1].orderId as string;
      expect(JSON.parse(localStorage.getItem('pos.fiscal.advanceDraft.loc-1')!).key).toBe(key);

      // F5 mid-request: the screen is gone, the answer never came.
      await act(async () => root.unmount());
      root = createRoot(host);
      gateway.post.mockReset();
      gateway.post.mockResolvedValueOnce({
        document: doc({ id: 'a1', invoice_type: 'Advance', order_id: key }),
      });
      await mountWithLocation('loc-1');
      await click('Novi avans');
      await click('Pokušaj ponovo');
      expect(gateway.post.mock.calls[0][1].orderId).toBe(key);
    });

    it('a receipt list that shows the sale issued clears its unfiscalized warning', async () => {
      useUnfiscalizedStore.setState({ sales: [{ orderId: 'order-9', message: 'x' }] });
      gateway.get.mockImplementation(async (url: string) =>
        url === '/fiscal/profiles'
          ? { profiles: [], effectiveComplianceMode: 'optional' }
          : { documents: [doc({ order_id: 'order-9' })] }
      );
      await mountWithLocation('loc-1');
      expect(useUnfiscalizedStore.getState().sales).toEqual([]);
    });

    // Each row below is a document that must NOT clear the warning: it is not THE sale's receipt.
    it.each<[string, Partial<FiscalDocumentListItem>]>([
      ['another order', { order_id: 'order-1' }],
      ['not issued (pending)', { status: 'pending' }],
      ['not issued (failed)', { status: 'failed_terminal' }],
      ['an advance', { invoice_type: 'Advance' }],
      ['a refund', { transaction_type: 'Refund' }],
    ])('a list that only shows %s keeps the warning', async (_name, override) => {
      useUnfiscalizedStore.setState({ sales: [{ orderId: 'order-9', message: 'x' }] });
      gateway.get.mockImplementation(async (url: string) =>
        url === '/fiscal/profiles'
          ? { profiles: [], effectiveComplianceMode: 'optional' }
          : { documents: [doc({ order_id: 'order-9', ...override })] }
      );
      await mountWithLocation('loc-1');
      expect(useUnfiscalizedStore.getState().sales).toHaveLength(1);
    });

    it('a late answer for advance A never deletes the draft of advance B', async () => {
      let answerA: (v: unknown) => void = () => {};
      gateway.post.mockImplementationOnce(() => new Promise((r) => (answerA = r)));
      await mountWithLocation('loc-1');
      await click('Novi avans');
      await typeAmount('100');
      await click('Dalje');
      await click('Izdaj avans');
      // B takes the slot while A is still in flight (another tab, or a reopened dialog).
      const B = { key: 'k-B', amountText: '200', paymentType: 'Cash' };
      localStorage.setItem('pos.fiscal.advanceDraft.loc-1', JSON.stringify(B));
      await act(async () => {
        answerA({ document: doc({ id: 'a1', invoice_type: 'Advance', order_id: 'whatever' }) });
      });
      expect(JSON.parse(localStorage.getItem('pos.fiscal.advanceDraft.loc-1')!).key).toBe('k-B');
    });

    it.each([
      ['an amount that does not parse', { ...DRAFT, amountText: 'abc' }],
      ['no key', { ...DRAFT, key: '' }],
      ['an unknown payment type', { ...DRAFT, paymentType: 'Crypto' }],
    ])('a stored draft with %s is discarded, not kept forever', async (_name, bad) => {
      localStorage.setItem('pos.fiscal.advanceDraft.loc-1', JSON.stringify(bad));
      await mountWithLocation('loc-1');
      expect(host.textContent).not.toContain('nije potvrđen');
      expect(localStorage.getItem('pos.fiscal.advanceDraft.loc-1')).toBeNull();
    });
  });

  it('required mode + terminal advance keeps a blocked state with advance wording, never the sale text', async () => {
    gateway.get.mockImplementation(async (url: string) =>
      url === '/fiscal/profiles'
        ? { profiles: [], effectiveComplianceMode: 'required' }
        : { documents: [] }
    );
    gateway.post.mockResolvedValue({
      document: doc({ id: 'a1', invoice_type: 'Advance', status: 'failed_terminal' }),
    });
    await mount(ALL);
    await click('Novi avans');
    await typeAmount('100');
    await click('Dalje');
    await click('Izdaj avans');
    expect(host.querySelector('[data-outcome="blocked"]')?.textContent).not.toContain(
      'Uplata je evidentirana'
    );
  });
});
