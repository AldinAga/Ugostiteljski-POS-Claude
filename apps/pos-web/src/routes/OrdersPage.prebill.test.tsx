import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';

const cloud = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const gateway = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const printPreBill = vi.hoisted(() => vi.fn());
vi.mock('@/api/client', () => ({ apiClient: cloud }));
vi.mock('@/api/gatewayClient', () => ({ gatewayClient: gateway }));
vi.mock('@/services/print', () => ({ printPreBill }));

import { OrdersPage } from './OrdersPage';
import { useAuthStore, useCartStore, useCatalogStore } from '@/stores';
import { useLicenceLockStore } from '@/stores/licenceLock';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Owner's rule (2026-12-28): a waiter may print a "NIJE FISKALNI RAČUN" pre-bill for an open bill.
 * It only shows what is owed: it books no payment, closes nothing and issues no fiscal document.
 */
const line = (id: string, name: string, quantity: number, unit: number, status = 'sent') => ({
  id,
  productId: `p-${id}`,
  productName: name,
  quantity,
  unitPriceMinor: unit,
  lineTotalMinor: quantity * unit,
  status,
  modifiers: [],
  note: null,
});

// The gateway's ledger for the open bill, as GET /orders/:id/payments answers it.
const ledger = (totalMinor: number, paidMinor = 0, closed = false) => ({
  totalMinor,
  paidMinor,
  remainingMinor: totalMinor - paidMinor,
  closed,
  payments: [],
});

let host: HTMLDivElement;
let root: Root;

const preBillButton = () =>
  [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
    b.textContent?.includes('Predračun')
  );

async function mount() {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={['/orders']}>
        <OrdersPage />
      </MemoryRouter>
    );
  });
}

function openBill(items: ReturnType<typeof line>[]) {
  useCartStore.setState({
    orderId: 'order-1',
    locationId: 'loc-1',
    status: 'open',
    tableLabel: 'Sto 4',
    currency: 'RSD',
    error: null,
    items: items as never,
    totalMinor: items.reduce((s, i) => s + i.lineTotalMinor, 0),
  });
}

