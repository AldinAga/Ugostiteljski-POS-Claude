import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const cloud = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const gateway = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: cloud }));
vi.mock('@/api/gatewayClient', () => ({ gatewayClient: gateway }));

import { RecentReceipts } from './RecentReceipts';
import { payOutCash } from './CashOutAction';
import { __resetComplianceModeCacheForTests, tenderKind } from '@/services/fiscal';
import type { FiscalDocumentListItem } from '@/services/fiscal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * The cash payout of a storno is offered only when the document says it was paid in cash. The
 * cashier never picks the tender by hand: a card, mixed or unknown tender is never paid out of
 * the drawer silently (owner decision 2026-12-08).
 */

const ALL = ['pos.payments.refund', 'pos.fiscal.copy', 'pos.fiscal.advance'];
const CASH = [{ paymentType: 'Cash', amountMinor: 12000 }];
const CARD = [{ paymentType: 'Card', amountMinor: 12000 }];
const MIXED = [
  { paymentType: 'Cash', amountMinor: 5000 },
  { paymentType: 'Card', amountMinor: 7000 },
];

function refundRow(payments: unknown): FiscalDocumentListItem {
  return {
    id: 'r1',
    tenant_id: 't',
    location_id: 'loc-1',
    order_id: 'order-1',
    invoice_type: 'Normal',
    transaction_type: 'Refund',
    total_amount_minor: 12000,
    invoice_number: 'ST-1',
    sdc_date_time: '2026-12-08T10:00:00.000Z',
    referent_document_number: 'ABCD-1',
    status: 'succeeded',
    last_error: null,
    created_at: '2026-12-08T10:00:00.000Z',
    completed_at: '2026-12-08T10:00:01.000Z',
    refundedBy: null,
    ...(payments === undefined ? {} : { payments }),
  } as FiscalDocumentListItem;
}

let host: HTMLDivElement;
let root: Root;
let listed: FiscalDocumentListItem[];

async function mount() {
  await act(async () => {
    root.render(
      <RecentReceipts locationId="loc-1" currency="RSD" employeeId="emp-1" permissions={ALL} />
    );
  });
}
const button = (label: string) =>
  [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === label);
async function click(label: string) {
  const b = button(label);
  if (!b) throw new Error(`No button ${label} in: ${host.textContent}`);
  await act(async () => {
    b.click();
  });
}

