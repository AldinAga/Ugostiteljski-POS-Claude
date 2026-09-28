import { apiClient } from './client';

/**
 * Inventory API, written against the REAL cloud-api contract:
 *   apps/cloud-api/src/modules/inventory/inventory.controller.ts
 *   apps/cloud-api/src/modules/inventory/inventory.service.ts
 *
 * Routes used here:
 *   GET /inventory/reorder-report  ?warehouseId
 *   GET /inventory/warehouses
 *
 * Contract details that matter:
 *  - both handlers scope by `request.tenantId`, which TenancyGuard derives
 *    from the verified bearer token. No tenant is sent from here: the client
 *    has no baked-in tenant any more (it is chosen at login), and a
 *    client-supplied tenant id would not be authorization anyway.
 *  - getReorderReport already filters server-side to `needsReorder` rows only
 *    (`reorderLevel > onHand AND reorderLevel > 0`), so everything returned is
 *    by definition below its minimum. The screen does not re-filter.
 *  - quantities are plain numbers in the product's unit of measure; there is
 *    no money field on this report, so nothing here is a minor-unit value.
 */

export interface ReorderReportRow {
  inventoryProductId: string;
  warehouseId: string | null;
  name: string;
  sku: string | null;
  onHand: number | string | null;
  reorderLevel: number | string | null;
  reorderQuantity: number | string | null;
  needsReorder: boolean;
}

export interface Warehouse {
  id: string;
  name: string;
  isActive?: boolean;
  /** warehouses.location_id; null for a warehouse not tied to one site. */
  locationId?: string | null;
}

/** Warehouses belonging to the location scope ('all' = every warehouse). */
export function warehousesInScope(warehouses: Warehouse[], scope: 'all' | string): Warehouse[] {
  return scope === 'all' ? warehouses : warehouses.filter((w) => w.locationId === scope);
}

/**
 * Narrows reorder rows to the scope's warehouses. The reorder report itself
 * is tenant-wide (no location parameter), so without this a single-location
 * scope would still list every site's shortages.
 */
export function reorderRowsInScope<R extends { warehouseId: string | null }>(
  rows: R[],
  warehouses: Warehouse[],
  scope: 'all' | string
): R[] {
  if (scope === 'all') return rows;
  const ids = new Set(warehousesInScope(warehouses, scope).map((w) => w.id));
  return rows.filter((r) => r.warehouseId !== null && ids.has(r.warehouseId));
}

export const inventoryApi = {
  reorderReport: (params?: { warehouseId?: string }) =>
    apiClient.get<ReorderReportRow[]>('/inventory/reorder-report', {
      params: reportParams(params),
    }),

  warehouses: () => apiClient.get<Warehouse[]>('/inventory/warehouses'),
};

/** Strips an empty warehouse filter ("Svi magacini"). Exported for tests. */
export function reportParams(params?: { warehouseId?: string }): Record<string, unknown> {
  return params?.warehouseId ? { warehouseId: params.warehouseId } : {};
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested in inventoryApi.test.ts)
// ---------------------------------------------------------------------------

/**
 * Drizzle returns numeric/decimal columns as strings over the wire, and the
 * raw-SQL `reorderQuantity`/`onHand` columns come back untyped. Everything is
 * normalised through here so the UI never renders "null" or does string maths.
 */
export function toNumber(value: number | string | null | undefined): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

export type StockUrgency = 'negative' | 'out' | 'low';

/**
 * Mirrors the three thresholds the notification engine itself raises events on
 * (inventory.negative_stock / out_of_stock / low_stock — see
 * inventory.service.ts raiseStockThresholdEvents). Keeping the same boundaries
 * means this screen and the Alerts screen can never disagree about an item.
 */
export function stockUrgency(onHand: number): StockUrgency {
  if (onHand < 0) return 'negative';
  if (onHand <= 0) return 'out';
  return 'low';
}

export function urgencyLabel(urgency: StockUrgency): string {
  switch (urgency) {
    case 'negative':
      return 'Negativno stanje';
    case 'out':
      return 'Nema na stanju';
    case 'low':
    default:
      return 'Ispod minimuma';
  }
}

export function urgencyRank(urgency: StockUrgency): number {
  switch (urgency) {
    case 'negative':
      return 2;
    case 'out':
      return 1;
    case 'low':
    default:
      return 0;
  }
}

export interface NormalizedReorderRow {
  key: string;
  inventoryProductId: string;
  warehouseId: string | null;
  name: string;
  sku: string | null;
  onHand: number;
  reorderLevel: number;
  reorderQuantity: number;
  urgency: StockUrgency;
}

export function normalizeReorderRows(rows: ReorderReportRow[]): NormalizedReorderRow[] {
  return rows.map((row) => {
    const onHand = toNumber(row.onHand);
    return {
      key: `${row.inventoryProductId}:${row.warehouseId ?? 'none'}`,
      inventoryProductId: row.inventoryProductId,
      warehouseId: row.warehouseId,
      name: row.name,
      sku: row.sku,
      onHand,
      reorderLevel: toNumber(row.reorderLevel),
      reorderQuantity: toNumber(row.reorderQuantity),
      urgency: stockUrgency(onHand),
    };
  });
}

/** Worst shortages first: negative stock, then out-of-stock, then biggest gap. */
export function sortReorderRows(rows: NormalizedReorderRow[]): NormalizedReorderRow[] {
  return [...rows].sort((a, b) => {
    const byUrgency = urgencyRank(b.urgency) - urgencyRank(a.urgency);
    if (byUrgency !== 0) return byUrgency;
    const byGap = b.reorderQuantity - a.reorderQuantity;
    if (byGap !== 0) return byGap;
    return a.name.localeCompare(b.name, 'sr-RS');
  });
}

export interface ReorderSummary {
  items: number;
  negative: number;
  outOfStock: number;
  low: number;
}

export function summarizeReorder(rows: NormalizedReorderRow[]): ReorderSummary {
  return rows.reduce<ReorderSummary>(
    (acc, row) => ({
      items: acc.items + 1,
      negative: acc.negative + (row.urgency === 'negative' ? 1 : 0),
      outOfStock: acc.outOfStock + (row.urgency === 'out' ? 1 : 0),
      low: acc.low + (row.urgency === 'low' ? 1 : 0),
    }),
    { items: 0, negative: 0, outOfStock: 0, low: 0 }
  );
}

export default inventoryApi;
