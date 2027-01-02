import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { formatMinor } from '@/utils/money';
import { config } from '@/utils/config';

const gateway = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const cloud = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const printReceipt = vi.hoisted(() => vi.fn());

vi.mock('@/api/gatewayClient', () => ({ gatewayClient: gateway }));
vi.mock('@/api/client', () => ({ apiClient: cloud }));
vi.mock('@/services/print', () => ({ printReceipt }));

import { PaymentPage } from './PaymentPage';
import { useAuthStore, useCartStore, useTablesStore } from '@/stores';
import { useUnfiscalizedStore } from '@/stores/unfiscalized';
import { useLicenceLockStore } from '@/stores/licenceLock';
import { __resetCashSessionCacheForTests } from '@/features/payment/useOpenCashSession';
import { __resetComplianceModeCacheForTests } from '@/services/fiscal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ORDER_ID = 'order-1';
const LOCATION_ID = 'loc-1';
const SESSION_ID = 'cash-session-1';

interface Payment {
  id: string;
  orderId: string;
  methodType: 'cash' | 'card';
  status: 'captured';
  amountMinor: number;
  reference: string | null;
  cashSessionId: string | null;
}

/**
 * A tiny stand-in for the gateway's ledger so every test sees real summary transitions:
 * POST records (or 409s), GET returns the current state, void removes a captured payment.
 */
function fakeLedger(totalMinor: number) {
  const payments: Payment[] = [];
  const summary = () => {
    const paidMinor = payments.reduce((s, p) => s + p.amountMinor, 0);
    return {
      totalMinor,
      paidMinor,
      remainingMinor: totalMinor - paidMinor,
      closed: paidMinor === totalMinor,
      payments: payments.map((p) => ({ ...p })),
    };
  };
  return { payments, summary };
}

let ledger: ReturnType<typeof fakeLedger>;
/** What GET /orders/:id/item-balances answers; a test swaps it to throw or to show other lines. */
let itemBalances: () => unknown;
let host: HTMLDivElement;
let root: Root;

function conflict(body: Record<string, unknown>) {
  return Object.assign(new Error('409'), {
    isAxiosError: true,
    response: { status: 409, data: body },
  });
}

function installGateway() {
  gateway.get.mockImplementation(async (url: string) => {
    if (url === `/orders/${ORDER_ID}/payments`) return ledger.summary();
    if (url === '/fiscal/profiles') return { profiles: [], effectiveComplianceMode: 'optional' };
    if (url === `/orders/${ORDER_ID}/item-balances`) return itemBalances();
    throw new Error(`unexpected GET ${url}`);
  });
  gateway.post.mockImplementation(async (url: string, body: Record<string, unknown>) => {
    if (url === `/orders/${ORDER_ID}/payments`) {
      const s = ledger.summary();
      if (s.closed) throw conflict({ error: 'Račun je plaćen', code: 'ORDER_CLOSED' });
      if ((body.amountMinor as number) > s.remainingMinor) {
        throw conflict({
          error: 'Iznos premašuje preostali dug',
          code: 'OVERPAYMENT',
          remainingMinor: s.remainingMinor,
        });
      }
      const payment: Payment = {
        id: body.id as string,
        orderId: ORDER_ID,
        methodType: body.methodType as 'cash' | 'card',
        status: 'captured',
        amountMinor: body.amountMinor as number,
        reference: (body.reference as string) ?? null,
        cashSessionId: (body.cashSessionId as string) ?? null,
      };
      ledger.payments.push(payment);
      return { ...payment, summary: ledger.summary() };
    }
    const voidMatch = /^\/orders\/[^/]+\/payments\/([^/]+)\/void$/.exec(url);
    if (voidMatch) {
      if (ledger.summary().closed)
        throw conflict({ error: 'Račun je plaćen', code: 'ORDER_CLOSED' });
      const i = ledger.payments.findIndex((p) => p.id === voidMatch[1]);
      const [payment] = ledger.payments.splice(i, 1);
      return { payment: { ...payment, status: 'voided' }, summary: ledger.summary() };
    }
    if (url === '/fiscal/invoices') {
      return {
        document: {
          id: 'doc-1',
          status: 'succeeded',
          invoice_number: 'INV-1',
          verification_url: 'https://suf.purs.gov.rs/v/?vl=T',
        },
      };
    }
    throw new Error(`unexpected POST ${url}`);
  });
}

function posts(url: string): Array<Record<string, unknown>> {
  return gateway.post.mock.calls.filter((c) => c[0] === url).map((c) => c[1]);
}

function button(name: string): HTMLButtonElement {
  const match = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === name);
  if (!match) throw new Error(`No button "${name}" in: ${host.textContent}`);
  return match as HTMLButtonElement;
}

async function click(el: HTMLElement) {
  await act(async () => {
    el.click();
  });
}

async function tapDigits(digits: string) {
  for (const d of digits) await click(button(d));
}

async function renderPage() {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={['/payment']}>
        <PaymentPage />
      </MemoryRouter>
    );
  });
  // Let the summary GET, the shift lookup and the compliance lookup settle.
  await act(async () => {
    await Promise.resolve();
  });
}

