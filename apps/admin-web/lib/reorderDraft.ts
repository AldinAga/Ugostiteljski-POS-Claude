import type { CreatePurchaseOrderDto, ReorderReportItem } from '@/types';

export interface ReorderDraftRow {
  inventoryProductId: string;
  warehouseId: string;
  /** Raw user input, comma or dot decimal. */
  quantity: string;
  /** Raw user input in major units ("12,50"). */
  unitCost: string;
}

/**
 * Suggested order quantity: the server's shortfall (reorderLevel - onHand), recomputed
 * from the two stock fields when the server value is missing so the form never starts empty.
 */
export function suggestedQuantity(item: ReorderReportItem): number {
  const fromServer = Number(item.reorderQuantity);
  if (item.reorderQuantity != null && Number.isFinite(fromServer)) return Math.max(0, fromServer);
  return Math.max(0, Number(item.reorderLevel) - Number(item.onHand));
}

/** "12,50" | "12.5" | "12" -> 1250 | 1250 | 1200; anything else is null (never guessed). */
export function parseMinorInput(text: string): number | null {
  const m = /^(\d+)(?:[.,](\d{1,2}))?$/.exec(text.trim());
  if (!m) return null;
  return Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0') || 0);
}

/** 1250 -> "12,50" for prefilling an input. */
export function minorToInput(minor: number): string {
  return `${Math.floor(minor / 100)},${String(minor % 100).padStart(2, '0')}`;
}

export function parseQuantityInput(text: string): number | null {
  const normalized = text.trim().replace(',', '.');
  if (!/^\d+(\.\d+)?$/.test(normalized)) return null;
  const n = Number(normalized);
  return n > 0 ? n : null;
}

export type ReorderDraftResult =
  { ok: true; dto: CreatePurchaseOrderDto } | { ok: false; error: string };

/** Validates the selected rows and builds the POST /inventory/purchase-orders body. */
export function buildReorderPurchaseOrder(input: {
  tenantId: string;
  supplierId: string;
  rows: ReorderDraftRow[];
}): ReorderDraftResult {
  const { tenantId, supplierId, rows } = input;
  if (!supplierId) return { ok: false, error: 'Izaberite dobavljača.' };
  if (rows.length === 0) return { ok: false, error: 'Označite barem jednu stavku.' };
  const warehouseIds = new Set(rows.map((r) => r.warehouseId));
  // A purchase order has exactly one receiving warehouse.
  if (warehouseIds.size > 1) {
    return { ok: false, error: 'Označene stavke moraju biti iz istog skladišta.' };
  }
  const lines = [];
  for (const row of rows) {
    const quantity = parseQuantityInput(row.quantity);
    const unitCostMinor = parseMinorInput(row.unitCost);
    if (quantity === null) return { ok: false, error: 'Količina mora biti veća od nule.' };
    if (unitCostMinor === null)
      return { ok: false, error: 'Unesite jediničnu cenu za sve stavke.' };
    lines.push({ inventoryProductId: row.inventoryProductId, quantity, unitCostMinor });
  }
  return { ok: true, dto: { tenantId, supplierId, warehouseId: [...warehouseIds][0], lines } };
}
