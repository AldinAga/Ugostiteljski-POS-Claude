import * as crypto from 'node:crypto';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { GuestOrderStatusService } from '../../src/modules/orders/guest-order-status.controller';
import { InventoryService } from '../../src/modules/inventory/inventory.service';
import { KdsService } from '../../src/modules/kds/kds.service';
import {
  PaymentService,
  paymentIdForIdempotencyKey,
} from '../../src/modules/payments/payment.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Tenant isolation for the routes added or changed since 2026-12-12 that the older specs do not
 * already pin (guest order status, stock-count start, payment capture with a client/derived id,
 * KDS bump). Two real tenants; every assertion asks tenant A for something that belongs to B, and
 * checks the ROW afterwards, so a deleted predicate fails the test.
 *
 * Routes of that window covered elsewhere (see the report): item-balances (split-by-items),
 * force-close (close-requires-payment), guest-request close (guest-requests-v2), warehouse default
 * (warehouse-default), storno threshold get/set/pending/acknowledge (fiscal-location-settings),
 * cogs-margin (cogs-margin). internal/demo-tenants and /internal/jobs are SkipAuth by design.
 */
describe('Tenant isolation of new routes — real SQL', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let guestStatus: GuestOrderStatusService;
  let inventory: InventoryService;
  let payments: PaymentService;
  let kds: KdsService;

  async function seed(label: string) {
    const suffix = `nr-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `Tenant ${suffix}`, slug: `tenant-${suffix}` })
      .returning();
    const [le] = await db
      .insert(schema.legalEntities)
      .values({ tenantId: tenant.id, name: `LE ${suffix}`, isDefault: true })
      .returning();
    const [location] = await db
      .insert(schema.locations)
      .values({ tenantId: tenant.id, legalEntityId: le.id, name: `L ${suffix}`, code: suffix })
      .returning();
    const [area] = await db
      .insert(schema.areas)
      .values({ locationId: location.id, name: 'Sala', code: `a-${suffix}` })
      .returning();
    const [table] = await db
      .insert(schema.tables)
      .values({ areaId: area.id, number: 1, name: 'Sto 1', status: 'available' })
      .returning();
    const [table2] = await db
      .insert(schema.tables)
      .values({ areaId: area.id, number: 2, name: 'Sto 2', status: 'available' })
      .returning();
    const [station] = await db
      .insert(schema.kitchenStations)
      .values({ tenantId: tenant.id, locationId: location.id, code: 'k', name: 'Kuhinja' })
      .returning();
    const [order] = await db
      .insert(schema.orders)
      .values({
        tenantId: tenant.id,
        locationId: location.id,
        tableId: table.id,
        orderNumber: 1,
        businessDate: '2026-12-20',
        status: 'sent',
        totalMinor: 1000,
      })
      .returning();
    const [item] = await db
      .insert(schema.orderItems)
      .values({
        orderId: order.id,
        productName: 'Pljeskavica',
        quantity: 1,
        unitPriceMinor: 1000,
        lineTotalMinor: 1000,
        status: 'sent',
      })
      .returning();
    const [ticket] = await db
      .insert(schema.productionTickets)
      .values({
        tenantId: tenant.id,
        locationId: location.id,
        stationId: station.id,
        sourceOrderId: order.id,
        sourceOrderNumber: 1,
        sourceRoundId: crypto.randomUUID(),
        orderTypeSnapshot: 'dine_in',
        status: 'queued',
      })
      .returning();
    const [ticketItem] = await db
      .insert(schema.productionTicketItems)
      .values({
        productionTicketId: ticket.id,
        sourceOrderItemId: item.id,
        nameSnapshot: 'Pljeskavica',
        quantitySnapshot: 1,
        status: 'queued',
      })
      .returning();
    const [payment] = await db
      .insert(schema.payments)
      .values({
        tenantId: tenant.id,
        locationId: location.id,
        orderId: order.id,
        methodType: 'cash',
        status: 'captured',
        amountMinor: 400,
      })
      .returning();
    const [warehouse] = await db
      .insert(schema.warehouses)
      .values({
        tenantId: tenant.id,
        locationId: location.id,
        name: `W ${suffix}`,
        code: `w-${suffix}`,
      })
      .returning();
    const [stockCount] = await db
      .insert(schema.stockCounts)
      .values({ tenantId: tenant.id, warehouseId: warehouse.id })
      .returning();
    return {
      tenantId: tenant.id as string,
      locationId: location.id as string,
      tableId: table.id as string,
      otherTableId: table2.id as string,
      orderId: order.id as string,
      itemId: item.id as string,
      ticketItemId: ticketItem.id as string,
      paymentId: payment.id as string,
      stockCountId: stockCount.id as string,
    };
  }

  let a: Awaited<ReturnType<typeof seed>>;
  let b: Awaited<ReturnType<typeof seed>>;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    guestStatus = new GuestOrderStatusService(db as any);
    inventory = new InventoryService(db, undefined as never);
    payments = new PaymentService(db);
    kds = new KdsService(db);
    a = await seed('a');
    b = await seed('b');
  }, 300_000);

  afterAll(async () => {
    await closePostgresTestDb();
  });

  describe('GET /guest/orders/:id/status', () => {
    it("a guest of tenant A cannot read tenant B's order, even at B's own table", async () => {
      await expect(
        guestStatus.statusForTable(a.tenantId, b.tableId, b.orderId)
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        guestStatus.statusForTable(a.tenantId, a.tableId, b.orderId)
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it("a guest cannot read another table's order inside the same tenant", async () => {
      await expect(
        guestStatus.statusForTable(b.tenantId, b.otherTableId, b.orderId)
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('still answers the guest for the own table (non-vacuity)', async () => {
      await expect(guestStatus.statusForTable(b.tenantId, b.tableId, b.orderId)).resolves.toEqual({
        orderId: b.orderId,
        orderStatus: 'sent',
        itemCounts: { sent: 1 },
      });
    });
  });

  describe('PATCH /inventory/stock-counts/:id/start', () => {
    it("tenant A cannot start tenant B's stock count", async () => {
      await expect(inventory.startStockCount(b.stockCountId, a.tenantId)).rejects.toBeInstanceOf(
        NotFoundException
      );
      const [row] = await db
        .select()
        .from(schema.stockCounts)
        .where(eq(schema.stockCounts.id, b.stockCountId));
      expect(row.status).toBe('draft');
      expect(row.countedAt).toBeNull();
    });

    it('still starts the own count (non-vacuity)', async () => {
      const row = await inventory.startStockCount(a.stockCountId, a.tenantId);
      expect(row.status).toBe('in_progress');
    });
  });

  describe('POST /payments with a payment id (Idempotency-Key derived or client supplied)', () => {
    it("an id that equals tenant B's payment is a 409 for A, with nothing leaked or written", async () => {
      const before = await db
        .select()
        .from(schema.payments)
        .where(eq(schema.payments.id, b.paymentId));
      await expect(
        payments.capturePayment({
          id: b.paymentId,
          tenantId: a.tenantId,
          locationId: a.locationId,
          orderId: a.orderId,
          amountMinor: 400,
          methodType: 'cash',
        })
      ).rejects.toBeInstanceOf(ConflictException);
      const after = await db
        .select()
        .from(schema.payments)
        .where(eq(schema.payments.id, b.paymentId));
      expect(after).toEqual(before);
      // A's own order keeps only its seeded payment: nothing new was written for A.
      const own = await db
        .select()
        .from(schema.payments)
        .where(eq(schema.payments.orderId, a.orderId));
      expect(own.map((p: { id: string }) => p.id)).toEqual([a.paymentId]);
    });

    it('the same Idempotency-Key in two tenants makes two separate payments', async () => {
      const key = 'shared-key-123';
      const idA = paymentIdForIdempotencyKey(a.tenantId, key);
      const idB = paymentIdForIdempotencyKey(b.tenantId, key);
      expect(idA).not.toBe(idB);
      const base = { amountMinor: 100, methodType: 'cash' as const };
      const pa = await payments.capturePayment({
        ...base,
        id: idA,
        tenantId: a.tenantId,
        locationId: a.locationId,
        orderId: a.orderId,
      });
      const pb = await payments.capturePayment({
        ...base,
        id: idB,
        tenantId: b.tenantId,
        locationId: b.locationId,
        orderId: b.orderId,
      });
      expect(pa.id).toBe(idA);
      expect(pb.id).toBe(idB);
      const rowB = await db.select().from(schema.payments).where(eq(schema.payments.id, idB));
      expect(rowB[0].tenantId).toBe(b.tenantId);
    });
  });

  describe('PATCH /kds/items/:itemId/bump', () => {
    it("tenant A cannot bump tenant B's ticket item, quiet or not", async () => {
      for (const opts of [undefined, { quiet: true }]) {
        await expect(
          kds.bumpItem(
            b.itemId,
            { orderId: b.orderId, toStatus: 'preparing' },
            a.tenantId,
            {},
            opts as any
          )
        ).rejects.toBeInstanceOf(NotFoundException);
      }
      const [row] = await db
        .select()
        .from(schema.productionTicketItems)
        .where(eq(schema.productionTicketItems.id, b.ticketItemId));
      expect(row.status).toBe('queued');
    });

    it('still bumps the own item (non-vacuity)', async () => {
      await kds.bumpItem(a.itemId, { orderId: a.orderId, toStatus: 'preparing' }, a.tenantId);
      const [row] = await db
        .select()
        .from(schema.productionTicketItems)
        .where(eq(schema.productionTicketItems.id, a.ticketItemId));
      expect(row.status).toBe('preparing');
    });
  });
});