describe('PaymentPage — several payments on one bill', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetCashSessionCacheForTests();
    __resetComplianceModeCacheForTests();
    printReceipt.mockResolvedValue(undefined);
    cloud.get.mockResolvedValue({ items: [{ id: SESSION_ID, status: 'open' }] });
    ledger = fakeLedger(10000);
    itemBalances = () => [
      { orderItemId: 'i1', lineTotalMinor: 10000, allocatedMinor: 0, remainingMinor: 10000 },
    ];
    installGateway();
    useAuthStore.setState({
      user: { id: 'emp-1', permissions: ['payments.void'] } as never,
      isAuthenticated: true,
    });
    useCartStore.setState({
      orderId: ORDER_ID,
      locationId: LOCATION_ID,
      currency: 'RSD',
      totalMinor: 10000,
      items: [
        {
          id: 'i1',
          productId: 'p1',
          productName: 'Ćevapi',
          quantity: 1,
          unitPriceMinor: 10000,
          lineTotalMinor: 10000,
          status: 'sent',
          modifiers: [],
          note: null,
        },
      ],
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('shows Ukupno / Plaćeno / Preostalo from the gateway ledger', async () => {
    ledger.payments.push({
      id: 'p0',
      orderId: ORDER_ID,
      methodType: 'cash',
      status: 'captured',
      amountMinor: 2000,
      reference: null,
      cashSessionId: SESSION_ID,
    });
    await renderPage();
    const text = host.textContent ?? '';
    expect(text).toContain(`Ukupno${formatMinor(10000, 'RSD')}`);
    expect(text).toContain(`Plaćeno${formatMinor(2000, 'RSD')}`);
    expect(text).toContain(`Preostalo${formatMinor(8000, 'RSD')}`);
    expect(text).toContain(`Gotovina ${formatMinor(2000, 'RSD')}`);
    // The toast lane lives in the bill column, not over the tender controls.
    expect(host.querySelector('.payment-layout__bill > .toast-lane')).not.toBeNull();
    expect(host.querySelector('.payment-layout__action .toast-lane')).toBeNull();
  });

  it('split into 3 suggests 3334 then 3333 then 3333', async () => {
    await renderPage();
    await click(button('Kartica'));
    await click(button('Podeli na 3'));
    for (let i = 0; i < 3; i++) await click(button('Plaćeno na terminalu'));

    expect(posts(`/orders/${ORDER_ID}/payments`).map((b) => b.amountMinor)).toEqual([
      3334, 3333, 3333,
    ]);
  });

  it('card payment sends methodType card and reference', async () => {
    await renderPage();
    await click(button('Kartica'));
    const [last4] = [...host.querySelectorAll('input')];
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(last4, '1234');
      last4.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(button('Plaćeno na terminalu'));

    const [body] = posts(`/orders/${ORDER_ID}/payments`);
    expect(body).toMatchObject({
      methodType: 'card',
      amountMinor: 10000,
      reference: 'kartica;last4=1234',
      currency: 'RSD',
      employeeId: 'emp-1',
    });
    // Card never carries the cash shift (R1 is about cash movements only).
    expect(body).not.toHaveProperty('cashSessionId');
    expect(typeof body.id).toBe('string');
  });

  describe('split by items', () => {
    const features = config.features as { splitByItems: boolean };
    const twoLines = () => {
      useCartStore.setState({
        items: [
          {
            id: 'i1',
            productId: 'p1',
            productName: 'Ćevapi',
            quantity: 1,
            unitPriceMinor: 6000,
            lineTotalMinor: 6000,
            status: 'sent',
            modifiers: [],
            note: null,
          },
          {
            id: 'i2',
            productId: 'p2',
            productName: 'Pivo',
            quantity: 2,
            unitPriceMinor: 2000,
            lineTotalMinor: 4000,
            status: 'sent',
            modifiers: [],
            note: null,
          },
        ],
      });
      itemBalances = () => [
        { orderItemId: 'i1', lineTotalMinor: 6000, allocatedMinor: 0, remainingMinor: 6000 },
        { orderItemId: 'i2', lineTotalMinor: 4000, allocatedMinor: 0, remainingMinor: 4000 },
      ];
    };
    const pickLine = (index: number) =>
      click(host.querySelectorAll<HTMLButtonElement>('.split-items__pick')[index]);

    afterEach(() => {
      features.splitByItems = false;
    });

    it('is invisible while the flag is off: no switch, no balances request, no allocations', async () => {
      await renderPage();
      expect(host.textContent).not.toContain('Po stavkama');
      await click(button('Kartica'));
      await click(button('Plaćeno na terminalu'));

      expect(gateway.get).not.toHaveBeenCalledWith(`/orders/${ORDER_ID}/item-balances`);
      expect(posts(`/orders/${ORDER_ID}/payments`)[0]).not.toHaveProperty('allocations');
    });

    it('books the picked lines with their allocations and the matching amount', async () => {
      features.splitByItems = true;
      twoLines();
      await renderPage();
      await click(button('Po stavkama'));
      await pickLine(1);
      await click(button('Dalje'));
      // The tender is chosen next, for exactly the picked 4.000.
      expect(host.textContent).toContain(formatMinor(4000, 'RSD'));
      await click(button('Kartica'));
      await click(button('Plaćeno na terminalu'));

      const [body] = posts(`/orders/${ORDER_ID}/payments`);
      expect(body).toMatchObject({
        methodType: 'card',
        amountMinor: 4000,
        allocations: [{ orderItemId: 'i2', amountMinor: 4000 }],
      });
    });

    it('refuses a cash tender below the picked total and books nothing', async () => {
      features.splitByItems = true;
      twoLines();
      await renderPage();
      await click(button('Po stavkama'));
      await pickLine(0);
      await click(button('Dalje'));
      await tapDigits('10'); // 10 din. handed over for a 60 din. line
      await click(button('Naplati gotovinom'));

      expect(posts(`/orders/${ORDER_ID}/payments`)).toHaveLength(0);
      expect(host.textContent).toContain('Primljeno mora pokriti ceo iznos odabranih stavki.');
    });

    const payPickedLineByCard = async (index: number) => {
      await renderPage();
      await click(button('Po stavkama'));
      await pickLine(index);
      await click(button('Dalje'));
    };
    const balanceReads = () =>
      gateway.get.mock.calls.filter((c) => c[0] === `/orders/${ORDER_ID}/item-balances`).length;

    it('never shows the old balances while they are re-read after a payment', async () => {
      features.splitByItems = true;
      twoLines();
      await payPickedLineByCard(1);
      itemBalances = () => new Promise(() => {}); // the re-read is still on its way
      await click(button('Kartica'));
      await click(button('Plaćeno na terminalu'));

      expect(host.querySelector('.split-items__pick')).toBeNull();
      expect(host.textContent).toContain('Učitavanje stavki');
    });

    it('re-reads the balances after a payment and shows the paid line as paid', async () => {
      features.splitByItems = true;
      twoLines();
      itemBalances = () => {
        const paid = ledger.summary().paidMinor >= 4000;
        return [
          { orderItemId: 'i1', lineTotalMinor: 6000, allocatedMinor: 0, remainingMinor: 6000 },
          {
            orderItemId: 'i2',
            lineTotalMinor: 4000,
            allocatedMinor: paid ? 4000 : 0,
            remainingMinor: paid ? 0 : 4000,
          },
        ];
      };
      await payPickedLineByCard(1);
      expect(balanceReads()).toBe(1);
      await click(button('Kartica'));
      await click(button('Plaćeno na terminalu'));

      expect(balanceReads()).toBe(2);
      expect(host.querySelectorAll('.split-items__line--paid')).toHaveLength(1);
    });

    it('drops the old balances when the re-read fails, so no line can be charged twice', async () => {
      features.splitByItems = true;
      twoLines();
      await payPickedLineByCard(1);
      itemBalances = () => {
        throw new Error('gateway down');
      };
      await click(button('Kartica'));
      await click(button('Plaćeno na terminalu'));

      expect(host.querySelector('.split-items__pick')).toBeNull();
      expect(host.textContent).toContain('Podela po stavkama trenutno nije dostupna');
    });

    it('drops the pick and re-reads the balances when the payment is refused', async () => {
      features.splitByItems = true;
      twoLines();
      await payPickedLineByCard(0);
      gateway.post.mockImplementationOnce(async () => {
        throw conflict({ error: 'Račun je plaćen', code: 'ORDER_CLOSED' });
      });
      await click(button('Kartica'));
      await click(button('Plaćeno na terminalu'));

      // Back at the line list, nothing picked, balances read a second time.
      expect(host.querySelector('.split-items')).not.toBeNull();
      expect(host.textContent).not.toContain('Odabrane stavke');
      expect(balanceReads()).toBe(2);
    });

    it('says so when the balances cannot be read and still lets the whole bill be paid', async () => {
      features.splitByItems = true;
      itemBalances = () => {
        throw new Error('gateway too old');
      };
      await renderPage();
      await click(button('Po stavkama'));

      expect(host.textContent).toContain('Podela po stavkama trenutno nije dostupna');
      await click(button('Ceo račun'));
      await click(button('Kartica'));
      await click(button('Plaćeno na terminalu'));
      const [body] = posts(`/orders/${ORDER_ID}/payments`);
      expect(body).toMatchObject({ amountMinor: 10000 });
      expect(body).not.toHaveProperty('allocations');
    });
  });

  it('cash change shown but only share booked', async () => {
    await renderPage();
    await click(button('Podeli na 3'));
    await tapDigits('50');
    await click(button('Naplati gotovinom'));

    const [body] = posts(`/orders/${ORDER_ID}/payments`);
    expect(body).toMatchObject({
      methodType: 'cash',
      amountMinor: 3334,
      cashSessionId: SESSION_ID,
    });
    expect(host.textContent).toContain(`Vratite kusur${formatMinor(1666, 'RSD')}`);
  });

  it('closing payment issues one fiscal receipt with Cash and Card', async () => {
    ledger = fakeLedger(350000);
    useCartStore.setState({
      totalMinor: 350000,
      items: [
        {
          id: 'i1',
          productId: 'p1',
          productName: 'Ćevapi',
          quantity: 1,
          unitPriceMinor: 350000,
          lineTotalMinor: 350000,
          status: 'sent',
          modifiers: [],
          note: null,
        },
      ],
    });
    await renderPage();

    await tapDigits('2000');
    await click(button('Naplati gotovinom'));
    expect(posts('/fiscal/invoices')).toHaveLength(0); // not closed yet

    await click(button('Kartica'));
    await click(button('Plaćeno na terminalu'));

    const invoices = posts('/fiscal/invoices');
    expect(invoices).toHaveLength(1);
    expect(invoices[0]).toMatchObject({
      orderId: ORDER_ID,
      totalAmountMinor: 350000,
      payments: [
        { paymentType: 'Cash', amountMinor: 200000 },
        { paymentType: 'Card', amountMinor: 150000 },
      ],
    });
    // Card closed the bill: nothing tendered, no change on the receipt.
    expect(printReceipt).toHaveBeenCalledWith(
      expect.objectContaining({ totalMinor: 350000, tenderedMinor: 0, changeMinor: 0 })
    );
    expect(host.textContent).toContain('Broj računa: INV-1.');
  });

  it('OVERPAYMENT 409 shows remaining and keeps the screen', async () => {
    await renderPage();
    // Another terminal pays 9000 in the meantime; this one still believes 10000 is owed.
    ledger.payments.push({
      id: 'elsewhere',
      orderId: ORDER_ID,
      methodType: 'card',
      status: 'captured',
      amountMinor: 9000,
      reference: null,
      cashSessionId: null,
    });
    await click(button('Kartica'));
    await click(button('Plaćeno na terminalu'));
    await act(async () => {
      await Promise.resolve();
    });

    const alert = host.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe(
      `Iznos je veći od preostalog duga (preostalo: ${formatMinor(1000, 'RSD')})`
    );
    // Still on the payment screen, and the ledger was refreshed to the real remainder.
    expect(button('Plaćeno na terminalu')).toBeTruthy();
    expect(host.textContent).toContain(`Preostalo${formatMinor(1000, 'RSD')}`);
    expect(posts('/fiscal/invoices')).toHaveLength(0);
  });

  it('Storniraj voids only after the inline confirm', async () => {
    ledger.payments.push({
      id: 'p-void',
      orderId: ORDER_ID,
      methodType: 'cash',
      status: 'captured',
      amountMinor: 3334,
      reference: null,
      cashSessionId: SESSION_ID,
    });
    await renderPage();

    await click(button('Storniraj'));
    expect(posts(`/orders/${ORDER_ID}/payments/p-void/void`)).toHaveLength(0);
    // Only the armed row carries the modifier the narrow-column layout keys on.
    expect(host.querySelectorAll('.payment-ledger__item--armed')).toHaveLength(1);
    expect(
      host.querySelector('.payment-ledger__item--armed .payment-ledger__confirm')
    ).not.toBeNull();
    await click(button('Potvrdi storno'));

    expect(posts(`/orders/${ORDER_ID}/payments/p-void/void`)).toEqual([{ employeeId: 'emp-1' }]);
    expect(host.textContent).toContain(`Preostalo${formatMinor(10000, 'RSD')}`);
  });

  it('a void whose answer is lost (504) re-reads the ledger and does not claim it failed', async () => {
    ledger.payments.push({
      id: 'p-void',
      orderId: ORDER_ID,
      methodType: 'cash',
      status: 'captured',
      amountMinor: 3334,
      reference: null,
      cashSessionId: SESSION_ID,
    });
    // The gateway books the void and only its answer is lost, as a proxy timeout does.
    const booked = gateway.post.getMockImplementation()!;
    gateway.post.mockImplementation(async (url: string, body: Record<string, unknown>) => {
      const result = await booked(url, body);
      if (url.endsWith('/void')) {
        throw Object.assign(new Error('504'), {
          isAxiosError: true,
          response: { status: 504, data: '<html>Gateway Time-out</html>' },
        });
      }
      return result;
    });
    await renderPage();

    await click(button('Storniraj'));
    await click(button('Potvrdi storno'));

    expect(host.textContent).toContain('nije sigurno da je uplata stornirana');
    expect(host.textContent).not.toContain('Storniranje nije uspelo');
    // The ledger shows what the gateway holds now: the payment is gone, the full amount is open.
    expect(host.textContent).toContain(`Preostalo${formatMinor(10000, 'RSD')}`);
  });

  it('Storniraj disabled once closed', async () => {
    ledger.payments.push({
      id: 'p-all',
      orderId: ORDER_ID,
      methodType: 'card',
      status: 'captured',
      amountMinor: 10000,
      reference: 'kartica',
      cashSessionId: null,
    });
    await renderPage();
    expect(button('Storniraj').disabled).toBe(true);
  });

  it('blocks cash with the R1 message when no shift is open, and card still works', async () => {
    cloud.get.mockResolvedValue({ items: [] });
    await renderPage();

    expect(host.textContent).toContain('Nema otvorene smene — otvorite kasu');
    await click(button('Gotovina'));
    await tapDigits('100');
    expect(button('Naplati gotovinom').disabled).toBe(true);

    await click(button('Kartica'));
    await click(button('Plaćeno na terminalu'));
    expect(posts(`/orders/${ORDER_ID}/payments`)).toHaveLength(1);
  });

  describe('opening a shift from the blocked banner', () => {
    const NEW_SESSION = 'cash-session-new';

    function dialog(): HTMLElement {
      const el = host.querySelector<HTMLElement>('[role="dialog"]');
      if (!el) throw new Error(`No dialog in: ${host.textContent}`);
      return el;
    }

    function dialogButton(name: string): HTMLButtonElement {
      const match = [...dialog().querySelectorAll('button')].find(
        (b) => b.textContent?.trim() === name
      );
      if (!match) throw new Error(`No dialog button "${name}" in: ${dialog().textContent}`);
      return match as HTMLButtonElement;
    }

    async function openDialogAndEnter(dinars: string) {
      await click(button('Otvori smenu'));
      for (const d of dinars) await click(dialogButton(d));
    }

    beforeEach(() => {
      cloud.get.mockResolvedValue({ items: [] });
    });

    it('opens the shift with the float in minor units and enables cash at once', async () => {
      cloud.post.mockResolvedValue({ id: NEW_SESSION, status: 'open' });
      await renderPage();

      await openDialogAndEnter('5000');
      expect(dialog().textContent).toContain(formatMinor(500000, 'RSD'));
      await click(dialogButton('Otvori smenu'));

      expect(cloud.post).toHaveBeenCalledTimes(1);
      expect(cloud.post.mock.calls[0][0]).toBe('/payments/cash-sessions');
      expect(cloud.post.mock.calls[0][1]).toMatchObject({
        locationId: LOCATION_ID,
        employeeId: 'emp-1',
        openingFloatMinor: 500000,
        currency: 'RSD',
      });
      expect(host.querySelector('[role="dialog"]')).toBeNull();
      expect(host.textContent).not.toContain('Nema otvorene smene');
      // No second lookup is needed (or trusted) to unblock cash: the opened id is used.
      expect(cloud.get).toHaveBeenCalledTimes(1);

      await click(button('Gotovina'));
      await tapDigits('100');
      expect(button('Naplati gotovinom').disabled).toBe(false);
      await click(button('Naplati gotovinom'));
      expect(posts(`/orders/${ORDER_ID}/payments`)[0]).toMatchObject({
        methodType: 'cash',
        cashSessionId: NEW_SESSION,
      });
    });

    it('does not offer to open a shift while the gateway is licence-locked', async () => {
      // The gateway refuses opening a shift with 423 under a lock (owner decision), so the
      // button would only lead to a refusal. Say how the till works instead.
      useLicenceLockStore.getState().report({
        isAxiosError: true,
        response: { status: 423, data: { error: 'Locked', reasonCode: 'ENTITLEMENT_SUSPENDED' } },
      });
      try {
        await renderPage();

        expect(
          [...host.querySelectorAll('button')].some((b) => b.textContent?.trim() === 'Otvori smenu')
        ).toBe(false);
        expect(host.textContent).toContain('Gotovina radi samo ako je smena već otvorena');
        expect(host.textContent).toContain('kartica radi');
      } finally {
        useLicenceLockStore.getState().clear();
      }
    });

    it('keeps offering to open a shift under a cloud 402, which does not refuse it', async () => {
      useLicenceLockStore.getState().report({
        isAxiosError: true,
        response: { status: 402, data: { code: 'licence_blocked', message: 'x' } },
      });
      try {
        await renderPage();

        expect(button('Otvori smenu')).toBeTruthy();
        expect(host.textContent).not.toContain('Gotovina radi samo ako je smena već otvorena');
      } finally {
        useLicenceLockStore.getState().clear();
      }
    });

    it('brings the shift button back after the banner re-check lifts the gateway lock', async () => {
      useLicenceLockStore.getState().report({
        isAxiosError: true,
        response: { status: 423, data: { error: 'Locked', reasonCode: 'ENTITLEMENT_SUSPENDED' } },
      });
      gateway.post.mockImplementation(async (url: string) => {
        if (url === '/api/entitlement/refresh') return { hardLock: { isLocked: false } };
        throw new Error(`unexpected POST ${url}`);
      });
      try {
        await renderPage();
        expect(host.querySelector('[data-testid="licence-lock-banner"]')).not.toBeNull();

        const recheck = [
          ...host.querySelector('[data-testid="licence-lock-banner"]')!.querySelectorAll('button'),
        ].find((b) => b.textContent?.trim() === 'Proveri ponovo') as HTMLButtonElement;
        await click(recheck);

        expect(host.querySelector('[data-testid="licence-lock-banner"]')).toBeNull();
        expect(button('Otvori smenu')).toBeTruthy();
      } finally {
        useLicenceLockStore.getState().clear();
      }
    });

    it('defaults the float to 0', async () => {
      cloud.post.mockResolvedValue({ id: NEW_SESSION, status: 'open' });
      await renderPage();

      await click(button('Otvori smenu'));
      await click(dialogButton('Otvori smenu'));

      expect(cloud.post.mock.calls[0][1]).toMatchObject({ openingFloatMinor: 0 });
    });

    it('on 403 says who can open it and keeps cash blocked', async () => {
      cloud.post.mockRejectedValue(
        Object.assign(new Error('403'), {
          isAxiosError: true,
          response: { status: 403, data: { message: 'Forbidden resource' } },
        })
      );
      await renderPage();

      await openDialogAndEnter('100');
      await click(dialogButton('Otvori smenu'));

      expect(dialog().querySelector('[role="alert"]')?.textContent).toBe(
        'Nemate dozvolu da otvorite smenu. Pozovite menadžera.'
      );
      await click(dialogButton('Otkaži'));
      expect(host.textContent).toContain('Nema otvorene smene — otvorite kasu');
      await click(button('Gotovina'));
      await tapDigits('100');
      expect(button('Naplati gotovinom').disabled).toBe(true);
    });

    it('a definite refusal (400) says the shift was not opened and allows another try', async () => {
      cloud.post.mockRejectedValue(
        Object.assign(new Error('400'), {
          isAxiosError: true,
          response: { status: 400, data: { message: 'openingFloatMinor must not be less than 0' } },
        })
      );
      await renderPage();

      await click(button('Otvori smenu'));
      await click(dialogButton('Otvori smenu'));

      expect(dialog().querySelector('[role="alert"]')?.textContent).toBe(
        'Smena nije otvorena: openingFloatMinor must not be less than 0'
      );
      expect(dialogButton('Otvori smenu').disabled).toBe(false);
      await click(dialogButton('Otkaži'));
      expect(host.textContent).toContain('Nema otvorene smene — otvorite kasu');
    });

    it('a 403 from the cash module gate is not reported as a missing permission', async () => {
      cloud.post.mockRejectedValue(
        Object.assign(new Error('403'), {
          isAxiosError: true,
          response: {
            status: 403,
            data: { message: "Module 'cash' is disabled for this location" },
          },
        })
      );
      await renderPage();

      await click(button('Otvori smenu'));
      await click(dialogButton('Otvori smenu'));

      expect(dialog().querySelector('[role="alert"]')?.textContent).toBe(
        'Gotovinska kasa nije uključena za ovaj lokal. Obratite se vlasniku.'
      );
    });

    // M2: no response, or a 5xx, may have come after the cloud committed the shift. "Not opened"
    // there invites a second press, so the dialog says it does not know and offers a re-check.
    for (const [label, failure] of [
      ['a dropped connection', Object.assign(new Error('Network Error'), { isAxiosError: true })],
      [
        'a 502',
        Object.assign(new Error('502'), {
          isAxiosError: true,
          response: { status: 502, data: {} },
        }),
      ],
    ] as const) {
      it(`after ${label} says the outcome is unknown and only offers a re-check`, async () => {
        cloud.post.mockRejectedValue(failure);
        await renderPage();

        await click(button('Otvori smenu'));
        await click(dialogButton('Otvori smenu'));

        expect(dialog().querySelector('[role="alert"]')?.textContent).toContain(
          'Nije poznato da li je smena otvorena'
        );
        expect(
          [...dialog().querySelectorAll('button')].some(
            (b) => b.textContent?.trim() === 'Otvori smenu'
          )
        ).toBe(false);

        cloud.get.mockResolvedValue({ items: [{ id: SESSION_ID, status: 'open' }] });
        await click(dialogButton('Proveri ponovo'));
        await act(async () => {
          await Promise.resolve();
        });

        expect(cloud.post).toHaveBeenCalledTimes(1);
        expect(host.querySelector('[role="dialog"]')).toBeNull();
        expect(cloud.get).toHaveBeenCalledTimes(2);
        expect(host.textContent).not.toContain('Nema otvorene smene');
      });
    }

    it('a success without the shift id is treated as unknown, not as an open shift', async () => {
      cloud.post.mockResolvedValue({});
      await renderPage();

      await click(button('Otvori smenu'));
      await click(dialogButton('Otvori smenu'));

      expect(dialog().querySelector('[role="alert"]')?.textContent).toContain(
        'Nije poznato da li je smena otvorena'
      );
      await click(dialogButton('Otkaži'));
      expect(host.textContent).toContain('Nema otvorene smene — otvorite kasu');
    });

    it('409 CASH_SESSION_ALREADY_OPEN re-reads the shift and enables cash', async () => {
      cloud.post.mockRejectedValue(
        Object.assign(new Error('409'), {
          isAxiosError: true,
          response: {
            status: 409,
            data: {
              code: 'CASH_SESSION_ALREADY_OPEN',
              message: 'Smena je već otvorena na ovom lokalu. Kliknite Proveri ponovo.',
            },
          },
        })
      );
      await renderPage();
      await click(button('Otvori smenu'));
      cloud.get.mockResolvedValue({ items: [{ id: SESSION_ID, status: 'open' }] });
      await click(dialogButton('Otvori smenu'));
      await act(async () => {
        await Promise.resolve();
      });

      expect(host.querySelector('[role="dialog"]')).toBeNull();
      expect(cloud.get).toHaveBeenCalledTimes(2);
      await click(button('Gotovina'));
      await tapDigits('100');
      await click(button('Naplati gotovinom'));
      expect(posts(`/orders/${ORDER_ID}/payments`)[0]).toMatchObject({
        cashSessionId: SESSION_ID,
      });
    });

    // M3: a double tap must not send two opens. Both taps land before the first POST settles
    // (and before React re-renders the button as disabled), so only the ref latch stops it.
    it('a double tap sends one open request', async () => {
      let settle: (v: unknown) => void = () => {};
      cloud.post.mockImplementation(() => new Promise((resolve) => (settle = resolve)));
      await renderPage();
      await click(button('Otvori smenu'));

      const open = dialogButton('Otvori smenu');
      await act(async () => {
        open.click();
        open.click();
      });
      expect(cloud.post).toHaveBeenCalledTimes(1);

      await act(async () => {
        settle({ id: 'cash-session-new' });
      });
      expect(cloud.post).toHaveBeenCalledTimes(1);
    });

    // I1: a FAILED lookup does not mean "no shift" — a manager may have opened one. The banner
    // says the check failed and offers only the re-check, never "Otvori smenu".
    it('a 403 on the lookup says the check failed and offers no way to open a shift', async () => {
      cloud.get.mockRejectedValue(
        Object.assign(new Error('403'), { isAxiosError: true, response: { status: 403, data: {} } })
      );
      await renderPage();

      expect(host.textContent).toContain('Nemate dozvolu da proverite smenu');
      expect(host.textContent).not.toContain('Nema otvorene smene');
      expect(() => button('Otvori smenu')).toThrow();
      expect(button('Proveri ponovo')).toBeTruthy();
      await click(button('Gotovina'));
      await tapDigits('100');
      expect(button('Naplati gotovinom').disabled).toBe(true);
    });

    it('an unreachable cloud on the lookup says so and offers no way to open a shift', async () => {
      cloud.get.mockRejectedValue(
        Object.assign(new Error('Network Error'), { isAxiosError: true })
      );
      await renderPage();

      expect(host.textContent).toContain(
        'Provera smene nije uspela: Nema veze sa serverom. Proverite internet konekciju.'
      );
      expect(() => button('Otvori smenu')).toThrow();

      // Once the cloud answers "none open", the button appears.
      cloud.get.mockResolvedValue({ items: [] });
      await click(button('Proveri ponovo'));
      await act(async () => {
        await Promise.resolve();
      });
      expect(button('Otvori smenu')).toBeTruthy();
    });

    it('Otkaži closes the dialog without calling the cloud', async () => {
      await renderPage();

      await click(button('Otvori smenu'));
      await click(dialogButton('Otkaži'));

      expect(host.querySelector('[role="dialog"]')).toBeNull();
      expect(cloud.post).not.toHaveBeenCalled();
    });
  });

  it('reuses the last known shift when the lookup later fails (e.g. waiter without payments.view)', async () => {
    await renderPage(); // cashier: lookup succeeds, id cached
    act(() => root.unmount());
    root = createRoot(host);

    cloud.get.mockRejectedValue(
      Object.assign(new Error('403'), { isAxiosError: true, response: { status: 403, data: {} } })
    );
    await renderPage();
    await tapDigits('100');
    await click(button('Naplati gotovinom'));

    expect(posts(`/orders/${ORDER_ID}/payments`)[0]).toMatchObject({ cashSessionId: SESSION_ID });
  });

  it('a retried tap after a transport failure reuses the same payment id', async () => {
    await renderPage();
    gateway.post.mockRejectedValueOnce(
      Object.assign(new Error('Network Error'), { isAxiosError: true })
    );
    await click(button('Kartica'));
    await click(button('Plaćeno na terminalu'));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      'Nema veze sa serverom. Proverite internet konekciju.'
    );
    await click(button('Plaćeno na terminalu'));

    const ids = posts(`/orders/${ORDER_ID}/payments`).map((b) => b.id);
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
  });

  // Final review M1: a request that failed without an answer may still have been recorded. The
  // ledger is re-read, so the screen shows what the gateway actually holds -- here the bill is
  // already paid, and there is no payment button left to book it a second time.
  it('re-reads the ledger after a failed payment request, so a recorded payment is not booked twice', async () => {
    await renderPage();
    const record = gateway.post.getMockImplementation()!;
    gateway.post.mockImplementationOnce(async (url: string, body: Record<string, unknown>) => {
      await record(url, body); // the gateway wrote it...
      throw Object.assign(new Error('Network Error'), { isAxiosError: true }); // ...the answer was lost
    });
    await click(button('Kartica'));
    await click(button('Plaćeno na terminalu'));
    await act(async () => {
      await Promise.resolve();
    });

    expect(host.textContent).toContain('Račun je u potpunosti plaćen.');
    expect([...host.querySelectorAll('button')].map((b) => b.textContent)).not.toContain(
      'Plaćeno na terminalu'
    );
    expect(posts(`/orders/${ORDER_ID}/payments`)).toHaveLength(1);
  });

  // Final review I1: the gateway void route checks only the device, so the till is where the
  // permission is applied. Without payments.void there is no void control at all.
  it('hides Storniraj from a user without payments.void', async () => {
    useAuthStore.setState({ user: { id: 'emp-2', permissions: ['orders.create'] } as never });
    ledger.payments.push({
      id: 'p-keep',
      orderId: ORDER_ID,
      methodType: 'cash',
      status: 'captured',
      amountMinor: 3000,
      reference: null,
      cashSessionId: SESSION_ID,
    });
    await renderPage();

    expect(host.textContent).toContain(`Gotovina ${formatMinor(3000, 'RSD')}`);
    expect([...host.querySelectorAll('button')].map((b) => b.textContent)).not.toContain(
      'Storniraj'
    );
  });

  it('hides Storniraj when the session carries no permissions at all (fail closed)', async () => {
    useAuthStore.setState({ user: { id: 'emp-3' } as never });
    ledger.payments.push({
      id: 'p-keep',
      orderId: ORDER_ID,
      methodType: 'card',
      status: 'captured',
      amountMinor: 3000,
      reference: null,
      cashSessionId: null,
    });
    await renderPage();

    expect([...host.querySelectorAll('button')].map((b) => b.textContent)).not.toContain(
      'Storniraj'
    );
  });

  // Final review I4: cash taken before the shift lookup answers carried no cashSessionId, so
  // the shift's expected cash came up short. Cash waits for the lookup; card never does.
  it('cash cannot be submitted while the shift lookup is loading; card can', async () => {
    cloud.get.mockReturnValue(new Promise(() => {})); // the lookup never answers
    await renderPage();

    await click(button('Gotovina'));
    await tapDigits('100');
    const cash = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Provera smene')
    );
    expect(cash).toBeTruthy();
    expect(cash!.disabled).toBe(true);
    await click(cash!);
    expect(posts(`/orders/${ORDER_ID}/payments`)).toHaveLength(0);

    await click(button('Kartica'));
    await click(button('Plaćeno na terminalu'));
    expect(posts(`/orders/${ORDER_ID}/payments`)).toHaveLength(1);
  });

  // Leaving the screen while the till waits on the gateway's 503 LockStateUnknown must end the
  // wait and must not schedule the 8 s auto-continue (reset() + navigate would pull the cashier
  // out of wherever they went).
  describe('leaving the screen during fiscal issuance', () => {
    const unknown503 = () =>
      Object.assign(new Error('503'), {
        isAxiosError: true,
        response: { status: 503, data: { error: 'LockStateUnknown', retryAfter: 5 } },
      });
    const fiscalCalls = () => gateway.post.mock.calls.filter((c) => c[0] === '/fiscal/invoices');

    async function closeBillWithCard() {
      await renderPage();
      await click(button('Kartica'));
      await click(button('Plaćeno na terminalu'));
    }

    afterEach(() => {
      vi.useRealTimers();
    });

    /** Fiscal answers in order; the last one repeats. A function answer may return a pending promise. */
    function fiscalAnswers(...answers: Array<() => unknown>) {
      const original = gateway.post.getMockImplementation()!;
      let n = 0;
      gateway.post.mockImplementation(async (url: string, body: Record<string, unknown>) => {
        if (url !== '/fiscal/invoices') return original(url, body);
        const answer = answers[Math.min(n++, answers.length - 1)];
        return answer();
      });
    }
    const ok = () => ({
      document: { id: 'doc-1', status: 'succeeded', invoice_number: 'INV-1' },
    });

    function requireFiscal() {
      const original = gateway.get.getMockImplementation()!;
      gateway.get.mockImplementation(async (url: string) =>
        url === '/fiscal/profiles'
          ? { profiles: [], effectiveComplianceMode: 'required' }
          : original(url)
      );
    }

    it.each([
      ['failed document', 'required'],
      ['failed document', 'unreachable'],
      ['failed document', 'invalid'],
      ['thrown request', 'required'],
      ['thrown request', 'unreachable'],
    ])(
      'holds a sale opened in optional mode after a %s when the fresh mode is %s',
      async (failure, mode) => {
        vi.useFakeTimers();
        const initialGet = gateway.get.getMockImplementation()!;
        let fiscalAttempted = false;
        gateway.get.mockImplementation(async (url: string) => {
          if (url !== '/fiscal/profiles' || !fiscalAttempted) return initialGet(url);
          if (mode === 'unreachable') throw new Error('profile read failed');
          return { profiles: [], effectiveComplianceMode: mode };
        });
        fiscalAnswers(() => {
          fiscalAttempted = true;
          if (failure === 'thrown request') throw new Error('no issuance response');
          return { document: { id: 'doc-1', status: 'failed_terminal' } };
        });

        await closeBillWithCard();
        expect(fiscalCalls()).toHaveLength(1);
        expect(gateway.get.mock.calls.filter(([url]) => url === '/fiscal/profiles')).toHaveLength(
          2
        );
        expect(button('Pokušaj ponovo (fiskalizacija)')).toBeTruthy();
        await act(async () => {
          await vi.advanceTimersByTimeAsync(20_000);
        });
        expect(useCartStore.getState().orderId).toBe(ORDER_ID);
      }
    );

    it('an unmount mid-wait does NOT stop the attempts (the sale is paid and needs its receipt)', async () => {
      vi.useFakeTimers();
      fiscalAnswers(
        () => {
          throw unknown503();
        },
        () => ok()
      );
      await closeBillWithCard();
      expect(fiscalCalls()).toHaveLength(1);

      await act(async () => root.unmount());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      // The second try went out although the screen is gone, and it was not cancelled.
      expect(fiscalCalls()).toHaveLength(2);
      // ... and the finished receipt did not schedule the auto-continue.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(useCartStore.getState().orderId).toBe(ORDER_ID);
    });

    it('Otkaži during the wait stops the retries and lets the cashier retry by hand', async () => {
      vi.useFakeTimers();
      requireFiscal();
      fiscalAnswers(() => {
        throw unknown503();
      });
      await closeBillWithCard();
      expect(host.textContent).toContain('Pokušavam ponovo 1/3');

      await click(button('Otkaži'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(fiscalCalls()).toHaveLength(1);
      expect(host.textContent).not.toContain('Pokušavam ponovo');
      expect(button('Pokušaj ponovo (fiskalizacija)')).toBeTruthy();
      // The keyboard lands on the retry action once the progress block (and Otkaži) is gone.
      expect(document.activeElement).toBe(button('Pokušaj ponovo (fiskalizacija)'));
    });

    // The gateway's 423 is a verdict (nothing issued), and plainExpiry tells the cashier whether the
    // licence ran out or the subscription was cancelled. The generic "service unavailable" text
    // would be wrong for both: it invites retrying something that only a renewal can fix.
    it.each([
      ['a plain expiry', true, 'Licenca je istekla', 'pretplata je otkazana'],
      ['a cancelled subscription', false, 'pretplata je otkazana', 'Licenca je istekla'],
    ])('a 423 licence lock on the sale receipt says %s', async (_n, plainExpiry, shown, hidden) => {
      requireFiscal();
      fiscalAnswers(() => {
        throw Object.assign(new Error('423'), {
          isAxiosError: true,
          response: {
            status: 423,
            // create_fiscal: the fiscal service looked at the bill and refused it.
            data: {
              error: 'Locked',
              reasonCode: 'ENTITLEMENT_EXPIRED',
              plainExpiry,
              requestedAction: 'create_fiscal',
            },
          },
        });
      });
      await closeBillWithCard();
      expect(host.textContent).toContain(shown);
      expect(host.textContent).not.toContain(hidden);
      expect(host.textContent).toContain('Fiskalni račun nije izdat');
      expect(host.textContent).not.toContain('Fiskalizacija trenutno nije dostupna');
      // Under 'required' the screen holds and offers the retry for after the renewal.
      expect(button('Pokušaj ponovo (fiskalizacija)')).toBeTruthy();
      expect(fiscalCalls()).toHaveLength(1); // a 423 is final: no automatic retries
    });

    it('in optional mode a 423 licence lock is reported as not issued, not as unknown', async () => {
      fiscalAnswers(() => {
        throw Object.assign(new Error('423'), {
          isAxiosError: true,
          response: {
            status: 423,
            data: {
              error: 'Locked',
              reasonCode: 'ENTITLEMENT_EXPIRED',
              plainExpiry: true,
              requestedAction: 'create_fiscal',
            },
          },
        });
      });
      await closeBillWithCard(); // compliance mode is 'optional' here
      expect(host.textContent).toContain('Licenca je istekla');
      expect(host.textContent).not.toContain('Ne znamo da li je fiskalni račun');
    });

    // The lock refused the route before the fiscal service ran (an operator list without
    // close_order): a receipt issued earlier was never looked up, so "nije izdat" would be a claim
    // nobody checked. Say so, and point at the list, whichever compliance mode is on.
    it.each([['required'], ['optional']])(
      'a 423 from the lock itself (%s mode) does not claim the receipt was not issued',
      async (mode) => {
        if (mode === 'required') requireFiscal();
        fiscalAnswers(() => {
          throw Object.assign(new Error('423'), {
            isAxiosError: true,
            response: {
              status: 423,
              data: {
                error: 'Locked',
                reasonCode: 'ENTITLEMENT_SUSPENDED',
                requestedAction: 'close_order',
              },
            },
          });
        });
        await closeBillWithCard();
        expect(host.textContent).toContain('Licenca je blokirana');
        expect(host.textContent).toContain('ne znamo da li je fiskalni račun već izdat');
        expect(host.textContent).not.toContain('Fiskalni račun nije izdat');
      }
    );

    it('in optional mode a cancelled wait still offers the retry and does not move on by itself', async () => {
      vi.useFakeTimers();
      fiscalAnswers(() => {
        throw unknown503();
      });
      await closeBillWithCard(); // compliance mode is 'optional' here
      await click(button('Otkaži'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(button('Pokušaj ponovo (fiskalizacija)')).toBeTruthy();
      expect(useCartStore.getState().orderId).toBe(ORDER_ID);
    });

    it('a sale whose receipt fails after the screen was left leaves a warning behind', async () => {
      vi.useFakeTimers();
      useUnfiscalizedStore.setState({ sales: [] });
      fiscalAnswers(() => {
        throw unknown503();
      });
      await closeBillWithCard();
      await act(async () => root.unmount());
      // Still trying: the trace already exists (written before the first request), unconfirmed.
      expect(useUnfiscalizedStore.getState().sales.map((s) => s.orderId)).toEqual([ORDER_ID]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(fiscalCalls()).toHaveLength(4);
      expect(useUnfiscalizedStore.getState().sales.map((s) => s.orderId)).toEqual([ORDER_ID]);
    });

    it('a reload in the middle of fiscalization still leaves a trace (written before the request)', async () => {
      useUnfiscalizedStore.setState({ sales: [] });
      fiscalAnswers(() => new Promise(() => {}) as never); // the request never answers
      await closeBillWithCard();
      const stored = JSON.parse(localStorage.getItem('pos.unfiscalized.sales') ?? '[]');
      expect(stored.map((s: { orderId: string }) => s.orderId)).toEqual([ORDER_ID]);
      expect(stored[0].tenantId).toBeDefined();
    });

    it('a receipt that succeeds clears an earlier warning for the same sale', async () => {
      useUnfiscalizedStore.setState({ sales: [{ orderId: ORDER_ID, message: 'stara' }] });
      await closeBillWithCard(); // the default gateway answer is a succeeded document
      expect(useUnfiscalizedStore.getState().sales).toEqual([]);
    });

    it('the warning names the table, amount and location', async () => {
      vi.useFakeTimers();
      useUnfiscalizedStore.setState({ sales: [] });
      const venueTable = (id: string, number: number) =>
        ({
          id,
          areaId: 'a1',
          number,
          name: null,
          capacity: 4,
          status: 'occupied',
          position: {},
        }) as never;
      useTablesStore.setState({ tables: [venueTable('t7', 7), venueTable('t8', 8)] });
      useCartStore.setState({ tableId: 't7' });
      fiscalAnswers(() => {
        throw unknown503();
      });
      await closeBillWithCard();
      await act(async () => root.unmount());
      // The cashier went back and opened another table while the receipt was still being retried:
      // the warning must still name the table that was PAID, not the one now in the cart.
      useCartStore.setState({ tableId: 't8' });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(useUnfiscalizedStore.getState().sales[0]).toMatchObject({
        orderId: ORDER_ID,
        totalMinor: 10000,
        currency: 'RSD',
        locationId: LOCATION_ID,
        tableLabel: 'Sto 7',
      });
    });

    it('a receipt that succeeds after the screen was left leaves no warning', async () => {
      vi.useFakeTimers();
      useUnfiscalizedStore.setState({ sales: [] });
      fiscalAnswers(
        () => {
          throw unknown503();
        },
        () => ok()
      );
      await closeBillWithCard();
      await act(async () => root.unmount());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(fiscalCalls()).toHaveLength(2);
      expect(useUnfiscalizedStore.getState().sales).toEqual([]);
    });

    it('offers no Otkaži once the next request is on its way, but keeps the progress text', async () => {
      vi.useFakeTimers();
      fiscalAnswers(
        () => {
          throw unknown503();
        },
        () => new Promise(() => {})
      );
      await closeBillWithCard();
      expect(button('Otkaži')).toBeTruthy();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(fiscalCalls()).toHaveLength(2);
      expect(host.textContent).toContain('Pokušavam ponovo 1/3');
      expect([...host.querySelectorAll('button')].map((b) => b.textContent)).not.toContain(
        'Otkaži'
      );
    });

    it('the manual retry shows its own progress and Otkaži, and hides the old failure text', async () => {
      vi.useFakeTimers();
      requireFiscal();
      fiscalAnswers(
        () => {
          throw Object.assign(new Error('500'), { response: { status: 500, data: {} } });
        },
        () => {
          throw unknown503();
        }
      );
      await closeBillWithCard();
      expect(button('Pokušaj ponovo (fiskalizacija)')).toBeTruthy();

      await click(button('Pokušaj ponovo (fiskalizacija)'));
      expect(host.textContent).toContain('Pokušavam ponovo 1/3');
      expect(button('Otkaži')).toBeTruthy();
      expect(host.querySelector('.banner--error')).toBeNull();
      // While a manual try runs, "continue without a receipt" is off: the request on its way may
      // still issue it, and a supervisor skip now invites a second receipt by hand.
      expect(button('Nastavi bez fiskalizacije (supervizor)').disabled).toBe(true);

      await click(button('Otkaži'));
      expect(fiscalCalls()).toHaveLength(2);
      expect(button('Pokušaj ponovo (fiskalizacija)')).toBeTruthy();
    });

    it('a manual retry that finishes after the screen was left does not auto-continue', async () => {
      vi.useFakeTimers();
      requireFiscal();
      let finish!: () => void;
      fiscalAnswers(
        () => {
          throw Object.assign(new Error('500'), { response: { status: 500, data: {} } });
        },
        () =>
          new Promise((resolve) => {
            finish = () => resolve(ok());
          })
      );
      await closeBillWithCard();
      await click(button('Pokušaj ponovo (fiskalizacija)'));

      await act(async () => root.unmount());
      await act(async () => {
        finish();
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(useCartStore.getState().orderId).toBe(ORDER_ID);
    });

    it('still auto-continues under StrictMode (the cleanup/remount must reset the flag)', async () => {
      vi.useFakeTimers();
      fiscalAnswers(() => ok());
      await act(async () => {
        root.render(
          <StrictMode>
            <MemoryRouter initialEntries={['/payment']}>
              <PaymentPage />
            </MemoryRouter>
          </StrictMode>
        );
      });
      await act(async () => {
        await Promise.resolve();
      });
      await click(button('Kartica'));
      await click(button('Plaćeno na terminalu'));
      expect(host.textContent).toContain('Broj računa: INV-1.');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(9000);
      });
      expect(useCartStore.getState().orderId).toBeNull();
    });

    it('does not auto-continue after a screen that was left while the receipt was in flight', async () => {
      vi.useFakeTimers();
      let finish!: () => void;
      const original = gateway.post.getMockImplementation()!;
      gateway.post.mockImplementation(async (url: string, body: Record<string, unknown>) => {
        if (url === '/fiscal/invoices') {
          await new Promise<void>((resolve) => {
            finish = resolve;
          });
        }
        return original(url, body);
      });
      await closeBillWithCard();
      expect(fiscalCalls()).toHaveLength(1);

      await act(async () => root.unmount());
      await act(async () => {
        finish();
        await vi.advanceTimersByTimeAsync(0);
      });
      // 8 s is the auto-continue delay; well past it, reset() must not have run.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(useCartStore.getState().orderId).toBe(ORDER_ID);
    });
  });

  // Final review C1 defence: the fiscal receipt is built from the cart's item lines and the
  // gateway's total. If they disagree (a removed item still in the gateway total), taking the
  // money or issuing the receipt would be wrong either way, so neither is offered.
  describe('when the bill lines do not add up to the gateway total', () => {
    beforeEach(() => {
      // The gateway still counts 10000; the cart shows only the 6000 line.
      useCartStore.setState({
        totalMinor: 6000,
        items: [
          {
            id: 'i1',
            productId: 'p1',
            productName: 'Ćevapi',
            quantity: 1,
            unitPriceMinor: 6000,
            lineTotalMinor: 6000,
            status: 'sent',
            modifiers: [],
            note: null,
          },
        ],
      });
    });

    it('refuses to take a payment and says why', async () => {
      await renderPage();

      expect(host.textContent).toContain('Stavke na kasi i račun se ne slažu');
      const labels = [...host.querySelectorAll('button')].map((b) => b.textContent);
      expect(labels).not.toContain('Naplati gotovinom');
      expect(labels).not.toContain('Plaćeno na terminalu');
      expect(posts(`/orders/${ORDER_ID}/payments`)).toHaveLength(0);
    });

    it('refuses to issue the fiscal receipt for an already paid bill', async () => {
      ledger.payments.push({
        id: 'p-all',
        orderId: ORDER_ID,
        methodType: 'card',
        status: 'captured',
        amountMinor: 10000,
        reference: null,
        cashSessionId: null,
      });
      await renderPage();

      expect(host.textContent).toContain('Stavke na kasi i račun se ne slažu');
      expect([...host.querySelectorAll('button')].map((b) => b.textContent)).not.toContain(
        'Izdaj fiskalni račun'
      );
      expect(posts('/fiscal/invoices')).toHaveLength(0);
    });
  });

  describe('under a licence lock', () => {
    // The lock banner is an error banner too; the payment's own refusal is the other one.
    const OWN_ERROR = '.banner--error:not([data-testid="licence-lock-banner"])';
    const lockedBody = { error: 'Locked', reasonCode: 'ENTITLEMENT_SUSPENDED' };
    const locked = () =>
      Object.assign(new Error('423'), {
        isAxiosError: true,
        response: { status: 423, data: lockedBody },
      });

    beforeEach(() => {
      useLicenceLockStore.getState().clear();
      useLicenceLockStore.getState().report(locked());
    });

    afterEach(() => useLicenceLockStore.getState().clear());

    it('still books a payment on an open bill and closes it', async () => {
      await renderPage();
      expect(useLicenceLockStore.getState().gateway).not.toBeNull();
      await click(button('Kartica'));
      await click(button('Plaćeno na terminalu'));

      expect(posts(`/orders/${ORDER_ID}/payments`)).toHaveLength(1);
      expect(posts('/fiscal/invoices')).toHaveLength(1);
      expect(host.querySelector(OWN_ERROR)).toBeNull();
    });

    it('says why a refused void is refused, in the licence wording, and keeps the payment', async () => {
      ledger.payments.push({
        id: 'p-lock',
        orderId: ORDER_ID,
        methodType: 'card',
        status: 'captured',
        amountMinor: 3000,
        reference: null,
        cashSessionId: null,
      });
      await renderPage();
      gateway.post.mockImplementationOnce(async () => {
        throw locked();
      });
      await click(button('Storniraj'));
      await click(button('Potvrdi storno'));

      const alert = host.querySelector(OWN_ERROR)?.textContent ?? '';
      expect(alert).toContain('Licenca je blokirana: pretplata je suspendovana.');
      expect(alert).toContain('Storniranje uplate trenutno nije dostupno.');
      expect(alert).not.toContain('Locked');
      expect(host.textContent).toContain(`Plaćeno${formatMinor(3000, 'RSD')}`);
    });
  });

  describe('receipt kind (test mode)', () => {
    // Layer the receipt-mode answer over the stock gateway fake.
    const withMode = (mode: Record<string, unknown> | Error) => {
      const base = gateway.get.getMockImplementation()!;
      gateway.get.mockImplementation(async (url: string) => {
        if (url === '/fiscal/receipt-mode') {
          if (mode instanceof Error) throw mode;
          return mode;
        }
        return base(url);
      });
    };
    const canChoose = { trainingMode: true, canChooseNonFiscal: true };
    const payByCard = async () => {
      await click(button('Kartica'));
      await click(button('Plaćeno na terminalu'));
    };

    it('offers no non-fiscal choice and sends no receiptKind when the lookup fails (fail closed)', async () => {
      withMode(new Error('Network Error'));
      await renderPage();
      expect(host.textContent).not.toContain('TEST REŽIM');
      expect(host.textContent).not.toContain('Zatvori nefiskalno');
      await payByCard();
      expect(posts(`/orders/${ORDER_ID}/payments`)[0]).not.toHaveProperty('receiptKind');
      expect(posts('/fiscal/invoices')).toHaveLength(1);
    });

    it('shows no choice in test mode when the server does not allow it', async () => {
      withMode({ trainingMode: true, canChooseNonFiscal: false });
      await renderPage();
      expect(host.textContent).toContain('TEST REŽIM');
      expect(host.textContent).not.toContain('Zatvori nefiskalno');
    });

    it('closes non-fiscal: sends receiptKind, issues no fiscal document, prints the non-fiscal slip', async () => {
      withMode(canChoose);
      await renderPage();
      expect(host.textContent).toContain('TEST REŽIM');
      await click(button('Zatvori nefiskalno'));
      await payByCard();

      expect(posts(`/orders/${ORDER_ID}/payments`)[0]).toMatchObject({ receiptKind: 'non_fiscal' });
      expect(posts('/fiscal/invoices')).toHaveLength(0);
      expect(printReceipt).toHaveBeenCalledWith(
        expect.objectContaining({ receiptKind: 'non_fiscal' })
      );
      expect(host.textContent).toContain('NEFISKALNI');
    });

    it('does not send non_fiscal on a payment that leaves the bill open', async () => {
      withMode(canChoose);
      await renderPage();
      await click(button('Zatvori nefiskalno'));
      await click(button('Kartica'));
      await click(button('Podeli na 3'));
      await click(button('Plaćeno na terminalu'));

      expect(posts(`/orders/${ORDER_ID}/payments`)[0]).not.toHaveProperty('receiptKind');
    });

    it('prints a training receipt when the gateway answers training for a fiscal request', async () => {
      withMode({ trainingMode: true, canChooseNonFiscal: true });
      const base = gateway.post.getMockImplementation()!;
      gateway.post.mockImplementation(async (url: string, body: Record<string, unknown>) => {
        const r = (await base(url, body)) as Record<string, unknown>;
        return url === `/orders/${ORDER_ID}/payments` ? { ...r, receiptKind: 'training' } : r;
      });
      await renderPage();
      await payByCard(); // choice left off: the till asked for a fiscal receipt

      expect(posts(`/orders/${ORDER_ID}/payments`)[0]).not.toHaveProperty('receiptKind');
      expect(posts('/fiscal/invoices')).toHaveLength(1);
      expect(printReceipt).toHaveBeenCalledWith(
        expect.objectContaining({ receiptKind: 'training' })
      );
    });

    // The kind a bill was closed with lives on this device; keep it from leaking between tests.
    afterEach(() => localStorage.removeItem('pos.closedReceiptKinds'));

    const paidInFull = () =>
      ledger.payments.push({
        id: 'p-all',
        orderId: ORDER_ID,
        methodType: 'card',
        status: 'captured',
        amountMinor: 10000,
        reference: null,
        cashSessionId: null,
      });

    it('trusts canChooseNonFiscal on its own, without training mode', async () => {
      withMode({ trainingMode: false, canChooseNonFiscal: true });
      await renderPage();
      expect(host.textContent).toContain('Zatvori nefiskalno');
      expect(host.textContent).not.toContain('TEST REŽIM');
      // Not a test mode, so the note must not claim one.
      expect(host.textContent).not.toContain('Test režim');
    });

    it('a reloaded non-fiscal bill is not fiscalized and its slip stays labelled', async () => {
      withMode(canChoose);
      await renderPage();
      await click(button('Zatvori nefiskalno'));
      await payByCard();
      expect(printReceipt).toHaveBeenCalledTimes(1);

      // Terminal reloaded: the closing answer is gone, the bill is open on the screen as paid.
      vi.clearAllMocks();
      printReceipt.mockResolvedValue(undefined);
      act(() => root.unmount());
      root = createRoot(host);
      await renderPage();
      await click(button('Izdaj fiskalni račun'));

      expect(posts('/fiscal/invoices')).toHaveLength(0);
      expect(printReceipt).toHaveBeenCalledWith(
        expect.objectContaining({ receiptKind: 'non_fiscal' })
      );
      expect(host.textContent).toContain('NEFISKALNI');
    });

    it('a 409 ORDER_CLOSED_NON_FISCAL from the gateway prints the labelled slip, not a bare one', async () => {
      withMode({ trainingMode: false, canChooseNonFiscal: false });
      const base = gateway.post.getMockImplementation()!;
      gateway.post.mockImplementation(async (url: string, body: Record<string, unknown>) => {
        if (url === '/fiscal/invoices') {
          throw conflict({ error: 'x', code: 'ORDER_CLOSED_NON_FISCAL' });
        }
        return base(url, body);
      });
      paidInFull();
      await renderPage(); // nothing remembered: another terminal closed it
      await click(button('Izdaj fiskalni račun'));

      expect(printReceipt).toHaveBeenCalledWith(
        expect.objectContaining({ receiptKind: 'non_fiscal' })
      );
      expect(host.textContent).toContain('NEFISKALNI');
      expect(JSON.parse(localStorage.getItem('pos.unfiscalized.sales') ?? '[]')).toHaveLength(0);
    });

    it('a lost closing answer: the fiscal document itself says training, and the slip says so', async () => {
      withMode(canChoose);
      const base = gateway.post.getMockImplementation()!;
      gateway.post.mockImplementation(async (url: string, body: Record<string, unknown>) => {
        const r = (await base(url, body)) as { document?: Record<string, unknown> };
        return url === '/fiscal/invoices' && r.document
          ? { ...r, document: { ...r.document, receipt_kind: 'training' } }
          : r;
      });
      paidInFull();
      localStorage.removeItem('pos.closedReceiptKinds'); // another terminal closed it: nothing is remembered here
      await renderPage();
      await click(button('Izdaj fiskalni račun'));

      expect(printReceipt).toHaveBeenCalledWith(
        expect.objectContaining({ receiptKind: 'training' })
      );
      expect(JSON.parse(localStorage.getItem('pos.closedReceiptKinds') ?? '{}')).toEqual({
        [ORDER_ID]: 'training',
      });
    });

    it('prints no slip when the kind is unknown and no real receipt came back', async () => {
      withMode(canChoose);
      const base = gateway.post.getMockImplementation()!;
      gateway.post.mockImplementation(async (url: string, body: Record<string, unknown>) => {
        if (url === '/fiscal/invoices') throw new Error('Network Error');
        return base(url, body);
      });
      paidInFull();
      await renderPage();
      await click(button('Izdaj fiskalni račun'));

      expect(printReceipt).not.toHaveBeenCalled();
      expect(host.textContent).toContain('nije poznato da li je račun fiskalni');
    });

    it('says clearly that a switched-on test mode is paused, and shows no test-mode chip', async () => {
      withMode({ trainingMode: false, canChooseNonFiscal: false, trainingSuspended: true });
      await renderPage();
      const note = host.querySelector('[data-testid="training-suspended"]');
      expect(note?.textContent).toContain('Test režim je uključen, ali je pauziran');
      expect(note?.textContent).toContain('PRAVI fiskalni');
      expect(host.textContent).not.toContain('TEST REŽIM');
      // button() throws when the button is missing: that is the absence this asserts.
      expect(() => button('Zatvori nefiskalno')).toThrow('No button');
    });

    it('does not claim new receipts are real where non-fiscal is still on offer', async () => {
      withMode({ trainingMode: false, canChooseNonFiscal: true, trainingSuspended: true });
      await renderPage();
      const note = host.querySelector('[data-testid="training-suspended"]');
      expect(note?.textContent).toContain('Test režim je uključen, ali je pauziran');
      expect(note?.textContent).not.toContain('PRAVI fiskalni');
      expect(button('Zatvori nefiskalno')).toBeTruthy();
    });

    it('prints no unmarked slip while test mode is paused and the kind is unknown', async () => {
      withMode({ trainingMode: false, canChooseNonFiscal: false, trainingSuspended: true });
      const base = gateway.post.getMockImplementation()!;
      gateway.post.mockImplementation(async (url: string, body: Record<string, unknown>) => {
        if (url === '/fiscal/invoices') throw new Error('Network Error');
        return base(url, body);
      });
      paidInFull();
      await renderPage();
      await click(button('Izdaj fiskalni račun'));
      expect(printReceipt).not.toHaveBeenCalled();
    });

    it.each([
      ['an older gateway that sends no field', { trainingMode: true, canChooseNonFiscal: true }],
      ['a normal fiscal location', { trainingMode: false, canChooseNonFiscal: false }],
      [
        'a contradictory answer',
        { trainingMode: true, canChooseNonFiscal: true, trainingSuspended: true },
      ],
    ])('shows no paused-test-mode note for %s', async (_name, mode) => {
      withMode(mode);
      await renderPage();
      expect(host.querySelector('[data-testid="training-suspended"]')).toBeNull();
    });

    it('prints the slip after a retry that finally produces the receipt', async () => {
      withMode(canChoose);
      // 'required' is what holds the screen and offers the retry button.
      const original = gateway.get.getMockImplementation()!;
      gateway.get.mockImplementation(async (url: string) =>
        url === '/fiscal/profiles'
          ? { profiles: [], effectiveComplianceMode: 'required' }
          : original(url)
      );
      const base = gateway.post.getMockImplementation()!;
      let down = true;
      gateway.post.mockImplementation(async (url: string, body: Record<string, unknown>) => {
        if (url === '/fiscal/invoices' && down) throw new Error('Network Error');
        return base(url, body);
      });
      paidInFull();
      await renderPage();
      await click(button('Izdaj fiskalni račun'));
      expect(printReceipt).not.toHaveBeenCalled();

      down = false;
      await click(button('Pokušaj ponovo (fiskalizacija)'));

      expect(printReceipt).toHaveBeenCalledTimes(1);
      expect(host.textContent).not.toContain('nije poznato da li je račun fiskalni');
    });

    it('NON_FISCAL_NOT_ALLOWED: nothing recorded, choice dropped, next tap is a plain fiscal payment', async () => {
      withMode(canChoose);
      const base = gateway.post.getMockImplementation()!;
      let refused = false;
      gateway.post.mockImplementation(async (url: string, body: Record<string, unknown>) => {
        if (url === `/orders/${ORDER_ID}/payments` && body.receiptKind && !refused) {
          refused = true;
          withMode({ trainingMode: false, canChooseNonFiscal: false }); // owner switched it off
          throw conflict({ error: 'x', code: 'NON_FISCAL_NOT_ALLOWED' });
        }
        return base(url, body);
      });
      await renderPage();
      await click(button('Zatvori nefiskalno'));
      await payByCard();

      expect(host.textContent).toContain('naplatite fiskalno');
      expect(host.textContent).not.toContain('Zatvori nefiskalno');
      expect(ledger.payments).toHaveLength(0);
      await click(button('Plaćeno na terminalu'));
      expect(posts(`/orders/${ORDER_ID}/payments`)[1]).not.toHaveProperty('receiptKind');
      expect(posts('/fiscal/invoices')).toHaveLength(1);
    });
  });
});
