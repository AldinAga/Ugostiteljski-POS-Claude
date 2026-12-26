import { and, eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { CogsMarginService } from '../../src/modules/analytics/cogs-margin.service';
import { FiscalMirrorService } from '../../src/modules/fiscal/fiscal-mirror.service';
import { InventoryService } from '../../src/modules/inventory/inventory.service';
import { closeOrderIfFullyPaid } from '../../src/modules/orders/close-order';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Reversal of the COGS snapshot on a full-bill storno. Real SQL on purpose: the reversal claim,
 * the tenant predicates and the restock arithmetic are only evaluated by an engine.
 */
describe('COGS reversal on a full-bill storno (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let inventory: InventoryService;
  let margin: CogsMarginService;
  let mirror: FiscalMirrorService;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    inventory = new InventoryService(db as any, undefined as any);
    margin = new CogsMarginService(db as any);
    mirror = new FiscalMirrorService(db as any, inventory);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  /** One closed bill: 2 portions, each uses 0.5 kg of an ingredient costing 400 minor per kg. */
  async function closedBill(
    disposition: 'written_off' | 'restocked' = 'written_off',
    withRecipe = true
  ) {
    const suffix = `cr-${crypto.randomUUID()}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `T ${suffix}`, slug: suffix })
      .returning();
    const tenantId = tenant!.id as string;
    const [le] = await db
      .insert(schema.legalEntities)
      .values({ tenantId, name: `LE ${suffix}`, isDefault: true })
      .returning();
    const [location] = await db
      .insert(schema.locations)
      .values({ tenantId, legalEntityId: le!.id, name: `L ${suffix}`, code: suffix })
      .returning();
    const locationId = location!.id as string;
    const [wh] = await db
      .insert(schema.warehouses)
      .values({ tenantId, locationId, name: 'W', code: suffix })
      .returning();
    const [kg] = await db
      .insert(schema.unitsOfMeasure)
      .values({
        tenantId,
        code: `kg-${suffix}`,
        name: 'kg',
        abbreviation: 'kg',
        type: 'weight',
        isBaseUnit: true,
      } as any)
      .returning();
    const [ing] = await db
      .insert(schema.inventoryProducts)
      .values({
        tenantId,
        unitOfMeasureId: kg!.id,
        name: 'Meso',
        sku: `m-${suffix}`,
        defaultCostMinor: 0,
      })
      .returning();
    await db.insert(schema.inventoryLevels).values({
      tenantId,
      warehouseId: wh!.id,
      inventoryProductId: ing!.id,
      quantityOnHand: '100',
      averageCostMinor: 400,
      averageCostMicro: 400_000_000n,
    });
    const [product] = await db
      .insert(schema.products)
      .values({
        tenantId,
        name: 'Gulas',
        sku: `g-${suffix}`,
        basePriceMinor: 500,
        refundDisposition: disposition,
      })
      .returning();
    if (withRecipe) {
      await db.insert(schema.productIngredients).values({
        tenantId,
        productId: product!.id,
        inventoryProductId: ing!.id,
        quantityPerUnit: '0.5',
        unitOfMeasureId: kg!.id,
      });
    }
    const [order] = await db
      .insert(schema.orders)
      .values({
        tenantId,
        locationId,
        orderNumber: Math.floor(Math.random() * 1_000_000_000),
        businessDate: '2026-12-10',
        status: 'open',
        totalMinor: 1000,
        paidMinor: 1000,
      } as any)
      .returning();
    const [item] = await db
      .insert(schema.orderItems)
      .values({
        orderId: order!.id,
        productId: product!.id,
        productName: 'Gulas',
        quantity: 2,
        lineTotalMinor: 1000,
        status: 'served' as any,
      })
      .returning();
    await db.transaction((tx) =>
      closeOrderIfFullyPaid(tx, { orderId: order!.id, tenantId, inventory })
    );
    const w = {
      tenantId,
      locationId,
      orderId: order!.id as string,
      itemId: item!.id as string,
      warehouseId: wh!.id as string,
      ingredientId: ing!.id as string,
      productId: product!.id as string,
    };
    return w;
  }
  type Bill = Awaited<ReturnType<typeof closedBill>>;

  const onHand = async (b: Bill) =>
    Number(
      (
        await db
          .select({ q: schema.inventoryLevels.quantityOnHand })
          .from(schema.inventoryLevels)
          .where(
            and(
              eq(schema.inventoryLevels.tenantId, b.tenantId),
              eq(schema.inventoryLevels.warehouseId, b.warehouseId)
            )
          )
      )[0]!.q
    );
  const cogsRows = (b: Bill) =>
    db
      .select()
      .from(schema.orderItemCogs)
      .where(
        and(
          eq(schema.orderItemCogs.tenantId, b.tenantId),
          eq(schema.orderItemCogs.orderId, b.orderId)
        )
      );
  const reverse = (b: Bill, refundTotalMinor = 1000, tenantId = b.tenantId) =>
    inventory.reverseOrderCogs({
      tenantId,
      orderId: b.orderId,
      refundTotalMinor,
      sourceRef: 'doc-1',
    });

  it('restocked: cancels the snapshot at its own price and puts the goods back, once', async () => {
    const b = await closedBill('restocked');
    expect(await onHand(b)).toBe(99);

    // The live average moves after the sale; the reversal must still use the frozen price.
    await db
      .update(schema.inventoryLevels)
      .set({ averageCostMinor: 900, averageCostMicro: 900_000_000n })
      .where(eq(schema.inventoryLevels.warehouseId, b.warehouseId));

    const first = await reverse(b);
    expect(first).toMatchObject({ result: 'reversed', reversedItems: 1, restockedLines: 1 });
    expect(await onHand(b)).toBe(100);

    const rows = await cogsRows(b);
    const sale = rows.find((r) => r.kind === 'sale')!;
    const rev = rows.find((r) => r.kind === 'reversal')!;
    expect(sale.cogsMinor).toBe(400n);
    expect(rev).toMatchObject({
      reversesId: sale.id,
      disposition: 'restocked',
      quantitySold: -2,
      cogsMinor: -400n,
    });

    const moves = await db
      .select()
      .from(schema.inventoryMovements)
      .where(
        and(
          eq(schema.inventoryMovements.tenantId, b.tenantId),
          eq(schema.inventoryMovements.type, 'return_in')
        )
      );
    expect(moves).toHaveLength(1);
    expect(moves[0]!.unitCostMinor).toBe(400);

    // Replay and a second refund document for the same bill write nothing more.
    expect((await reverse(b)).result).toBe('already_reversed');
    expect(await onHand(b)).toBe(100);
    expect((await cogsRows(b)).length).toBe(2);
  });

  it('written_off: the stock stays down, revenue leaves and the cost stays as a loss', async () => {
    const b = await closedBill('written_off');
    expect((await reverse(b)).restockedLines).toBe(0);
    expect(await onHand(b)).toBe(99);

    const report = await margin.report({
      tenantId: b.tenantId,
      locationId: b.locationId,
      groupBy: 'period',
    });
    expect(report.rows[0]).toMatchObject({
      revenueMinor: '0',
      cogsNetMinor: '400',
      marginMinor: '-400',
    });
    expect(report.refundWriteOffMinor).toBe('400');
    expect(report.refunded).toEqual({ items: 1, revenueMinor: '1000' });
  });

  it('restocked: revenue and cost both leave, the bill is neutral', async () => {
    const b = await closedBill('restocked');
    await reverse(b);
    const report = await margin.report({
      tenantId: b.tenantId,
      locationId: b.locationId,
      groupBy: 'period',
    });
    expect(report.rows[0]).toMatchObject({
      revenueMinor: '0',
      cogsNetMinor: '0',
      marginMinor: '0',
    });
    expect(report.refundWriteOffMinor).toBe('0');
  });

  it('a refund smaller than the bill books nothing and shows up as a partial refund', async () => {
    const b = await closedBill('restocked');
    const r = await reverse(b, 999);
    expect(r).toMatchObject({ result: 'partial_not_booked', reversedItems: 0 });
    expect(await onHand(b)).toBe(99);
    expect((await cogsRows(b)).every((x) => x.kind === 'sale')).toBe(true);

    await db.insert(schema.fiscalDocuments).values({
      tenantId: b.tenantId,
      locationId: b.locationId,
      gatewayDocumentId: `gw-${crypto.randomUUID()}`,
      orderId: b.orderId,
      invoiceType: 'Normal',
      transactionType: 'Refund',
      status: 'succeeded',
      totalAmountMinor: 300,
      invoiceNumber: 'AB-PART-1',
      issuedAt: new Date(),
    } as any);
    const report = await margin.report({
      tenantId: b.tenantId,
      locationId: b.locationId,
      groupBy: 'period',
    });
    expect(report.coverageWarning?.partialRefunds).toEqual({ documents: 1, amountMinor: '300' });
    expect(report.rows[0]).toMatchObject({ cogsNetMinor: '400' });
  });

  it('never reverses another tenant bill', async () => {
    const a = await closedBill('restocked');
    const other = await closedBill('restocked');
    const r = await reverse(a, 1000, other.tenantId);
    expect(r.result).toBe('order_not_closed');
    expect(await onHand(a)).toBe(99);
    expect((await cogsRows(a)).every((x) => x.kind === 'sale')).toBe(true);
  });

  it('a succeeded full Refund document mirrored from the gateway reverses the bill, replays do not repeat it', async () => {
    const b = await closedBill('restocked');
    const payload = {
      id: `gw-${crypto.randomUUID()}`,
      tenant_id: b.tenantId,
      location_id: b.locationId,
      order_id: b.orderId,
      invoice_type: 'Normal',
      transaction_type: 'Refund',
      total_amount_minor: 1000,
      status: 'succeeded',
      invoice_number: 'AB-1',
      completed_at: new Date().toISOString(),
    };
    expect((await mirror.apply(b.tenantId, 'fiscal.document.created', payload)).result).toBe(
      'stored'
    );
    expect(await onHand(b)).toBe(100);
    expect((await mirror.apply(b.tenantId, 'fiscal.document.created', payload)).result).toBe(
      'unchanged'
    );
    expect(await onHand(b)).toBe(100);
    expect((await cogsRows(b)).length).toBe(2);
  });

  it('an unknown cost stays unknown in the reversal: null, never 0', async () => {
    const b = await closedBill('written_off', false);
    expect((await reverse(b)).result).toBe('reversed');
    const rev = (await cogsRows(b)).find((r) => r.kind === 'reversal')!;
    expect(rev.costStatus).toBe('no_recipe');
    expect(rev.cogsMinor).toBeNull();
  });

  it('a refund document stored while stock was unavailable is reversed when it is delivered again', async () => {
    const b = await closedBill('restocked');
    const payload = {
      id: `gw-${crypto.randomUUID()}`,
      tenant_id: b.tenantId,
      location_id: b.locationId,
      order_id: b.orderId,
      invoice_type: 'Normal',
      transaction_type: 'Refund',
      total_amount_minor: 1000,
      status: 'succeeded',
      invoice_number: 'AB-3',
      completed_at: new Date().toISOString(),
    };
    const withoutStock = new FiscalMirrorService(db as any);
    expect((await withoutStock.apply(b.tenantId, 'fiscal.document.created', payload)).result).toBe(
      'stored'
    );
    expect(await onHand(b)).toBe(99);

    expect((await mirror.apply(b.tenantId, 'fiscal.document.created', payload)).result).toBe(
      'unchanged'
    );
    expect(await onHand(b)).toBe(100);
  });

  it('a Sale document or a failed Refund never reverses anything', async () => {
    const b = await closedBill('restocked');
    const base = {
      tenant_id: b.tenantId,
      location_id: b.locationId,
      order_id: b.orderId,
      invoice_type: 'Normal',
      total_amount_minor: 1000,
      completed_at: new Date().toISOString(),
    };
    await mirror.apply(b.tenantId, 'fiscal.document.created', {
      ...base,
      id: `gw-${crypto.randomUUID()}`,
      transaction_type: 'Sale',
      status: 'succeeded',
      invoice_number: 'AB-2',
    });
    await mirror.apply(b.tenantId, 'fiscal.document.failed', {
      ...base,
      id: `gw-${crypto.randomUUID()}`,
      transaction_type: 'Refund',
      status: 'failed_terminal',
      last_error: 'boom',
    });
    expect(await onHand(b)).toBe(99);
    expect((await cogsRows(b)).every((x) => x.kind === 'sale')).toBe(true);
  });
});
