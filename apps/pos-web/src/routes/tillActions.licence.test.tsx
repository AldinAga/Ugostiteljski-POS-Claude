import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';

const cloud = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const gateway = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: cloud }));
vi.mock('@/api/gatewayClient', () => ({ gatewayClient: gateway }));

import { OrdersPage } from './OrdersPage';
import { RecentReceipts } from '@/features/fiscal/RecentReceipts';
import { __resetComplianceModeCacheForTests } from '@/services/fiscal';
import type { FiscalDocumentListItem } from '@/services/fiscal';
import { useAuthStore, useCartStore, useCatalogStore, type Product } from '@/stores';
import { useLicenceLockStore } from '@/stores/licenceLock';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Every call the till makes to the Site Gateway, and what the gateway's lock answers to it in each
 * licence state, is listed in utils/tillLockRules.json (and replayed against the real lock in
 * apps/site-gateway/src/components/hard-lock-till-actions.test.ts). This test is the till's side:
 * once the till knows the lock, no control may offer a call the gateway answers with 423, and a
 * control for a call the gateway still answers must not be switched off by the lock.
 */
interface Rule {
  id: string;
  label: string;
  method: string;
  path: string;
  answers: Record<string, number>;
}
const rules = JSON.parse(readFileSync(join(__dirname, '../utils/tillLockRules.json'), 'utf8')) as {
  states: string[];
  sources: string[];
  actions: Rule[];
};
const STATES = rules.states;

const answer = (id: string, state: string): number => {
  const rule = rules.actions.find((a) => a.id === id);
  if (!rule) throw new Error(`No rule ${id}`);
  return rule.answers[state] ?? rule.answers.all!;
};

/** The 423 body the gateway's hard lock sends, per state (hard-lock.ts reasonCode / plainExpiry). */
const LOCK_BODY: Record<string, Record<string, unknown>> = {
  expired: { reasonCode: 'ENTITLEMENT_EXPIRED', plainExpiry: true },
  suspended: { reasonCode: 'ENTITLEMENT_SUSPENDED', plainExpiry: false },
  cancelled: { reasonCode: 'ENTITLEMENT_EXPIRED', plainExpiry: false },
  revoked: { reasonCode: 'INSTALLATION_REVOKED', plainExpiry: false },
  missing: { reasonCode: 'ENTITLEMENT_MISSING' },
};
function lockTill(state: string) {
  useLicenceLockStore.getState().report({
    isAxiosError: true,
    response: { status: 423, data: { error: 'Locked', ...LOCK_BODY[state] } },
  });
}

describe('tillLockRules.json', () => {
  it('knows every state this test drives', () => {
    expect([...STATES].sort()).toEqual(Object.keys(LOCK_BODY).sort());
  });

  // A new call to the gateway that nobody listed would escape both tests: its file must be named.
  it('names every source file that writes to the gateway, and only those', () => {
    const root = join(__dirname, '..');
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory()
          ? walk(join(dir, e.name))
          : /\.(ts|tsx)$/.test(e.name) && !/\.test\.|\.d\.ts$/.test(e.name)
            ? [join(dir, e.name)]
            : []
      );
    const writers = walk(root)
      .filter((f) => /gatewayClient\s*\.\s*(post|patch|put|delete)\b/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(root, f).split(sep).join('/'))
      .sort();
    expect(writers).toEqual([...rules.sources].sort());
  });
});

// ---------------------------------------------------------------------------- the order screen

const PRODUCT: Product = {
  id: 'p-kafa',
  categoryId: 'cat-1',
  name: 'Domaća kafa',
  basePriceMinor: 19000,
  currency: 'RSD',
  isActive: true,
  displayOrder: 0,
  modifierGroups: [],
};

let host: HTMLDivElement;
let root: Root;

const buttons = () => [...host.querySelectorAll<HTMLButtonElement>('button')];
const byText = (text: string) => buttons().find((b) => b.textContent?.includes(text));
const tile = () => host.querySelector<HTMLButtonElement>('.product-tile');

async function mountOrders() {
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={['/orders']}>
        <OrdersPage />
      </MemoryRouter>
    );
  });
}

