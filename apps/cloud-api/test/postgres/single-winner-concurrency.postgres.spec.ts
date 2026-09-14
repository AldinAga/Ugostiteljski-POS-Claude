import * as schema from '../../src/database/schema';
import { PaymentService } from '../../src/modules/payments/payment.service';
import { DeviceService } from '../../src/modules/devices/device.service';
import { KdsService } from '../../src/modules/kds/kds.service';
import { NotificationsService } from '../../src/modules/notifications/notifications.service';
import { requireRealConcurrency } from './concurrency-guard';
import { closePostgresTestDb, getPostgresTestDb } from './db';
import { eq } from 'drizzle-orm';

/**
 * Proves single-winner behaviour under REAL concurrent contention — two
 * overlapping `Promise.all` calls racing against the actual server, not two
 * sequential awaits — for the three claiming UPDATEs
 * `requireRealConcurrency()`'s own doc comment names:
 * `PaymentService.closeCashSession`, `DeviceService.redeemPairingCode`,
 * `KdsService.getBoard` (by way of its private
 * `claimAndRaiseCriticalCrossings`).
 *
 * WHY THIS CANNOT RUN ON PGLITE: see concurrency-guard.ts's own doc comment.
 * Two PGlite instances on the same data directory diverge silently instead of
 * contending, so a single-winner race would falsely appear to work. Every
 * `describe` block below calls `requireRealConcurrency()` in its own
 * `beforeAll`, exactly as that guard's doc comment prescribes.
 */
