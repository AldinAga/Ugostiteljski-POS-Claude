import * as crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { KdsService } from '../../src/modules/kds/kds.service';
import { KdsOfflineSyncService } from '../../src/modules/sync/kds-offline-sync.service';
import { SyncService } from '../../src/modules/sync/sync.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Cloud side of the offline kitchen bump (contract: docs/superpowers/specs/
 * 2026-12-22-kds-offline-sync-cloud-contract.md) against real Postgres: scope by tenant and
 * location, idempotency, state-only-forward, and the response shape the gateway reads.
 */
describe('kds.item.bumped.offline (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let sync: SyncService;
  const DEV1 = crypto.randomUUID();
  const DEV2 = crypto.randomUUID();

  beforeAll(async () => {
    db = await getPostgresTestDb();
    const offline = new KdsOfflineSyncService(db, new KdsService(db));
    sync = new SyncService(db, null as any, null as any, null as any, null as any, offline);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function seed(itemStatus: 'queued' | 'preparing' | 'ready' | 'cancelled' = 'queued') {
    const suffix = `kdsoff-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `Tenant ${suffix}`, slug: `tenant-${suffix}` })
      .returning();
    const [legalEntity] = await db
      .insert(schema.legalEntities)
      .values({ tenantId: tenant.id, name: `LE ${suffix}`, isDefault: true })
      .returning();
    const mkLocation = async (n: string) =>
      (
        await db
          .insert(schema.locations)
          .values({
            tenantId: tenant.id,
            legalEntityId: legalEntity.id,
            name: `Location ${n} ${suffix}`,
            code: `loc-${n}-${suffix}`,
          })
          .returning()
      )[0];
    const location = await mkLocation('a');
    const sibling = await mkLocation('b');
    const [station] = await db
      .insert(schema.kitchenStations)
      .values({ tenantId: tenant.id, locationId: location.id, code: 'kuhinja', name: 'Kuhinja' })
      .returning();
    const [order] = await db
      .insert(schema.orders)
      .values({
        tenantId: tenant.id,
        locationId: location.id,
        orderNumber: 1,
        businessDate: '2026-12-22',
        status: 'sent',
        totalMinor: 1000,
      })
      .returning();
    const [orderItem] = await db
      .insert(schema.orderItems)
      .values({
        orderId: order.id,
        productName: 'Pljeskavica',
        quantity: 1,
        unitPriceMinor: 1000,
        lineTotalMinor: 1000,
        status: 'sent',
        sentAt: new Date(),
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
    await db.insert(schema.productionTicketItems).values({
      productionTicketId: ticket.id,
      sourceOrderItemId: orderItem.id,
      nameSnapshot: 'Pljeskavica',
      quantitySnapshot: 1,
      status: itemStatus,
    });
    return {
      tenantId: tenant.id as string,
      locationId: location.id as string,
      siblingLocationId: sibling.id as string,
      orderId: order.id as string,
      itemId: orderItem.id as string,
    };
  }

  const event = (
    s: { orderId: string; itemId: string },
    over: Record<string, unknown> = {},
    eventId = crypto.randomUUID()
  ) =>
    ({
      eventId,
      gatewayId: 'gw-1',
      aggregateType: 'order',
      aggregateId: s.orderId,
      eventType: 'kds.item.bumped.offline',
      occurredAt: new Date().toISOString(),
      payload: {
        orderId: s.orderId,
        orderItemId: s.itemId,
        toStatus: 'preparing',
        occurredAt: new Date().toISOString(),
        baseRevision: 0,
        ...over,
      },
    }) as any;

  const itemStatus = async (itemId: string) =>
    (
      await db
        .select({ status: schema.productionTicketItems.status })
        .from(schema.productionTicketItems)
        .where(eq(schema.productionTicketItems.sourceOrderItemId, itemId))
    )[0].status;

  it('applies a bump: accepted, and the item really moved', async () => {
    const s = await seed();
    const res = await sync.ingestEvent(s.tenantId, DEV1, event(s), s.locationId);
    expect(res).toMatchObject({ status: 'accepted' });
    expect(await itemStatus(s.itemId)).toBe('preparing');
  });

  it('the same eventId again is a duplicate and changes nothing more', async () => {
    const s = await seed();
    const e = event(s);
    await sync.ingestEvent(s.tenantId, DEV1, e, s.locationId);
    const again = await sync.ingestEvent(s.tenantId, DEV1, e, s.locationId);
    expect(again.status).toBe('duplicate');
    expect(await itemStatus(s.itemId)).toBe('preparing');
  });

  it('a replay of an old eventId after a recall does NOT move the item forward again', async () => {
    const s = await seed();
    const e = event(s, { toStatus: 'ready' });
    await sync.ingestEvent(s.tenantId, DEV1, e, s.locationId);
    expect(await itemStatus(s.itemId)).toBe('ready');
    // The cloud recalls the item (ready -> preparing), then the gateway resends the old event.
    await db
      .update(schema.productionTicketItems)
      .set({ status: 'preparing' })
      .where(eq(schema.productionTicketItems.sourceOrderItemId, s.itemId));
    const again = await sync.ingestEvent(s.tenantId, DEV1, e, s.locationId);
    expect(again.status).toBe('duplicate');
    expect(await itemStatus(s.itemId)).toBe('preparing');
  });

  it('the kitchen ticket is not on the cloud yet: 503 (retry), not a lost bump, nothing recorded', async () => {
    const s = await seed();
    await db
      .delete(schema.productionTicketItems)
      .where(eq(schema.productionTicketItems.sourceOrderItemId, s.itemId));
    const e = event(s);
    await expect(sync.ingestEvent(s.tenantId, DEV1, e, s.locationId)).rejects.toMatchObject({
      status: 503,
    });
    const inbox = await db
      .select()
      .from(schema.syncInboxEvents)
      .where(eq(schema.syncInboxEvents.eventId, e.eventId));
    expect(inbox).toHaveLength(0);
  });

  it.each([
    ['sent long ago', new Date(Date.now() - 30 * 60_000)],
    ['never sent', null],
  ])(
    'a line %s that still has no ticket is answered for good (rejected no_kitchen_ticket), not 503 forever',
    async (_n, sentAt) => {
      const s = await seed();
      await db
        .delete(schema.productionTicketItems)
        .where(eq(schema.productionTicketItems.sourceOrderItemId, s.itemId));
      await db.update(schema.orderItems).set({ sentAt }).where(eq(schema.orderItems.id, s.itemId));
      const e = event(s);
      const res = await sync.ingestEvent(s.tenantId, DEV1, e, s.locationId);
      expect(res).toMatchObject({
        status: 'rejected',
        reason: 'no_kitchen_ticket',
        snapshotRequired: true,
      });
      // Not recorded: a manual requeue of the same event is evaluated again, never a duplicate.
      const inbox = await db
        .select()
        .from(schema.syncInboxEvents)
        .where(eq(schema.syncInboxEvents.eventId, e.eventId));
      expect(inbox).toHaveLength(0);
      const again = await sync.ingestEvent(s.tenantId, DEV1, e, s.locationId);
      expect(again.status).toBe('rejected');
    }
  );

  describe('notifications (contract §6, licence)', () => {
    const bumpOpts = async (licence: any, over: Record<string, unknown>) => {
      const kds = new KdsService(db);
      const spy = jest.spyOn(kds, 'bumpItem');
      const svc = new KdsOfflineSyncService(db, kds, { getForTenant: async () => licence } as any);
      const s = await seed();
      const bus = new SyncService(db, null as any, null as any, null as any, null as any, svc);
      const res = await bus.ingestEvent(s.tenantId, DEV1, event(s, over), s.locationId);
      expect(res.status).toBe('accepted');
      return spy.mock.calls[0][4];
    };
    const valid = { state: 'VALID', modules: new Set(), limits: {} };

    it('a fresh event keeps notifications on', async () => {
      expect(await bumpOpts(valid, {})).toMatchObject({ quiet: false, suppressOrderReady: false });
    });

    it('an event older than 120 s at receipt applies silently: no SLA alarm, no order:ready', async () => {
      const old = new Date(Date.now() - 5 * 60_000).toISOString();
      expect(await bumpOpts(valid, { occurredAt: old })).toMatchObject({
        quiet: true,
        suppressOrderReady: true,
      });
    });

    it('under a genuine expiry the bump is quiet (nobody is notified)', async () => {
      const expired = { state: 'EXPIRED', reason: 'expired', modules: new Set(), limits: {} };
      expect(await bumpOpts(expired, {})).toMatchObject({ quiet: true, suppressOrderReady: false });
    });
  });

  it('a PAID/closed order still takes the bump (design V3: it stays on the board while cooking)', async () => {
    const s = await seed();
    await db.update(schema.orders).set({ status: 'closed' }).where(eq(schema.orders.id, s.orderId));
    const res = await sync.ingestEvent(s.tenantId, DEV1, event(s), s.locationId);
    expect(res).toMatchObject({ status: 'accepted' });
    expect(await itemStatus(s.itemId)).toBe('preparing');
  });

  it('order_not_found is not recorded: the same eventId resent after the order arrives is applied', async () => {
    const s = await seed();
    const e = event(s, { orderId: crypto.randomUUID() });
    const first = await sync.ingestEvent(s.tenantId, DEV1, e, s.locationId);
    expect(first).toMatchObject({ status: 'rejected', reason: 'order_not_found' });
    const inbox = await db
      .select()
      .from(schema.syncInboxEvents)
      .where(eq(schema.syncInboxEvents.eventId, e.eventId));
    expect(inbox).toHaveLength(0);
    // The order "arrives": the gateway resends the very same event with the real order id.
    const resent = { ...e, payload: { ...e.payload, orderId: s.orderId } };
    const again = await sync.ingestEvent(s.tenantId, DEV1, resent, s.locationId);
    expect(again.status).toBe('accepted');
    expect(await itemStatus(s.itemId)).toBe('preparing');
  });

  it('an item cancelled between the read and the write is not overwritten (claim UPDATE, 409)', async () => {
    const s = await seed();
    // The transition is validated against `queued` (read), then the item is cancelled, then the
    // claim UPDATE runs. The wrapper injects the cancel exactly between the read and the write of
    // the REAL service on the REAL database, so only the conditional UPDATE can save the state.
    const racing: any = {
      ...db,
      transaction: (cb: any) =>
        db.transaction((tx: any) =>
          cb(
            new Proxy(tx, {
              get(target, prop) {
                if (prop !== 'update') return Reflect.get(target, prop);
                return (table: any) => {
                  const real = target.update(table);
                  if (table !== schema.productionTicketItems) return real;
                  return {
                    set: (values: any) => ({
                      where: (cond: any) => ({
                        returning: async (...a: any[]) => {
                          await target
                            .update(schema.productionTicketItems)
                            .set({ status: 'cancelled' })
                            .where(eq(schema.productionTicketItems.sourceOrderItemId, s.itemId));
                          return real
                            .set(values)
                            .where(cond)
                            .returning(...a);
                        },
                      }),
                    }),
                  };
                };
              },
            })
          )
        ),
    };
    const kds = new KdsService(racing);
    await expect(
      kds.bumpItem(s.itemId, { orderId: s.orderId, toStatus: 'preparing' }, s.tenantId)
    ).rejects.toMatchObject({ status: 409 });
    // The 409 rolls the whole transaction back (cancel included, it ran inside it): what matters is
    // that the bump did NOT land. Without the status condition on the UPDATE this would be 'preparing'.
    expect(await itemStatus(s.itemId)).toBe('queued');
  });

  it('a voided order cannot take the bump: ignored transition_not_allowed, audited', async () => {
    const s = await seed();
    await db.update(schema.orders).set({ status: 'voided' }).where(eq(schema.orders.id, s.orderId));
    const res = await sync.ingestEvent(s.tenantId, DEV1, event(s), s.locationId);
    expect(res).toMatchObject({
      status: 'ignored',
      reason: 'transition_not_allowed',
      snapshotRequired: true,
    });
    expect(await itemStatus(s.itemId)).toBe('queued');
    const audit = await db
      .select({ action: schema.auditLogs.action })
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.tenantId, s.tenantId));
    expect(audit.map((a: any) => a.action)).toContain('kds.offline_event_ignored');
  });

  it('without the KDS handler wired the answer is 503 (retried), never a silent accept', async () => {
    const s = await seed();
    const bare = new SyncService(db, null as any, null as any, null as any, null as any);
    await expect(bare.ingestEvent(s.tenantId, DEV1, event(s), s.locationId)).rejects.toMatchObject({
      status: 503,
    });
  });

  it('a different eventId for a state the cloud already holds: accepted already_applied', async () => {
    const s = await seed();
    await sync.ingestEvent(s.tenantId, DEV1, event(s), s.locationId);
    const res = await sync.ingestEvent(s.tenantId, DEV1, event(s), s.locationId);
    expect(res).toMatchObject({ status: 'accepted', reason: 'already_applied' });
  });

  it('an item already further along: accepted superseded, snapshot required, state not moved back', async () => {
    const s = await seed('ready');
    const res = await sync.ingestEvent(s.tenantId, DEV1, event(s), s.locationId);
    expect(res).toMatchObject({ status: 'accepted', reason: 'superseded', snapshotRequired: true });
    expect(await itemStatus(s.itemId)).toBe('ready');
  });

  it('queued -> ready is allowed (the cloud map allows it)', async () => {
    const s = await seed();
    const res = await sync.ingestEvent(
      s.tenantId,
      DEV1,
      event(s, { toStatus: 'ready' }),
      s.locationId
    );
    expect(res.status).toBe('accepted');
    expect(await itemStatus(s.itemId)).toBe('ready');
  });

  it('a cancelled item: rejected item_cancelled', async () => {
    const s = await seed('cancelled');
    const res = await sync.ingestEvent(s.tenantId, DEV1, event(s), s.locationId);
    expect(res).toMatchObject({ status: 'rejected', reason: 'item_cancelled' });
    expect(await itemStatus(s.itemId)).toBe('cancelled');
  });

  it('an order of a SIBLING location is order_not_found and nothing moves', async () => {
    const s = await seed();
    const res = await sync.ingestEvent(s.tenantId, DEV1, event(s), s.siblingLocationId);
    expect(res).toMatchObject({ status: 'rejected', reason: 'order_not_found' });
    expect(await itemStatus(s.itemId)).toBe('queued');
  });

  it('an order of ANOTHER TENANT is order_not_found, indistinguishable from a missing one', async () => {
    const s = await seed();
    const other = await seed();
    // The authenticated tenant is the OTHER one, but the device location is s's own: only the
    // tenant predicate can refuse this (the location check alone would let it through).
    const foreign = await sync.ingestEvent(other.tenantId, DEV2, event(s), s.locationId);
    const missing = await sync.ingestEvent(
      other.tenantId,
      DEV2,
      event(s, { orderId: crypto.randomUUID() }),
      other.locationId
    );
    expect(foreign).toMatchObject({ status: 'rejected', reason: 'order_not_found' });
    expect(missing).toMatchObject({ status: 'rejected', reason: 'order_not_found' });
    expect(await itemStatus(s.itemId)).toBe('queued');
  });

  it('an item that belongs to another order: order_not_found', async () => {
    const a = await seed();
    const b = await seed();
    const res = await sync.ingestEvent(
      a.tenantId,
      DEV1,
      event(a, { orderItemId: b.itemId }),
      a.locationId
    );
    expect(res).toMatchObject({ status: 'rejected', reason: 'order_not_found' });
    expect(await itemStatus(b.itemId)).toBe('queued');
  });

  it('a malformed payload is rejected invalid_payload; extra fields are ignored', async () => {
    const s = await seed();
    for (const bad of [
      { toStatus: 'queued' },
      { orderItemId: 'nope' },
      { occurredAt: '2026-12-22 10:00' },
      { baseRevision: -1 },
      { baseRevision: 'x' },
    ]) {
      const res = await sync.ingestEvent(s.tenantId, DEV1, event(s, bad), s.locationId);
      expect(res).toMatchObject({ status: 'rejected', reason: 'invalid_payload' });
    }
    const extra = await sync.ingestEvent(
      s.tenantId,
      DEV1,
      event(s, { whatever: 'x' }),
      s.locationId
    );
    expect(extra.status).toBe('accepted');
  });

  it('occurredAt more than 5 minutes ahead still applies the bump (clock_skew), not dropped', async () => {
    const s = await seed();
    const future = new Date(Date.now() + 10 * 60_000).toISOString();
    const res = await sync.ingestEvent(
      s.tenantId,
      DEV1,
      event(s, { occurredAt: future }),
      s.locationId
    );
    expect(res).toMatchObject({ status: 'accepted', reason: 'clock_skew' });
    expect(await itemStatus(s.itemId)).toBe('preparing');
    const audit = await db
      .select({ action: schema.auditLogs.action })
      .from(schema.auditLogs)
      .where(eq(schema.auditLogs.tenantId, s.tenantId));
    expect(audit.map((a: any) => a.action)).toContain('kds.offline_event_adjusted');
  });

  describe('licence (contract r3, point 7)', () => {
    const withLicence = (licence: any) => {
      const svc = new KdsOfflineSyncService(db, new KdsService(db), {
        getForTenant: async () => licence,
      } as any);
      return new SyncService(db, null as any, null as any, null as any, null as any, svc);
    };

    it.each([
      ['suspended', { state: 'EXPIRED', reason: 'suspended' }, 'licence_blocked'],
      ['no licence', { state: 'NONE' }, 'no_entitlement'],
    ])('%s: 402, event held, nothing applied or recorded', async (_n, licence, code) => {
      const s = await seed();
      const e = event(s);
      await expect(
        withLicence(licence).ingestEvent(s.tenantId, DEV1, e, s.locationId)
      ).rejects.toMatchObject({ status: 402, response: expect.objectContaining({ code }) });
      expect(await itemStatus(s.itemId)).toBe('queued');
      const inbox = await db
        .select()
        .from(schema.syncInboxEvents)
        .where(eq(schema.syncInboxEvents.eventId, e.eventId));
      expect(inbox).toHaveLength(0);
    });

    it('a genuine expiry still applies the bump', async () => {
      const s = await seed();
      const res = await withLicence({ state: 'EXPIRED', reason: 'expired' }).ingestEvent(
        s.tenantId,
        DEV1,
        event(s),
        s.locationId
      );
      expect(res.status).toBe('accepted');
      expect(await itemStatus(s.itemId)).toBe('preparing');
    });
  });

  it('a device bound to no location is refused (422), nothing moves', async () => {
    const s = await seed();
    await expect(sync.ingestEvent(s.tenantId, DEV1, event(s), undefined)).rejects.toThrow(
      /SYNC_DEVICE_LOCATION_REQUIRED/
    );
    expect(await itemStatus(s.itemId)).toBe('queued');
  });
});