beforeEach(() => {
  localStorage.clear();
  cloud.get.mockReset();
  cloud.post.mockReset();
  gateway.get.mockReset();
  gateway.post.mockReset();
  useLicenceLockStore.getState().clear();
  useAuthStore.setState({
    user: { id: 'emp-1', tenantId: 't-1', permissions: ['orders.add_item'] } as never,
    isAuthenticated: true,
  });
  useCartStore.setState({
    orderId: 'order-1',
    status: 'open',
    tableLabel: 'Sto 1',
    error: null,
    items: [
      {
        id: 'i1',
        productId: 'p-kafa',
        productName: 'Domaća kafa',
        quantity: 1,
        unitPriceMinor: 19000,
        lineTotalMinor: 19000,
        status: 'pending',
        modifiers: [],
        note: null,
      },
    ],
  });
  useCatalogStore.setState({
    categories: [{ id: 'cat-1', name: 'Meni', displayOrder: 0, isActive: true }],
    products: [PRODUCT],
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

describe('the order screen, per licence state', () => {
  // Control -> the gateway call it makes. A control not on this list is not covered by the lock.
  const controls: Array<{ rule: string; find: () => HTMLButtonElement | null | undefined }> = [
    { rule: 'add-item', find: () => tile() },
    { rule: 'remove-item', find: () => byText('Ukloni') },
    { rule: 'send-to-kitchen', find: () => byText('Pošalji u kuhinju') },
    { rule: 'take-payment', find: () => byText('Naplati') },
    { rule: 'print-prebill', find: () => byText('Predračun') },
  ];

  it('offers every control while nothing is locked (so the checks below prove something)', async () => {
    await mountOrders();
    for (const c of controls) {
      expect(c.find(), c.rule).toBeTruthy();
      expect(c.find()!.disabled, c.rule).toBe(false);
    }
  });

  describe.each(STATES)('%s', (state) => {
    it.each(controls.map((c) => [c.rule, c] as const))('%s', async (_rule, control) => {
      await mountOrders();
      const before = control.find()!.disabled;
      await act(async () => lockTill(state));
      const el = control.find();
      expect(el, `${control.rule} vanished`).toBeTruthy();
      if (answer(control.rule, state) === 423) {
        expect(el!.disabled, `${control.rule} is offered but the gateway answers 423`).toBe(true);
      } else {
        // The lock must not take away what the gateway still allows.
        expect(el!.disabled, `${control.rule} is switched off but the gateway allows it`).toBe(
          before
        );
      }
    });
  });
});

// ------------------------------------------------------------------------- the recent receipts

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

describe('the recent receipts, per licence state', () => {
  const ALL = ['pos.payments.refund', 'pos.fiscal.copy', 'pos.fiscal.advance'];
  const controls: Array<{ rule: string; text: string }> = [
    { rule: 'fiscal-copy', text: 'Kopija' },
    { rule: 'fiscal-refund', text: 'Storno' },
    { rule: 'fiscal-resend', text: 'Pošalji ponovo' },
    // A new advance is a POST /fiscal/invoices of a kind the fiscal service refuses under a lock.
    { rule: 'fiscal-refund', text: 'Novi avans' },
  ];

  async function mountReceipts() {
    __resetComplianceModeCacheForTests();
    gateway.get.mockImplementation(async (url: string) =>
      url === '/fiscal/profiles'
        ? { profiles: [], effectiveComplianceMode: 'required' }
        : {
            documents: [
              doc(),
              doc({ id: 'doc-2', invoice_number: 'ABCD-2', status: 'failed_terminal' }),
            ],
          }
    );
    await act(async () => {
      root.render(
        <RecentReceipts locationId="loc-1" currency="RSD" employeeId="emp-1" permissions={ALL} />
      );
    });
  }

  // Recording the cash handed back for a storno goes to the cloud, which a locked gateway does not
  // stop: the cashier must still be able to book it.
  describe.each(['none', ...STATES])('cash-out of a storno, lock: %s', (state) => {
    it('is offered on a succeeded cash refund', async () => {
      cloud.get.mockImplementation(async (url: string) => {
        if (url === '/payments/cash-sessions')
          return { items: [{ id: 'shift-1', status: 'open' }] };
        if (url === '/payments/cash-sessions/shift-1/movements') return { items: [] };
        throw new Error(`unexpected cloud GET ${url}`);
      });
      __resetComplianceModeCacheForTests();
      gateway.get.mockImplementation(async (url: string) =>
        url === '/fiscal/profiles'
          ? { profiles: [], effectiveComplianceMode: 'required' }
          : {
              documents: [
                doc({
                  id: 'r1',
                  transaction_type: 'Refund',
                  invoice_number: 'ST-1',
                  referent_document_number: 'ABCD-1',
                  payments: [{ paymentType: 'Cash', amountMinor: 12000 }],
                }),
              ],
            }
      );
      await act(async () => {
        root.render(
          <RecentReceipts locationId="loc-1" currency="RSD" employeeId="emp-1" permissions={ALL} />
        );
      });
      if (state !== 'none') await act(async () => lockTill(state));

      expect(byText('Isplati gotovinu iz kase')).toBeTruthy();
    });
  });

  it('offers every control while nothing is locked', async () => {
    await mountReceipts();
    for (const c of controls) expect(byText(c.text), c.text).toBeTruthy();
  });

  describe.each(STATES)('%s', (state) => {
    it.each(controls.map((c) => [c.text, c] as const))('%s', async (_text, control) => {
      await mountReceipts();
      await act(async () => lockTill(state));
      const el = byText(control.text);
      if (answer(control.rule, state) === 423) {
        // Absent or disabled both count as "not offered".
        expect(!el || el.disabled, `${control.text} is offered but the gateway answers 423`).toBe(
          true
        );
      } else {
        expect(el, `${control.text} is gone but the gateway allows it`).toBeTruthy();
      }
    });
  });
});