beforeEach(() => {
  printPreBill.mockReset();
  gateway.post.mockReset();
  // By default the ledger agrees with the cart and nothing is paid yet.
  gateway.get.mockReset();
  gateway.get.mockImplementation(async () => ledger(useCartStore.getState().totalMinor));
  cloud.post.mockReset();
  useLicenceLockStore.getState().clear();
  useAuthStore.setState({ user: { id: 'emp-1', tenantId: 't-1' } as never, isAuthenticated: true });
  useCatalogStore.setState({
    categories: [],
    products: [],
    loaded: true,
    isLoading: false,
    error: null,
    fetchCatalog: async () => {},
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useLicenceLockStore.getState().clear();
});

describe('OrdersPage pre-bill', () => {
  it('prints the open bill as a pre-bill and touches neither payment nor the bill', async () => {
    printPreBill.mockResolvedValue({ id: 'job-1' });
    openBill([line('a', 'Espreso', 2, 12000), line('b', 'Šljivovica', 1, 24000)]);
    await mount();

    expect(preBillButton()?.textContent).toContain('nije fiskalni račun');
    await act(async () => {
      preBillButton()?.click();
    });

    expect(printPreBill).toHaveBeenCalledTimes(1);
    expect(printPreBill.mock.calls[0][0]).toMatchObject({
      orderId: 'order-1',
      locationId: 'loc-1',
      totalMinor: 48000,
      paidMinor: 0,
      remainingMinor: 48000,
      currency: 'RSD',
      tableLabel: 'Sto 4',
      requestedBy: 'emp-1',
      items: [
        { name: 'Espreso', quantity: 2, unitPriceMinor: 12000, lineTotalMinor: 24000 },
        { name: 'Šljivovica', quantity: 1, unitPriceMinor: 24000, lineTotalMinor: 24000 },
      ],
    });
    // Nothing was paid, fiscalized or closed: no gateway or cloud write at all.
    expect(gateway.post).not.toHaveBeenCalled();
    expect(cloud.post).not.toHaveBeenCalled();
    expect(useCartStore.getState().status).toBe('open');
    expect(host.textContent).toContain('Predračun je poslat na štampač.');
  });

  it('leaves voided lines off the pre-bill', async () => {
    printPreBill.mockResolvedValue({ id: 'job-1' });
    openBill([line('a', 'Espreso', 1, 12000), line('b', 'Pivo', 1, 30000, 'voided')]);
    useCartStore.setState({ totalMinor: 12000 });
    await mount();
    await act(async () => {
      preBillButton()?.click();
    });

    const sent = printPreBill.mock.calls[0][0];
    expect(sent.items.map((i: { name: string }) => i.name)).toEqual(['Espreso']);
    expect(sent.totalMinor).toBe(12000);
  });

  // 480 on the bill, 200 already paid: the guest owes 280, and the pre-bill must say so.
  it('asks for the remainder of a part-paid bill, read from the gateway ledger', async () => {
    printPreBill.mockResolvedValue({ id: 'job-1' });
    openBill([line('a', 'Espreso', 4, 12000)]);
    gateway.get.mockResolvedValue(ledger(48000, 20000));
    await mount();
    await act(async () => {
      preBillButton()?.click();
    });

    expect(gateway.get).toHaveBeenCalledWith('/orders/order-1/payments');
    expect(printPreBill.mock.calls[0][0]).toMatchObject({
      totalMinor: 48000,
      paidMinor: 20000,
      remainingMinor: 28000,
    });
  });

  it.each([
    [
      'the ledger cannot be read',
      () => Promise.reject(new Error('Network Error')),
      'nije moguće pročitati',
    ],
    ['the ledger answers something unreadable', () => Promise.resolve({}), 'nije moguće pročitati'],
    ['the bill is already paid', () => Promise.resolve(ledger(12000, 12000, true)), 'već plaćen'],
    [
      'the ledger and the till disagree on the total',
      () => Promise.resolve(ledger(99000)),
      'se ne slažu',
    ],
  ])('prints nothing when %s', async (_name, answer, text) => {
    openBill([line('a', 'Espreso', 1, 12000)]);
    gateway.get.mockImplementation(answer);
    await mount();
    await act(async () => {
      preBillButton()?.click();
    });

    expect(printPreBill).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Predračun nije odštampan');
    expect(host.textContent).toContain(text);
    expect(host.textContent).not.toContain('Predračun je poslat');
    expect(preBillButton()?.disabled).toBe(false);
  });

  it('says so when nothing printed, instead of claiming success', async () => {
    printPreBill.mockRejectedValue(new Error('Nema podrazumevanog štampača za ovu lokaciju.'));
    openBill([line('a', 'Espreso', 1, 12000)]);
    await mount();
    await act(async () => {
      preBillButton()?.click();
    });

    expect(host.textContent).toContain('Predračun nije odštampan');
    expect(host.textContent).not.toContain('Predračun je poslat');
    // The button is usable again for a retry.
    expect(preBillButton()?.disabled).toBe(false);
  });

  it('names the per-bill limit instead of blaming the printer', async () => {
    printPreBill.mockRejectedValue({ response: { status: 429 } });
    openBill([line('a', 'Espreso', 1, 12000)]);
    await mount();
    await act(async () => {
      preBillButton()?.click();
    });

    expect(host.textContent).toContain('previše pokušaja');
    expect(host.textContent).not.toContain('štampač nije dostupan');
  });

  it('is off for an empty bill, and a second tap while printing sends only one job', async () => {
    openBill([]);
    await mount();
    expect(preBillButton()?.disabled).toBe(true);

    let release!: () => void;
    printPreBill.mockReturnValue(new Promise<void>((resolve) => (release = resolve)));
    act(() => openBill([line('a', 'Espreso', 1, 12000)]));
    await act(async () => {
      preBillButton()?.click();
    });
    await act(async () => {
      preBillButton()?.click();
    });
    expect(printPreBill).toHaveBeenCalledTimes(1);
    await act(async () => release());
  });

  it('stays available under a licence lock: it only shows what is owed', async () => {
    printPreBill.mockResolvedValue({ id: 'job-1' });
    useLicenceLockStore.getState().report({
      isAxiosError: true,
      response: { status: 402, data: { code: 'licence_blocked', reason: 'suspended' } },
    });
    openBill([line('a', 'Espreso', 1, 12000)]);
    await mount();

    expect(preBillButton()?.disabled).toBe(false);
    await act(async () => {
      preBillButton()?.click();
    });
    expect(printPreBill).toHaveBeenCalledTimes(1);
  });
});