beforeEach(() => {
  localStorage.clear();
  listed = [];
  gateway.get.mockReset();
  gateway.post.mockReset();
  cloud.get.mockReset();
  cloud.post.mockReset();
  __resetComplianceModeCacheForTests();
  gateway.get.mockImplementation(async (url: string) =>
    url === '/fiscal/profiles'
      ? { profiles: [], effectiveComplianceMode: 'optional' }
      : { documents: listed }
  );
  cloud.get.mockImplementation(async (url: string) =>
    url === '/payments/cash-sessions'
      ? { items: [{ id: 'shift-1', status: 'open' }] }
      : { items: [] }
  );
  cloud.post.mockResolvedValue({});
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('tenderKind', () => {
  it('classifies the wire forms, and anything it cannot read as unknown', () => {
    expect(tenderKind(CASH, 12000)).toBe('cash-only');
    expect(tenderKind(JSON.stringify(CASH), 12000)).toBe('cash-only');
    expect(tenderKind(CARD, 12000)).toBe('non-cash');
    expect(tenderKind(MIXED, 12000)).toBe('mixed');
    for (const unreadable of [null, undefined, [], 'not json', [{ paymentType: 'Cash' }], 5]) {
      expect(tenderKind(unreadable, 12000)).toBe('unknown');
    }
  });

  it('cash-only needs the Cash lines to add up to the document total, else unknown', () => {
    const split = [
      { paymentType: 'Cash', amountMinor: 5000 },
      { paymentType: 'Cash', amountMinor: 7000 },
    ];
    expect(tenderKind(split, 12000)).toBe('cash-only');
    expect(tenderKind(CASH, 12001)).toBe('unknown');
    expect(tenderKind(CASH, 11999)).toBe('unknown');
    expect(tenderKind(split, 7000)).toBe('unknown');
    expect(tenderKind(JSON.stringify(CASH), 5000)).toBe('unknown');
    expect(tenderKind(CASH, Number.NaN)).toBe('unknown');
    expect(tenderKind(CASH, 120.5)).toBe('unknown');
  });
});

describe('payOutCash guard', () => {
  it('refuses card, mixed and unknown-without-confirmation: the payout never runs', async () => {
    for (const [kind, confirmed] of [
      ['non-cash', false],
      ['non-cash', true],
      ['mixed', false],
      ['mixed', true],
      ['unknown', false],
    ] as const) {
      const run = vi.fn(async () => {});
      expect(await payOutCash(kind, confirmed, run)).toBe(false);
      expect(run).not.toHaveBeenCalled();
    }
  });

  it('allows cash-only, and unknown only once confirmed', async () => {
    for (const [kind, confirmed] of [
      ['cash-only', false],
      ['cash-only', true],
      ['unknown', true],
    ] as const) {
      const run = vi.fn(async () => {});
      expect(await payOutCash(kind, confirmed, run)).toBe(true);
      expect(run).toHaveBeenCalledTimes(1);
    }
  });
});

describe('a cash-only list that disagrees with the total is treated as unknown', () => {
  it('offers no one-tap payout and posts nothing', async () => {
    listed = [refundRow([{ paymentType: 'Cash', amountMinor: 11000 }])];
    await mount();
    expect(button('Isplati gotovinu iz kase')).toBeUndefined();
    expect(host.textContent).toContain('Ne znamo kako je račun plaćen');
    expect(cloud.post).not.toHaveBeenCalled();
  });
});

describe('cash payout of a storno follows the document tender', () => {
  it('cash-only: the payout is offered, with no tender question', async () => {
    listed = [refundRow(CASH)];
    await mount();
    expect(button('Isplati gotovinu iz kase')).toBeDefined();
    expect(button('Kartica (van kase)')).toBeUndefined();
    expect(host.textContent).not.toContain('Kako je račun plaćen?');
  });

  it('card: no payout button, an honest note that the refund is done outside the till, nothing posted', async () => {
    listed = [refundRow(CARD)];
    await mount();
    expect(button('Isplati gotovinu iz kase')).toBeUndefined();
    expect(host.textContent).toContain('Račun nije plaćen gotovinom');
    expect(host.textContent).toContain('van kase');
    expect(host.textContent).toContain('U kasi ništa nije evidentirano.');
    expect(cloud.post).not.toHaveBeenCalled();
  });

  it('mixed: no payout button and it names the non-cash part as done outside the till', async () => {
    listed = [refundRow(MIXED)];
    await mount();
    expect(button('Isplati gotovinu iz kase')).toBeUndefined();
    expect(host.textContent).toContain('više načina');
    expect(host.textContent).toContain('van kase');
    expect(cloud.post).not.toHaveBeenCalled();
  });

  it('a non-cash tender never touches the cash register: no shift is even read', async () => {
    listed = [refundRow(CARD)];
    await mount();
    expect(cloud.get).not.toHaveBeenCalled();
  });

  it('unknown tender: no one-tap payout; it needs an explicit confirmation naming the amount', async () => {
    listed = [refundRow(undefined)];
    await mount();
    expect(host.textContent).toContain('Ne znamo kako je račun plaćen');
    expect(button('Isplati gotovinu iz kase')).toBeUndefined();
    await click('Plaćeno gotovinom — isplati iz kase…');
    expect(cloud.post).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Potvrđujem da je račun plaćen isključivo gotovinom');
    expect(host.textContent).toContain('120,00');
    await click('Potvrdi isplatu');
    expect(cloud.post).toHaveBeenCalledTimes(1);
    expect(cloud.post.mock.calls[0][1]).toMatchObject({
      type: 'refund',
      amountMinor: 12000,
      idempotencyKey: 'fiscal-refund-cashout:r1',
    });
  });

  it('unknown tender: declining the confirmation posts nothing', async () => {
    listed = [refundRow(null)];
    await mount();
    await click('Plaćeno gotovinom — isplati iz kase…');
    await click('Odustani');
    expect(cloud.post).not.toHaveBeenCalled();
    expect(button('Potvrdi isplatu')).toBeUndefined();
  });

  it('a local "card" choice left by the old screen cannot hide a cash payout the document allows', async () => {
    localStorage.setItem('pos.fiscal.cashout.r1', 'card');
    listed = [refundRow(CASH)];
    await mount();
    expect(button('Isplati gotovinu iz kase')).toBeDefined();
  });
});

describe('the cash-out carries an idempotency key derived from the storno document', () => {
  it('sends the same key on a repeated attempt, so the cloud can answer with the first movement', async () => {
    listed = [refundRow(CASH)];
    cloud.post.mockRejectedValueOnce(new Error('timeout'));
    await mount();
    await click('Isplati gotovinu iz kase');
    expect(host.textContent).toContain('Povraćaj novca nije evidentiran');
    await click('Isplati gotovinu iz kase');
    expect(cloud.post).toHaveBeenCalledTimes(2);
    expect(cloud.post.mock.calls[0][1].idempotencyKey).toBe('fiscal-refund-cashout:r1');
    expect(cloud.post.mock.calls[1][1].idempotencyKey).toBe('fiscal-refund-cashout:r1');
  });
});

describe('a payout whose answer never came has an unknown outcome', () => {
  const gatewayTimeout = {
    isAxiosError: true,
    response: { status: 504, data: { code: 'CLOUD_UNREACHABLE' } },
  };
  const noAnswer = { isAxiosError: true, code: 'ECONNABORTED', message: 'timeout of 30000ms' };

  const serverSide = (status: number) => ({
    isAxiosError: true,
    response: { status, data: { message: 'x' } },
  });

  it.each([
    ['a gateway 504', gatewayTimeout],
    ['a cloud-proxy 502 (reset after the write)', serverSide(502)],
    ['a 500', serverSide(500)],
    ['a 503', serverSide(503)],
    ['a timeout with no answer', noAnswer],
  ])(
    '%s: says the outcome is unknown, asks to check first, and repeats with the same key',
    async (_name, failure) => {
      listed = [refundRow(CASH)];
      cloud.post.mockRejectedValueOnce(failure);
      await mount();
      await click('Isplati gotovinu iz kase');

      // The cloud may well have booked it: "not recorded" would invite a second payout.
      expect(host.textContent).not.toContain('Povraćaj novca nije evidentiran');
      expect(host.textContent).toContain('Ne znamo da li je povraćaj novca evidentiran');
      expect(host.textContent).toContain('Proverite pre ponavljanja');
      expect(button('Isplati gotovinu iz kase')).toBeUndefined();

      await click('Proveri ponovo');
      await click('Isplati gotovinu iz kase');
      expect(cloud.post).toHaveBeenCalledTimes(2);
      expect(cloud.post.mock.calls[0][1].idempotencyKey).toBe('fiscal-refund-cashout:r1');
      expect(cloud.post.mock.calls[1][1].idempotencyKey).toBe('fiscal-refund-cashout:r1');
    }
  );

  it('a reused key on another shift means the payout already exists: recorded, not a failure', async () => {
    listed = [refundRow(CASH)];
    cloud.post.mockRejectedValueOnce({
      isAxiosError: true,
      response: {
        status: 409,
        data: { code: 'IDEMPOTENCY_KEY_REUSED', message: 'Isti ključ je već upotrebljen' },
      },
    });
    await mount();
    await click('Isplati gotovinu iz kase');

    // The cashier must learn that the money was already paid out (maybe on an earlier shift) and
    // must not hand it over again from this drawer.
    expect(host.textContent).toContain('Isplata za ovaj storno je već upisana');
    expect(host.textContent).toContain('ranijoj smeni');
    expect(host.textContent).toContain('Ne dajte novac ponovo iz ove fioke');
    expect(host.textContent).not.toContain('nije evidentiran');
    expect(button('Isplati gotovinu iz kase')).toBeUndefined();
    expect(localStorage.getItem('pos.fiscal.cashout.r1')).toBe('cash');
  });

  it('a failed read before the POST does not claim the payout may have been booked', async () => {
    listed = [refundRow(CASH)];
    await mount();
    cloud.get.mockImplementation(async (url: string) => {
      if (url.includes('/movements')) {
        throw { isAxiosError: true, code: 'ECONNABORTED', message: 'timeout' };
      }
      return { items: [{ id: 'shift-1', status: 'open' }] };
    });
    await click('Isplati gotovinu iz kase');

    expect(cloud.post).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Isplata nije poslata');
    expect(host.textContent).not.toContain('možda jeste upisana');
  });

  it('a refusal that carries an answer is still "not recorded"', async () => {
    listed = [refundRow(CASH)];
    cloud.post.mockRejectedValueOnce({
      isAxiosError: true,
      response: { status: 409, data: { message: 'Smena je zatvorena' } },
    });
    await mount();
    await click('Isplati gotovinu iz kase');

    expect(host.textContent).toContain('Povraćaj novca nije evidentiran');
    expect(host.textContent).not.toContain('Ne znamo da li je povraćaj novca evidentiran');
  });
});
