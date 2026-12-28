import { and, eq, sql as sqlTag } from 'drizzle-orm';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import * as schema from '../../src/database/schema';
import { InventoryService } from '../../src/modules/inventory/inventory.service';
import { FiscalSettingsService } from '../../src/modules/fiscal/fiscal-settings.service';
import { OrderService } from '../../src/modules/orders/order.service';
import { PaymentService } from '../../src/modules/payments/payment.service';
import { SyncService } from '../../src/modules/sync/sync.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Fiscal training mode, cloud side: the first real fiscal receipt of a location is recorded once and
 * never changed, and the closing payment may say what kind of receipt it was (fiscal, training or
 * non_fiscal) so reports can keep training out of turnover. Real SQL, real SyncService.
 */
describe('Fiscal training closed and receipt kind (real Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  beforeAll(async () => {
    db = await getPostgresTestDb();
  }, 180_000);
  afterAll(async () => {
    await closePostgresTestDb();
  });

  const sync = () => {
    const inventory = new InventoryService(db, undefined as any);
    return new SyncService(
      db,
      new OrderService(db, undefined, inventory),
      new PaymentService(db, undefined, inventory),
      {} as any,
      {} as any
    );
  };

  async function seed(catalogPrice = 98000) {
    const suffix = `pdiff-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `T ${suffix}`, slug: `t-${suffix}` })
      .returning();
    const [le] = await db
      .insert(schema.legalEntities)
      .values({ tenantId: tenant.id, name: `LE ${suffix}`, isDefault: true })
      .returning();
    const [loc] = await db
      .insert(schema.locations)
      .values({
        tenantId: tenant.id,
        legalEntityId: le.id,
        name: `L ${suffix}`,
        code: `l-${suffix}`,
      })
      .returning();
    const [product] = await db
      .insert(schema.products)
      .values({ tenantId: tenant.id, name: 'Rucak', basePriceMinor: catalogPrice })
      .returning();
    const [order] = await db
      .insert(schema.orders)
      .values({
        tenantId: tenant.id,
        locationId: loc.id,
        orderNumber: 1,
        businessDate: '2026-12-23',
        status: 'open',
      })
      .returning();
    return {
      tenantId: tenant.id as string,
      locationId: loc.id as string,
      orderId: order.id as string,
      productId: product.id as string,
    };
  }

  type Seed = Awaited<ReturnType<typeof seed>>;

  const closedEvent = (s: Seed, closedAt: string, firstDocumentId: string) =>
    ({
      eventId: crypto.randomUUID(),
      tenantId: s.tenantId,
      gatewayId: 'gw-test',
      aggregateType: 'fiscal',
      aggregateId: s.locationId,
      eventType: 'fiscal.training_closed',
      occurredAt: new Date().toISOString(),
      payload: { tenantId: s.tenantId, locationId: s.locationId, closedAt, firstDocumentId },
    }) as any;
  const ingest = (s: Seed, event: any) =>
    sync().ingestEvent(s.tenantId, crypto.randomUUID(), event, s.locationId);
  const settings = async (s: Seed) =>
    (
      await db
        .select()
        .from(schema.fiscalLocationSettings)
        .where(
          and(
            eq(schema.fiscalLocationSettings.tenantId, s.tenantId),
            eq(schema.fiscalLocationSettings.locationId, s.locationId)
          )
        )
    )[0];

  it('records the first real receipt once and a later event never changes it', async () => {
    const s = await seed();
    expect((await ingest(s, closedEvent(s, '2026-12-20T10:00:00.000Z', 'doc-1'))).status).toBe(
      'accepted'
    );
    await ingest(s, closedEvent(s, '2026-12-25T10:00:00.000Z', 'doc-2'));
    const row = await settings(s);
    expect(row.fiscalTrainingClosedAt?.toISOString()).toBe('2026-12-20T10:00:00.000Z');
    expect(row.fiscalTrainingFirstDocumentId).toBe('doc-1');
    expect(row.version).toBe(0);
  });

  it('writes only the device location and tenant: another restaurant stays open', async () => {
    const a = await seed();
    const b = await seed();
    await ingest(a, closedEvent(a, '2026-12-20T10:00:00.000Z', 'doc-1'));
    expect(await settings(b)).toBeUndefined();
  });

  it('a senseless closedAt is rejected and writes nothing', async () => {
    const s = await seed();
    const result = await ingest(s, closedEvent(s, 'not a date', 'doc-1'));
    expect(result.status).toBe('rejected');
    expect(await settings(s)).toBeUndefined();
  });

  const paymentEvent = (s: Seed, receiptKind?: string) =>
    ({
      eventId: crypto.randomUUID(),
      tenantId: s.tenantId,
      gatewayId: 'gw-test',
      aggregateType: 'order',
      aggregateId: s.orderId,
      eventType: 'order.payment_recorded.offline',
      occurredAt: new Date().toISOString(),
      payload: {
        clientOrderId: s.orderId,
        clientPaymentId: crypto.randomUUID(),
        locationId: s.locationId,
        methodType: 'cash',
        amountMinor: 98000,
        ...(receiptKind ? { receiptKind } : {}),
      },
    }) as any;
  const addItem = async (s: Seed) =>
    ingest(s, {
      eventId: crypto.randomUUID(),
      tenantId: s.tenantId,
      gatewayId: 'gw-test',
      aggregateType: 'order',
      aggregateId: s.orderId,
      eventType: 'order.item_added.offline',
      occurredAt: new Date().toISOString(),
      payload: {
        clientOrderId: s.orderId,
        clientItemId: crypto.randomUUID(),
        productId: s.productId,
        productName: 'Rucak',
        quantity: 1,
        unitPriceMinor: 98000,
      },
    } as any);
  const kindOf = async (s: Seed) =>
    (await db.select().from(schema.orders).where(eq(schema.orders.id, s.orderId)))[0].receiptKind;

  it('stores training on the order when the closing payment says so', async () => {
    const s = await seed();
    await addItem(s);
    expect((await ingest(s, paymentEvent(s, 'training'))).status).toBe('accepted');
    expect(await kindOf(s)).toBe('training');
  });

  it('a payment without receiptKind (older gateway) stays fiscal', async () => {
    const s = await seed();
    await addItem(s);
    await ingest(s, paymentEvent(s));
    expect(await kindOf(s)).toBe('fiscal');
  });

  it('an unknown receiptKind is ignored and the order stays fiscal', async () => {
    const s = await seed();
    await addItem(s);
    expect((await ingest(s, paymentEvent(s, 'bogus'))).status).toBe('accepted');
    expect(await kindOf(s)).toBe('fiscal');
  });

  it('a bill created in training mode is marked training from the start', async () => {
    const s = await seed();
    const orderId = crypto.randomUUID();
    const result = await ingest(s, {
      eventId: crypto.randomUUID(),
      tenantId: s.tenantId,
      gatewayId: 'gw-test',
      aggregateType: 'order',
      aggregateId: orderId,
      eventType: 'order.created.offline',
      occurredAt: new Date().toISOString(),
      payload: {
        clientOrderId: orderId,
        locationId: s.locationId,
        businessDate: '2026-12-28',
        receiptKind: 'training',
      },
    } as any);
    expect(result.status).toBe('accepted');
    const [row] = await db.select().from(schema.orders).where(eq(schema.orders.id, orderId));
    expect(row.receiptKind).toBe('training');
  });

  it('an earlier partial payment is re-booked when the closing one says training', async () => {
    const s = await seed();
    await addItem(s);
    const partial = paymentEvent(s);
    partial.payload.amountMinor = 40000;
    await ingest(s, partial);
    expect(await kindOf(s)).toBe('fiscal');
    const closing = paymentEvent(s, 'training');
    closing.payload.amountMinor = 58000;
    await ingest(s, closing);
    expect(await kindOf(s)).toBe('training');
  });

  const auditRefusals = async (s: Seed) =>
    (
      await db
        .select()
        .from(schema.auditLogs)
        .where(
          and(
            eq(schema.auditLogs.tenantId, s.tenantId),
            eq(schema.auditLogs.action, 'sync.receipt_kind_refused')
          )
        )
    ).length;
  const fiscalDoc = (s: Seed, extra: Record<string, unknown> = {}) =>
    db.insert(schema.fiscalDocuments).values({
      tenantId: s.tenantId,
      locationId: s.locationId,
      gatewayDocumentId: crypto.randomUUID(),
      orderId: s.orderId,
      invoiceType: 'Normal',
      transactionType: 'Sale',
      status: 'succeeded',
      totalAmountMinor: 98000,
      invoiceNumber: 'AB-1',
      issuedAt: new Date('2026-12-20T10:00:00Z'),
      ...extra,
    } as any);

  it('a bill opened in training but closed fiscally counts again', async () => {
    const s = await seed();
    await db
      .update(schema.orders)
      .set({ receiptKind: 'training' })
      .where(eq(schema.orders.id, s.orderId));
    await addItem(s);
    await ingest(s, paymentEvent(s, 'fiscal'));
    expect(await kindOf(s)).toBe('fiscal');
  });

  it('training is refused for a bill the cloud already fiscalized: payment kept, bill stays fiscal, audited', async () => {
    const s = await seed();
    await addItem(s);
    await fiscalDoc(s);
    expect((await ingest(s, paymentEvent(s, 'training'))).status).toBe('accepted');
    expect(await kindOf(s)).toBe('fiscal');
    expect(await auditRefusals(s)).toBe(1);
    const paid = await db
      .select()
      .from(schema.payments)
      .where(eq(schema.payments.orderId, s.orderId));
    expect(paid).toHaveLength(1);
  });

  it('non_fiscal is refused for a bill the cloud already fiscalized too', async () => {
    const s = await seed();
    await addItem(s);
    await fiscalDoc(s);
    await ingest(s, paymentEvent(s, 'non_fiscal'));
    expect(await kindOf(s)).toBe('fiscal');
  });

  it('a mock or Training-type document does not block training', async () => {
    const s = await seed();
    await addItem(s);
    await fiscalDoc(s, { invoiceType: 'Training' });
    await ingest(s, paymentEvent(s, 'training'));
    expect(await kindOf(s)).toBe('training');
  });

  it('training stamped after the location closed training is refused; one stamped before is kept', async () => {
    const s = await seed();
    await ingest(s, closedEvent(s, '2026-12-20T10:00:00.000Z', 'doc-1'));

    await addItem(s);
    const after = paymentEvent(s, 'training');
    after.occurredAt = '2026-12-21T10:00:00.000Z';
    await ingest(s, after);
    expect(await kindOf(s)).toBe('fiscal');
    expect(await auditRefusals(s)).toBe(1);

    // A bill rung up before the first real receipt that reaches the cloud late is legitimate.
    const [older] = await db
      .insert(schema.orders)
      .values({
        tenantId: s.tenantId,
        locationId: s.locationId,
        orderNumber: 2,
        businessDate: '2026-12-19',
        status: 'open',
      })
      .returning();
    const early = { ...s, orderId: older.id as string };
    await addItem(early);
    const before = paymentEvent(early, 'training');
    before.occurredAt = '2026-12-19T10:00:00.000Z';
    await ingest(early, before);
    expect(await kindOf(early)).toBe('training');
  });

  it('the 0069 backfill closes training for a location that already has a real fiscal document', async () => {
    const real = await seed();
    const mock = await seed();
    const demo = await seed();
    await fiscalDoc(real, {
      issuedAt: new Date('2026-12-10T10:00:00Z'),
      gatewayDocumentId: 'first',
    });
    await fiscalDoc(real, { issuedAt: new Date('2026-12-11T10:00:00Z') });
    await fiscalDoc(mock, { invoiceNumber: 'MOCK-0001' });
    await db
      .update(schema.tenants)
      .set({ isDemo: true })
      .where(eq(schema.tenants.id, demo.tenantId));
    await fiscalDoc(demo);

    const sql = fs
      .readFileSync(
        path.resolve(__dirname, '../../src/database/migrations/0069_fiscal_training.sql'),
        'utf8'
      )
      .split('--> statement-breakpoint')
      .find((st) => st.includes('INSERT INTO "fiscal_location_settings"'))!;
    await db.execute(sqlTag.raw(sql));

    expect((await settings(real)).fiscalTrainingClosedAt?.toISOString()).toBe(
      '2026-12-10T10:00:00.000Z'
    );
    expect((await settings(real)).fiscalTrainingFirstDocumentId).toBe('first');
    expect(await settings(mock)).toBeUndefined();
    expect(await settings(demo)).toBeUndefined();
  });

  it('a normally created tenant gets live from provider-mode with no extra switch; a demo tenant gets mock', async () => {
    const real = await seed();
    const demo = await seed();
    await db
      .update(schema.tenants)
      .set({ isDemo: true })
      .where(eq(schema.tenants.id, demo.tenantId));
    const settings = new FiscalSettingsService(db, {} as any);
    await expect(
      settings.providerModeForGateway({ tenantId: real.tenantId, locationId: real.locationId })
    ).resolves.toEqual({
      locationId: real.locationId,
      isDemo: false,
      fiscalProvider: 'live',
      trainingClosedAt: null,
    });
    await expect(
      settings.providerModeForGateway({ tenantId: demo.tenantId, locationId: demo.locationId })
    ).resolves.toMatchObject({ isDemo: true, fiscalProvider: 'mock' });
  });
});
