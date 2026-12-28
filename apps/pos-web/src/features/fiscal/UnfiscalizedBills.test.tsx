import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const gateway = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/api/gatewayClient', () => ({ gatewayClient: gateway }));
vi.mock('@/api/client', () => ({ apiClient: { get: vi.fn(), post: vi.fn() } }));

import { UnfiscalizedBills } from './UnfiscalizedBills';
import { useUnfiscalizedStore } from '@/stores/unfiscalized';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BILL = {
  orderId: 'order-1',
  tableId: 't1',
  closedAt: '2026-12-28 10:00:00',
  totalMinor: 24000,
};
const ORDER = {
  items: [
    {
      productName: 'Espreso',
      quantity: 2,
      unitPriceMinor: 12000,
      lineTotalMinor: 24000,
      status: 'sent',
    },
    {
      productName: 'Sok',
      quantity: 1,
      unitPriceMinor: 9000,
      lineTotalMinor: 9000,
      status: 'voided',
    },
  ],
};
const SUMMARY = {
  totalMinor: 24000,
  paidMinor: 24000,
  remainingMinor: 0,
  closed: true,
  payments: [{ id: 'p1', methodType: 'cash', amountMinor: 24000, status: 'captured' }],
};

let host: HTMLDivElement;
let root: Root;

const button = (text: string) =>
  [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === text);

async function mount(bills: unknown = { bills: [BILL] }) {
  gateway.get.mockImplementation(async (url: string) => {
    if (url === '/fiscal/unfiscalized') {
      if (bills instanceof Error) throw bills;
      return bills;
    }
    if (url === '/fiscal/profiles') return { profiles: [], effectiveComplianceMode: 'required' };
    if (url === '/orders/order-1/local') return ORDER;
    if (url === '/orders/order-1/payments') return SUMMARY;
    throw new Error(`unexpected GET ${url}`);
  });
  await act(async () => {
    root.render(<UnfiscalizedBills locationId="loc-1" currency="RSD" employeeId="emp-1" />);
  });
}

const issuePosts = () => gateway.post.mock.calls.filter(([url]) => url === '/fiscal/invoices');