describe('Single-winner behaviour under real concurrency', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;

  beforeAll(async () => {
    db = await getPostgresTestDb();
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  describe('PaymentService.closeCashSession', () => {
    let payments: PaymentService;

    beforeAll(() => {
      requireRealConcurrency();
      payments = new PaymentService(db);
    });

    /**
     * One tenant, one open cash session. Two callers race to close it at the
     * same instant with different closing counts — different counts so the
     * winner is identifiable by WHICH variance landed, not just by which
     * promise happened to resolve first.
     */
    async function seedOpenCashSession() {
      const suffix = `close-race-${Date.now()}-${Math.random().toString(36).slice(2)}`;

      const [tenant] = await db
        .insert(schema.tenants)
        .values({ name: `Tenant ${suffix}`, slug: `tenant-${suffix}` })
        .returning();
      const [legalEntity] = await db
        .insert(schema.legalEntities)
        .values({ tenantId: tenant.id, name: `LE ${suffix}`, isDefault: true })
        .returning();
      const [location] = await db
        .insert(schema.locations)
        .values({
          tenantId: tenant.id,
          legalEntityId: legalEntity.id,
          name: `Location ${suffix}`,
          code: `loc-${suffix}`,
        })
        .returning();
      const [employee] = await db
        .insert(schema.employees)
        .values({
          tenantId: tenant.id,
          locationId: location.id,
          firstName: 'Kasir',
          lastName: suffix,
          email: `employee-${suffix}@example.test`,
          employeeCode: `emp-${suffix}`,
        })
        .returning();
      const [cashSession] = await db
        .insert(schema.cashSessions)
        .values({
          tenantId: tenant.id,
          locationId: location.id,
          employeeId: employee.id,
          openingFloatMinor: 10000,
        })
        .returning();

      return { tenantId: tenant.id, cashSessionId: cashSession.id };
    }

    it('closes exactly once under two genuinely concurrent close attempts', async () => {
      const { tenantId, cashSessionId } = await seedOpenCashSession();

      const results = await Promise.allSettled([
        payments.closeCashSession(cashSessionId, { closingCountMinor: 11000 }, tenantId),
        payments.closeCashSession(cashSessionId, { closingCountMinor: 9000 }, tenantId),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');

      // Exactly one caller actually closed the session.
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);

      // The loser gets one of two exceptions, and BOTH are legitimate,
      // honest "already closed" signals — which one depends on where in the
      // interleaving the two transactions actually landed, and real
      // concurrency does not guarantee a fixed interleaving:
      //
      //  - ConflictException: the loser's own pre-check (`session.status !==
      //    'open'`) read 'open' before the winner committed, so it proceeded
      //    to the claiming UPDATE — which then matched zero rows because the
      //    winner had since closed the session — and closeCashSession's own
      //    doc comment names exactly this path: "Zero rows means a
      //    concurrent close won the race ... throw new ConflictException".
      //  - BadRequestException('Kasa nije otvorena'): the loser's own
      //    pre-check ran AFTER the winner's transaction had already
      //    committed, so it observed 'closed' directly. This is not the
      //    concurrency guard being bypassed — ensureCashSession still reads
      //    inside the loser's OWN transaction, after acquiring whatever
      //    ordering Postgres actually gave the two — it is the guard being
      //    unnecessary for that particular interleaving.
      //
      // What must NOT happen, and what the assertions below actually check,
      // is silent double-closing: both must not succeed, and the session
      // must show the SIGNATURE of exactly one winner.
      const loserReason = (rejected[0] as PromiseRejectedResult).reason;
      expect(['ConflictException', 'BadRequestException']).toContain(
        loserReason?.constructor?.name
      );

      // The row itself is the witness: status transitioned exactly once, and
      // its variance/closingCount came from exactly one of the two attempts,
      // never a mix of both (which duplicate-movement corruption would
      // produce — see the doc comment above closeCashSession).
      const [session] = await db
        .select()
        .from(schema.cashSessions)
        .where(eq(schema.cashSessions.id, cashSessionId));
      expect(session.status).toBe('closed');
      expect([11000, 9000]).toContain(session.closingCountMinor);

      const movements = await db
        .select()
        .from(schema.cashMovements)
        .where(eq(schema.cashMovements.cashSessionId, cashSessionId));
      const closeMovements = movements.filter((m) => m.type === 'close_count');
      // Exactly one close_count movement — the loser's claim UPDATE matched
      // zero rows and threw BEFORE the movement insert (same transaction),
      // so it can never have written one.
      expect(closeMovements).toHaveLength(1);
    });
  });

  describe('DeviceService.redeemPairingCode', () => {
    let devices: DeviceService;

    beforeAll(() => {
      requireRealConcurrency();
      devices = new DeviceService(db);
    });

    async function seedPairingCode() {
      const suffix = `redeem-race-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const crypto = require('node:crypto');

      const [tenant] = await db
        .insert(schema.tenants)
        .values({ name: `Tenant ${suffix}`, slug: `tenant-${suffix}` })
        .returning();

      const plaintextCode = `RACE${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
      const codeHash = crypto.createHash('sha256').update(plaintextCode).digest('hex');

      await db.insert(schema.devicePairingCodes).values({
        tenantId: tenant.id,
        deviceType: 'pos',
        codeHash,
        expiresAt: new Date(Date.now() + 10 * 60 * 1000),
      });

      return { tenantId: tenant.id, plaintextCode };
    }

    it('redeems exactly once under two genuinely concurrent redemption attempts on the same code', async () => {
      const { plaintextCode } = await seedPairingCode();

      const results = await Promise.allSettled([
        devices.redeemPairingCode({ code: plaintextCode, name: 'Device A' } as any),
        devices.redeemPairingCode({ code: plaintextCode, name: 'Device B' } as any),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled') as PromiseFulfilledResult<
        Awaited<ReturnType<DeviceService['redeemPairingCode']>>
      >[];
      const rejected = results.filter((r) => r.status === 'rejected');

      // GENUINE FINDING, NOT A LOOSENED ASSERTION: exactly one caller must
      // walk away with a device+credential. If the codebase's claiming UPDATE
      // (device.service.ts's redeemPairingCode, already shaped as a
      // conditional UPDATE + returned-row check inside one transaction, per
      // its own doc comment) is race-safe, this is the only possible outcome.
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);

      const loserReason = (rejected[0] as PromiseRejectedResult).reason;
      expect(loserReason?.constructor?.name).toBe('BadRequestException');
      expect(loserReason?.message).toMatch(/already been used/i);

      // Exactly one device row exists for this pairing code, and it is the
      // winner's own device id — not a device created by the loser and then
      // orphaned (the insert lives inside the same transaction as the claim,
      // so a rollback undoes it too).
      const winnerDeviceId = fulfilled[0].value.deviceId;
      const codeHash = require('node:crypto')
        .createHash('sha256')
        .update(plaintextCode)
        .digest('hex');
      const [pairingCodeRow] = await db
        .select()
        .from(schema.devicePairingCodes)
        .where(eq(schema.devicePairingCodes.codeHash, codeHash));
      expect(pairingCodeRow.redeemedDeviceId).toBe(winnerDeviceId);

      const devicesForTenant = await db
        .select()
        .from(schema.devices)
        .where(eq(schema.devices.tenantId, pairingCodeRow.tenantId));
      expect(devicesForTenant).toHaveLength(1);
      expect(devicesForTenant[0].id).toBe(winnerDeviceId);
    });
  });

  describe('KdsService.getBoard (SLA-critical crossing alert)', () => {
    let db2: Awaited<ReturnType<typeof getPostgresTestDb>>;

    beforeAll(() => {
      requireRealConcurrency();
      db2 = db;
    });

    /**
     * One tenant, one station, one order with one ticket item that is
     * ALREADY past the critical SLA threshold and has never been alerted
     * (`slaAlertLevel` NULL) — the exact shape `getBoard`'s own doc comment
     * calls a "candidate": critical right now AND no alert outstanding.
     */
    async function seedCriticalTicketItem() {
      const suffix = `kds-race-${Date.now()}-${Math.random().toString(36).slice(2)}`;

      const [tenant] = await db2
        .insert(schema.tenants)
        .values({ name: `Tenant ${suffix}`, slug: `tenant-${suffix}` })
        .returning();
      const [legalEntity] = await db2
        .insert(schema.legalEntities)
        .values({ tenantId: tenant.id, name: `LE ${suffix}`, isDefault: true })
        .returning();
      const [location] = await db2
        .insert(schema.locations)
        .values({
          tenantId: tenant.id,
          legalEntityId: legalEntity.id,
          name: `Location ${suffix}`,
          code: `loc-${suffix}`,
        })
        .returning();
      const [employee] = await db2
        .insert(schema.employees)
        .values({
          tenantId: tenant.id,
          locationId: location.id,
          firstName: 'Kuvar',
          lastName: suffix,
          email: `employee-${suffix}@example.test`,
          employeeCode: `emp-${suffix}`,
        })
        .returning();
      const [station] = await db2
        .insert(schema.kitchenStations)
        .values({
          tenantId: tenant.id,
          locationId: location.id,
          code: `st-${suffix}`,
          name: `Stanica ${suffix}`,
          // Tiny thresholds so a `queuedAt` a few seconds in the past is
          // already critical, without needing to fabricate a stale timestamp
          // that might collide with other elapsed-time assumptions.
          settings: { slaWarningSeconds: 1, slaCriticalSeconds: 1 },
        })
        .returning();
      const [order] = await db2
        .insert(schema.orders)
        .values({
          tenantId: tenant.id,
          locationId: location.id,
          employeeId: employee.id,
          orderNumber: 1,
          businessDate: '2026-09-14',
          status: 'sent',
          totalMinor: 1000,
        })
        .returning();
      const [orderItem] = await db2
        .insert(schema.orderItems)
        .values({
          orderId: order.id,
          productName: `Stavka ${suffix}`,
          quantity: 1,
          unitPriceMinor: 1000,
          lineTotalMinor: 1000,
          status: 'sent',
        })
        .returning();
      const [ticket] = await db2
        .insert(schema.productionTickets)
        .values({
          tenantId: tenant.id,
          locationId: location.id,
          stationId: station.id,
          sourceOrderId: order.id,
          sourceOrderNumber: 1,
          sourceRoundId: require('node:crypto').randomUUID(),
          orderTypeSnapshot: 'dine_in',
          status: 'queued',
          // Ten seconds ago, well past the 1s critical threshold above.
          sentAt: new Date(Date.now() - 10_000),
        })
        .returning();
      await db2.insert(schema.productionTicketItems).values({
        productionTicketId: ticket.id,
        sourceOrderItemId: orderItem.id,
        nameSnapshot: `Stavka ${suffix}`,
        quantitySnapshot: 1,
        status: 'queued',
        queuedAt: new Date(Date.now() - 10_000),
        // slaAlertLevel intentionally omitted -> NULL -> a live candidate.
      });

      return { tenantId: tenant.id, locationId: location.id, stationId: station.id };
    }

    it('raises exactly one critical-SLA alert when two concurrent board reads both cross the same item', async () => {
      const { tenantId, locationId, stationId } = await seedCriticalTicketItem();

      // A dedicated KdsService per caller (mirrors tenant-isolation's own
      // convention: the shared `kds` instance elsewhere has no notifications
      // collaborator, so it can never reach the claiming UPDATE at all — see
      // claimAndRaiseCriticalCrossings's early return). Both instances point
      // at the SAME database, so the race is genuine contention on the row,
      // not two independent in-memory services.
      const raiseEvent = jest.fn().mockResolvedValue({ evaluation: {}, deliveries: [] });
      const notificationsStub = { raiseEvent } as unknown as NotificationsService;
      const kdsA = new KdsService(db2, undefined, notificationsStub);
      const kdsB = new KdsService(db2, undefined, notificationsStub);

      const [boardA, boardB] = await Promise.all([
        kdsA.getBoard({ locationId, stationId, tenantId }),
        kdsB.getBoard({ locationId, stationId, tenantId }),
      ]);

      // Non-vacuity: both reads actually observed the item as critical —
      // otherwise "exactly one alert" would hold trivially because neither
      // board ever saw a candidate at all.
      const criticalItemsA = boardA.orders.flatMap((o: any) =>
        o.items.filter((i: any) => i.slaState === 'critical')
      );
      const criticalItemsB = boardB.orders.flatMap((o: any) =>
        o.items.filter((i: any) => i.slaState === 'critical')
      );
      expect(criticalItemsA.length).toBeGreaterThan(0);
      expect(criticalItemsB.length).toBeGreaterThan(0);

      // getBoard awaits its own claim-and-alert step before returning (see
      // its own body: `await this.claimAndRaiseCriticalCrossings(...)`), so
      // by the time both promises above have resolved, both processes'
      // attempts to claim the crossing have already happened. Exactly one
      // must have won: Postgres serialises the two UPDATEs on the same row,
      // and the second sees `sla_alert_level IS NOT NULL` and claims nothing.
      expect(raiseEvent).toHaveBeenCalledTimes(1);

      const [itemRow] = await db2
        .select({ slaAlertLevel: schema.productionTicketItems.slaAlertLevel })
        .from(schema.productionTicketItems)
        .innerJoin(
          schema.productionTickets,
          eq(schema.productionTicketItems.productionTicketId, schema.productionTickets.id)
        )
        .where(eq(schema.productionTickets.tenantId, tenantId));
      expect(itemRow.slaAlertLevel).toBe('critical');
    });
  });
});
