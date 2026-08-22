import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Contract + transform tests for the inventory API layer.
 *
 * Pins the client to the REAL cloud-api surface:
 *   apps/cloud-api/src/modules/inventory/inventory.controller.ts
 *     GET /inventory/reorder-report ?tenantId (REQUIRED) &warehouseId
 *     GET /inventory/warehouses     ?tenantId (REQUIRED)
 *
 * Unlike the analytics controller, these handlers read tenantId from the QUERY
 * STRING, not from request.tenantId — omitting it silently scopes the report
 * to `undefined`, so "did we send tenantId?" is asserted explicitly.
 */

const TENANT = '11111111-2222-3333-4444-555555555555';

const get = vi.fn();

vi.mock('./client', () => ({
  apiClient: { get: (...args: unknown[]) => get(...args) },
}));

// NOTE: the literal is repeated rather than referencing TENANT — vi.mock
// factories are hoisted above const declarations, so closing over one throws
// "Cannot access before initialization".
vi.mock('expo-constants', () => ({
  default: {
    expoConfig: { extra: { defaultTenantId: '11111111-2222-3333-4444-555555555555' } },
  },
}));

import {
  inventoryApi,
  withTenant,
  toNumber,
  stockUrgency,
  urgencyLabel,
  urgencyRank,
  normalizeReorderRows,
  sortReorderRows,
  summarizeReorder,
  ReorderReportRow,
} from './inventoryApi';

function makeRow(overrides: Partial<ReorderReportRow> = {}): ReorderReportRow {
  return {
    inventoryProductId: 'prod-1',
    warehouseId: 'wh-1',
    name: 'Brasno',
    sku: 'BR-001',
    onHand: 2,
    reorderLevel: 10,
    reorderQuantity: 8,
    needsReorder: true,
    ...overrides,
  };
}

beforeEach(() => {
  get.mockReset();
  get.mockResolvedValue([]);
});

describe('inventoryApi endpoints', () => {
  it('calls GET /inventory/reorder-report with the tenant query param', async () => {
    await inventoryApi.reorderReport();
    expect(get).toHaveBeenCalledWith('/inventory/reorder-report', {
      params: { tenantId: TENANT },
    });
  });

  it('adds warehouseId only when one is selected', async () => {
    await inventoryApi.reorderReport({ warehouseId: 'wh-7' });
    expect(get).toHaveBeenCalledWith('/inventory/reorder-report', {
      params: { tenantId: TENANT, warehouseId: 'wh-7' },
    });
  });

  it('calls GET /inventory/warehouses with the tenant query param', async () => {
    await inventoryApi.warehouses();
    expect(get).toHaveBeenCalledWith('/inventory/warehouses', {
      params: { tenantId: TENANT },
    });
  });
});

describe('withTenant', () => {
  it('falls back to the build-time tenant', () => {
    expect(withTenant()).toEqual({ tenantId: TENANT });
  });

  it('lets an explicit tenant override the default', () => {
    expect(withTenant({ tenantId: 'other' })).toEqual({ tenantId: 'other' });
  });

  it('omits an empty warehouse filter', () => {
    expect(withTenant({ warehouseId: '' })).toEqual({ tenantId: TENANT });
  });
});

describe('toNumber', () => {
  it('parses the numeric strings drizzle returns for decimal columns', () => {
    expect(toNumber('12.5')).toBe(12.5);
    expect(toNumber('0')).toBe(0);
  });

  it('passes finite numbers through', () => {
    expect(toNumber(7)).toBe(7);
    expect(toNumber(-3)).toBe(-3);
  });

  it('coerces null/undefined/garbage to 0 instead of rendering NaN', () => {
    expect(toNumber(null)).toBe(0);
    expect(toNumber(undefined)).toBe(0);
    expect(toNumber('abc')).toBe(0);
    expect(toNumber(Number.NaN)).toBe(0);
  });
});