beforeEach(() => {
  gateway.get.mockReset();
  gateway.post.mockReset();
  gateway.post.mockResolvedValue({ document: { id: 'd1', status: 'succeeded' } });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('closed bills without a fiscal receipt', () => {
  it('lists each bill with its amount and sends nothing by itself', async () => {
    await mount();
    expect(host.textContent).toContain('Jedan zatvoren račun nema fiskalni račun');
    expect(host.textContent).toMatch(/240,00/);
    expect(button('Fiskalizuj')).toBeTruthy();
    expect(gateway.post).not.toHaveBeenCalled();
  });

  it.each([
    ['an empty list', { bills: [] }],
    ['an older gateway without the route', new Error('Request failed with status code 404')],
    ['a malformed answer', { bills: 'nope' }],
  ])('shows nothing for %s', async (_name, answer) => {
    await mount(answer);
    expect(host.textContent).toBe('');
  });

  it('issues the receipt from the bill and its payments, once, without the voided line', async () => {
    await mount();
    await act(async () => {
      button('Fiskalizuj')!.click();
    });
    expect(issuePosts()).toHaveLength(1);
    expect(issuePosts()[0][1]).toMatchObject({
      locationId: 'loc-1',
      orderId: 'order-1',
      totalAmountMinor: 24000,
      cashier: 'emp-1',
      items: [{ name: 'Espreso', quantity: 2, unitPriceMinor: 12000, totalAmountMinor: 24000 }],
      payments: [{ paymentType: 'Cash', amountMinor: 24000 }],
    });
    // Accepted: the bill leaves the list.
    expect(button('Fiskalizuj')).toBeUndefined();
    expect(host.textContent).toContain('Fiskalni račun izdat.');
  });

  it('an issued receipt also clears the local warning about the bill', async () => {
    useUnfiscalizedStore.getState().add({ orderId: 'order-1', message: 'Račun nije izdat.' });
    await mount();
    await act(async () => {
      button('Fiskalizuj')!.click();
    });
    expect(useUnfiscalizedStore.getState().sales.some((s) => s.orderId === 'order-1')).toBe(false);
  });

  it('a document the gateway gave up on is not reported as sent, and stays on the list', async () => {
    gateway.post.mockResolvedValue({
      document: { id: 'd1', status: 'failed_terminal', last_error: 'rejected' },
    });
    await mount();
    await act(async () => {
      button('Fiskalizuj')!.click();
    });
    expect(host.textContent).toContain('Jedan zatvoren račun nema fiskalni račun');
    expect(host.textContent).not.toContain('Fiskalizacija je poslata');
    expect(host.textContent).not.toContain('Fiskalni račun izdat.');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Nedavni računi');
    // Not a second POST from here: the document exists now.
    expect(button('Fiskalizuj')).toBeUndefined();
    expect(issuePosts()).toHaveLength(1);
  });

  it('a receipt waiting for the PFR leaves the list with an honest note', async () => {
    gateway.post.mockResolvedValue({ document: { id: 'd1', status: 'pending' } });
    await mount();
    await act(async () => {
      button('Fiskalizuj')!.click();
    });
    expect(button('Fiskalizuj')).toBeUndefined();
    expect(host.textContent).not.toContain('Fiskalni račun izdat.');
    expect(host.textContent).toMatch(/kasnije|naknadno|čeka|pokušava/i);
  });

  it('after a lost answer, Osveži brings the button back for a bill that is still listed', async () => {
    gateway.post.mockRejectedValueOnce(new Error('Network Error'));
    await mount();
    await act(async () => {
      button('Fiskalizuj')!.click();
    });
    expect(button('Fiskalizuj')).toBeUndefined();
    // Still listed on the fresh read: the first request did not land, so it may be tried again.
    await act(async () => {
      button('Osveži')!.click();
    });
    expect(button('Fiskalizuj')?.disabled).toBe(false);
    await act(async () => {
      button('Fiskalizuj')!.click();
    });
    expect(issuePosts()).toHaveLength(2);
  });

  it('a double tap sends one request', async () => {
    let release!: (v: unknown) => void;
    gateway.post.mockImplementation(() => new Promise((r) => (release = r)));
    await mount();
    await act(async () => {
      const b = button('Fiskalizuj')!;
      b.click();
      b.click();
    });
    expect(issuePosts()).toHaveLength(1);
    expect(button('Fiskalizacija…')?.disabled).toBe(true);
    await act(async () => release({ document: { id: 'd1', status: 'pending' } }));
  });

  it('after a lost answer the receipt is not sent again until the list is read anew', async () => {
    gateway.post.mockRejectedValue(new Error('Network Error'));
    await mount();
    await act(async () => {
      button('Fiskalizuj')!.click();
    });
    expect(host.textContent).toContain('račun je možda izdat');
    expect(button('Fiskalizuj')).toBeUndefined();
    expect(issuePosts()).toHaveLength(1);

    // The list is read again: the gateway now says it was issued, so the bill is gone.
    gateway.get.mockImplementation(async () => ({ bills: [] }));
    await act(async () => {
      button('Osveži')!.click();
    });
    expect(host.textContent).not.toContain('Jedan zatvoren račun');
    expect(issuePosts()).toHaveLength(1);
  });

  it('a refusal keeps the button for another try, with the reason', async () => {
    gateway.post.mockRejectedValue({
      response: { status: 409, data: { message: 'Račun je već fiskalizovan.' } },
    });
    await mount();
    await act(async () => {
      button('Fiskalizuj')!.click();
    });
    expect(host.textContent).toContain('Račun nije fiskalizovan');
    expect(button('Fiskalizuj')?.disabled).toBe(false);
  });

  it('refuses when the lines and the payments disagree, and sends nothing', async () => {
    await mount();
    gateway.get.mockImplementation(async (url: string) =>
      url === '/orders/order-1/payments' ? { ...SUMMARY, totalMinor: 99000 } : ORDER
    );
    await act(async () => {
      button('Fiskalizuj')!.click();
    });
    expect(host.textContent).toContain('Stavke i uplate računa se ne slažu');
    expect(gateway.post).not.toHaveBeenCalled();
  });

  it('a failed read of the bill sends nothing and allows a retry', async () => {
    await mount();
    gateway.get.mockRejectedValue(new Error('Network Error'));
    await act(async () => {
      button('Fiskalizuj')!.click();
    });
    expect(host.textContent).toContain('nije moguće učitati');
    expect(gateway.post).not.toHaveBeenCalled();
    expect(button('Fiskalizuj')?.disabled).toBe(false);
  });
});
