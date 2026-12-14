import { describe, expect, it } from 'vitest';
import {
  buildReorderPurchaseOrder,
  minorToInput,
  parseMinorInput,
  suggestedQuantity,
} from '../reorderDraft';
import type { ReorderReportItem } from '@/types';

const item = (over: Partial<ReorderReportItem>) =>
  ({ onHand: 2, reorderLevel: 10, reorderQuantity: null, ...over }) as ReorderReportItem;
const row = (over = {}) => ({
  inventoryProductId: 'p1',
  warehouseId: 'w1',
  quantity: '8',
  unitCost: '12,50',
  ...over,
});

describe('reorderDraft', () => {
  it('uses the server suggestion, else the shortfall', () => {
    expect(suggestedQuantity(item({ reorderQuantity: '5.000' as unknown as number }))).toBe(5);
    expect(suggestedQuantity(item({}))).toBe(8);
    expect(suggestedQuantity(item({ onHand: 20 }))).toBe(0);
  });

  it('parses money into integer minor units without floats', () => {
    expect(parseMinorInput('12,50')).toBe(1250);
    expect(parseMinorInput('12.5')).toBe(1250);
    expect(parseMinorInput('0,07')).toBe(7);
    expect(parseMinorInput('12,505')).toBeNull();
    expect(parseMinorInput('')).toBeNull();
    expect(minorToInput(1205)).toBe('12,05');
  });

  it('builds the DTO with one warehouse and integer cost', () => {
    const r = buildReorderPurchaseOrder({ tenantId: 't', supplierId: 's', rows: [row()] });
    expect(r).toEqual({
      ok: true,
      dto: {
        tenantId: 't',
        supplierId: 's',
        warehouseId: 'w1',
        lines: [{ inventoryProductId: 'p1', quantity: 8, unitCostMinor: 1250 }],
      },
    });
  });

  it('rejects missing supplier, mixed warehouses, bad quantity and missing price', () => {
    const b = (supplierId: string, rows: ReturnType<typeof row>[]) =>
      buildReorderPurchaseOrder({ tenantId: 't', supplierId, rows });
    expect(b('', [row()]).ok).toBe(false);
    expect(b('s', []).ok).toBe(false);
    expect(b('s', [row(), row({ warehouseId: 'w2' })]).ok).toBe(false);
    expect(b('s', [row({ quantity: '0' })]).ok).toBe(false);
    expect(b('s', [row({ unitCost: '' })]).ok).toBe(false);
  });
});
