import * as crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { KdsService } from '../../src/modules/kds/kds.service';
import { KdsOfflineSyncService } from '../../src/modules/sync/kds-offline-sync.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * GET /sync/kds/mirror and /sync/kds/boards (design 3.3 point 8) on real SQL: the reads are
 * scoped to the device's tenant AND location, and the licence gate lives in the service because
 * /sync/* skips LicenceGuard.
 */
describe('sync KDS mirror and boards (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let licenceState: { state: string; reason?: string };
  let svc: KdsOfflineSyncService;
  let kds: KdsService;
  const notifications = { raiseEvent: jest.fn(async () => undefined) };

  beforeAll(async () => {
    db = await getPostgresTestDb();
    const licence = { getForTenant: async () => licenceState } as any;
    // A notifications stub is required: without one KdsService never claims an alert, which would make the readOnly test vacuous.
    kds = new KdsService(db, undefined, notifications as any);
    svc = new KdsOfflineSyncService(db, kds, licence);
    // First use of PGlite applies every migration, far over jest's 5 s hook default.
  }, 600_000);
  beforeEach(() => {
    licenceState = { state: 'VALID' };
  });
  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function seed(tag: string) {
    const suffix = `${tag}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `T ${suffix}`, slug: `t-${suffix}` })
      .returning();
    const [le] = await db
      .insert(schema.legalEntities)
      .values({ tenantId: tenant.id, name: `LE ${suffix}`, isDefault: true })
      .returning();
    const mkLoc = async (n: string) =>
      (
        await db
          .insert(schema.locations)
          .values({
            tenantId: tenant.id,
            legalEntityId: le.id,
            name: `L${n} ${suffix}`,
            code: `l${n}-${suffix}`,
          })
          .returning()
      )[0];
    const loc = await mkLoc('a');
    const sibling = await mkLoc('b');
    const mkStation = async (locationId: string, code: string) =>
      (
        await db
          .insert(schema.kitchenStations)
          .values({ tenantId: tenant.id, locationId, code, name: `S ${code}` })
          .returning()
      )[0];
    const station = await mkStation(loc.id, `kuh-${tag}`);
    const siblingStation = await mkStation(sibling.id, `bar-${tag}`);
    const mkArea = async (locationId: string, code: string) =>
      (
        await db
          .insert(schema.areas)
          .values({ locationId, name: `Zona ${code}`, code })
          .returning()
      )[0];
    const area = await mkArea(loc.id, `z-${tag}`);
    const siblingArea = await mkArea(sibling.id, `zs-${tag}`);
    await db.insert(schema.tables).values({ areaId: area.id, number: 1, name: `Sto ${tag}` });
    await db
      .insert(schema.tables)
      .values({ areaId: siblingArea.id, number: 1, name: `Sibling ${tag}` });
    const [product] = await db
      .insert(schema.products)
      .values({
        tenantId: tenant.id,
        name: `Burger ${tag}`,
        sku: `sku-${suffix}`,
        priceMinor: 1000,
        kitchenStation: station.code,
      } as any)
      .returning();
    return { tenantId: tenant.id as string, loc, sibling, station, siblingStation, product, area };
  }

  it('mirror: only this tenant and this location, with the routing', async () => {
    const a = await seed('a');
    const b = await seed('b');
    const m = await svc.getMirror(a.tenantId, a.loc.id);
    expect(m.stations.map((s: any) => s.id)).toEqual([a.station.id]);
    expect(m.areas.map((x: any) => x.id)).toEqual([a.area.id]);
    expect(m.tables.map((t: any) => t.name)).toEqual(['Sto a']);
    expect(m.productRouting.map((r: any) => r.productId)).toEqual([a.product.id]);
    expect(JSON.stringify(m)).not.toContain(b.tenantId);
    expect(JSON.stringify(m)).not.toContain(b.product.id);
  });

  it('boards: one board per own station, never a sibling location or another tenant', async () => {
    const a = await seed('c');
    const b = await seed('d');
    const r = await svc.getBoards(a.tenantId, a.loc.id);
    expect(Object.keys(r.boards)).toEqual([a.station.id]);
    expect(r.expo).toEqual({ orders: [] });
    expect(Object.keys(r.boards)).not.toContain(a.siblingStation.id);
    expect(Object.keys(r.boards)).not.toContain(b.station.id);
  });

  it.each([
    ['NONE', undefined, 'no_entitlement'],
    ['EXPIRED', 'suspended', 'licence_blocked'],
    ['EXPIRED', 'revoked', 'licence_blocked'],
    ['EXPIRED', 'cancelled', 'licence_blocked'],
  ])('402 for %s/%s on both reads, nothing returned', async (state, reason, code) => {
    const a = await seed(`l${crypto.randomUUID().slice(0, 4)}`);
    licenceState = { state, reason };
    for (const call of [
      () => svc.getMirror(a.tenantId, a.loc.id),
      () => svc.getBoards(a.tenantId, a.loc.id),
    ]) {
      await expect(call()).rejects.toMatchObject({
        status: 402,
        response: expect.objectContaining({ code }),
      });
    }
  });

  async function seedTicket(
    tenantId: string,
    locationId: string,
    stationId: string,
    orderNumber: number
  ) {
    const hourAgo = new Date(Date.now() - 3_600_000);
    const [order] = await db
      .insert(schema.orders)
      .values({
        tenantId,
        locationId,
        orderNumber,
        businessDate: '2026-12-23',
        status: 'sent',
        totalMinor: 1000,
      })
      .returning();
    const [oi] = await db
      .insert(schema.orderItems)
      .values({
        orderId: order.id,
        productName: 'Pljeskavica',
        quantity: 1,
        unitPriceMinor: 1000,
        lineTotalMinor: 1000,
        status: 'sent',
        sentAt: hourAgo,
      })
      .returning();
    const [ticket] = await db
      .insert(schema.productionTickets)
      .values({
        tenantId,
        locationId,
        stationId,
        sourceOrderId: order.id,
        sourceOrderNumber: orderNumber,
        sourceRoundId: crypto.randomUUID(),
        orderTypeSnapshot: 'dine_in',
        status: 'queued',
        sentAt: hourAgo,
      } as any)
      .returning();
    const [ti] = await db
      .insert(schema.productionTicketItems)
      .values({
        productionTicketId: ticket.id,
        sourceOrderItemId: oi.id,
        nameSnapshot: 'Pljeskavica',
        quantitySnapshot: 1,
        status: 'queued',
        queuedAt: hourAgo,
      } as any)
      .returning();
    return { orderId: order.id as string, ticketItemId: ti.id as string };
  }

  const alertLevel = async (ticketItemId: string) =>
    (
      await db
        .select({ l: schema.productionTicketItems.slaAlertLevel })
        .from(schema.productionTicketItems)
        .where(eq(schema.productionTicketItems.id, ticketItemId))
    )[0].l;

  it('boards read does not claim an SLA alert for a critical item; the normal board does', async () => {
    const a = await seed('f');
    const t = await seedTicket(a.tenantId, a.loc.id, a.station.id, 1);
    const r = await svc.getBoards(a.tenantId, a.loc.id);
    const items = (r.boards[a.station.id] as any).orders.flatMap((o: any) => o.items);
    expect(items.map((i: any) => i.slaState)).toEqual(['critical']);
    expect(await alertLevel(t.ticketItemId)).toBeNull();
    expect(notifications.raiseEvent).not.toHaveBeenCalled();
    // Control: without readOnly the same data claims the alert, so the assertion above bites.
    notifications.raiseEvent.mockClear();
    await kds.getBoard({
      locationId: a.loc.id,
      stationId: a.station.id,
      tenantId: a.tenantId,
    });
    expect(await alertLevel(t.ticketItemId)).toBe('critical');
  });

  it('expo lists this location only, not a sibling location or another tenant', async () => {
    const a = await seed('g');
    const b = await seed('h');
    const own = await seedTicket(a.tenantId, a.loc.id, a.station.id, 1);
    const sib = await seedTicket(a.tenantId, a.sibling.id, a.siblingStation.id, 2);
    const other = await seedTicket(b.tenantId, b.loc.id, b.station.id, 3);
    const r = await svc.getBoards(a.tenantId, a.loc.id);
    const ids = (r.expo as any).orders.map((o: any) => o.orderId ?? o.id);
    expect(ids).toContain(own.orderId);
    expect(ids).not.toContain(sib.orderId);
    expect(ids).not.toContain(other.orderId);
  });

  it('a genuine expiry still reads (owner rule)', async () => {
    const a = await seed('e');
    licenceState = { state: 'EXPIRED', reason: 'expired' };
    await expect(svc.getMirror(a.tenantId, a.loc.id)).resolves.toBeDefined();
    await expect(svc.getBoards(a.tenantId, a.loc.id)).resolves.toBeDefined();
  });
});