describe('stockUrgency', () => {
  /**
   * These bands must match inventory.service.ts raiseStockThresholdEvents
   * exactly (negative_stock: q < 0, out_of_stock: q <= 0), or this screen and
   * the Alerts feed would disagree about the same product.
   */
  it('classifies negative stock', () => {
    expect(stockUrgency(-1)).toBe('negative');
  });

  it('classifies exactly zero as out of stock, not negative', () => {
    expect(stockUrgency(0)).toBe('out');
  });

  it('classifies any positive remainder as low', () => {
    expect(stockUrgency(0.5)).toBe('low');
    expect(stockUrgency(9)).toBe('low');
  });

  it('ranks negative as the most urgent band', () => {
    expect(urgencyRank('negative')).toBeGreaterThan(urgencyRank('out'));
    expect(urgencyRank('out')).toBeGreaterThan(urgencyRank('low'));
  });

  it('labels every band in Serbian', () => {
    expect(urgencyLabel('negative')).toBe('Negativno stanje');
    expect(urgencyLabel('out')).toBe('Nema na stanju');
    expect(urgencyLabel('low')).toBe('Ispod minimuma');
  });
});

describe('normalizeReorderRows', () => {
  it('normalises string quantities and derives urgency', () => {
    const [row] = normalizeReorderRows([
      makeRow({ onHand: '0', reorderLevel: '10', reorderQuantity: '10' }),
    ]);
    expect(row.onHand).toBe(0);
    expect(row.reorderLevel).toBe(10);
    expect(row.reorderQuantity).toBe(10);
    expect(row.urgency).toBe('out');
  });

  it('builds a key unique per product AND warehouse', () => {
    const rows = normalizeReorderRows([
      makeRow({ inventoryProductId: 'p1', warehouseId: 'w1' }),
      makeRow({ inventoryProductId: 'p1', warehouseId: 'w2' }),
    ]);
    expect(rows[0].key).not.toBe(rows[1].key);
  });

  it('tolerates a null warehouse from the left join', () => {
    const [row] = normalizeReorderRows([makeRow({ warehouseId: null, onHand: null })]);
    expect(row.key).toContain('none');
    expect(row.onHand).toBe(0);
  });
});

describe('sortReorderRows', () => {
  it('puts negative stock first, then out-of-stock, then low', () => {
    const rows = sortReorderRows(
      normalizeReorderRows([
        makeRow({ inventoryProductId: 'low', onHand: 5 }),
        makeRow({ inventoryProductId: 'neg', onHand: -2 }),
        makeRow({ inventoryProductId: 'out', onHand: 0 }),
      ])
    );
    expect(rows.map((row) => row.inventoryProductId)).toEqual(['neg', 'out', 'low']);
  });

  it('breaks ties on the largest shortfall', () => {
    const rows = sortReorderRows(
      normalizeReorderRows([
        makeRow({ inventoryProductId: 'small', onHand: 5, reorderQuantity: 2 }),
        makeRow({ inventoryProductId: 'big', onHand: 5, reorderQuantity: 50 }),
      ])
    );
    expect(rows[0].inventoryProductId).toBe('big');
  });

  it('does not mutate its input', () => {
    const input = normalizeReorderRows([
      makeRow({ inventoryProductId: 'low', onHand: 5 }),
      makeRow({ inventoryProductId: 'neg', onHand: -2 }),
    ]);
    sortReorderRows(input);
    expect(input.map((row) => row.inventoryProductId)).toEqual(['low', 'neg']);
  });
});

describe('summarizeReorder', () => {
  it('counts each urgency band separately', () => {
    const summary = summarizeReorder(
      normalizeReorderRows([
        makeRow({ inventoryProductId: 'a', onHand: -1 }),
        makeRow({ inventoryProductId: 'b', onHand: 0 }),
        makeRow({ inventoryProductId: 'c', onHand: 3 }),
        makeRow({ inventoryProductId: 'd', onHand: 4 }),
      ])
    );
    expect(summary).toEqual({ items: 4, negative: 1, outOfStock: 1, low: 2 });
  });

  it('returns zeroes for a healthy inventory', () => {
    expect(summarizeReorder([])).toEqual({ items: 0, negative: 0, outOfStock: 0, low: 0 });
  });
});
