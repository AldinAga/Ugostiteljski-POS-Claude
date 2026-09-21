/**
 * Real-Postgres tests for the cash reconciliation / KDS analytics reports —
 * exercises SQL the fake-chain-builder unit-test mock (analytics.service.spec.ts)
 * cannot verify: `AT TIME ZONE` timezone-local date bucketing, the
 * `LEFT JOIN LATERAL` employee-attribution fix, `percentile_cont`, and the
 * `FILTER`-based SLA breach count.
 *
 * Requires an externally running, migrated Postgres — see
 * jest-postgres.config.js and package.json's `test:analytics:postgres`
 * script. NOT run as part of ordinary `pnpm test` (see rootDir/testMatch
 * scoping there) and not expected to run in a sandboxed dev environment
 * without Docker — CI-only in practice (.github/workflows/ci.yml's
 * `integration` job runs `db:migrate` before this).
 */
import { eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { AnalyticsService } from '../../src/modules/analytics/analytics.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

describe('Cash/KDS analytics — real Postgres', () => {
  // No longer conditional on DATABASE_URL: the harness supplies a database
  // either way now (a real server in CI, PGlite locally), so this suite finally
  // runs everywhere instead of only in a job that has never executed.
  //
  // The connection still opens in `beforeAll` rather than in this body — that
  // rule predates the change and still holds, since a describe body runs during
  // Jest's collection phase.
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let service: AnalyticsService;
  let tenantId: string;
  let legalEntityId: string;
  let locationId: string;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    service = new AnalyticsService(db);

    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: 'PG Test Tenant', slug: `pg-test-${Date.now()}` })
      .returning();
    tenantId = tenant.id;

    const [legalEntity] = await db
      .insert(schema.legalEntities)
      .values({ tenantId, name: 'PG Test LE', isDefault: true })
      .returning();
    legalEntityId = legalEntity.id;

    const [location] = await db
      .insert(schema.locations)
      .values({
        tenantId,
        legalEntityId,
        name: 'PG Test Location',
        code: `pg-${Date.now()}`,
        // Etc/GMT+12 is UTC-12 — the Etc/GMT+N sign convention is INVERTED
        // (POSIX style), and the range only goes up to +12; 'Etc/GMT+13' does
        // NOT exist and would make AT TIME ZONE fail. A fixed-offset zone (no
        // DST) keeps this deterministic year-round, and UTC-12 is far enough
        // west that a session closing just after UTC midnight lands on the
        // PREVIOUS local calendar date — which is what proves the bucketing
        // is genuinely location-local and not UTC.
        timezone: 'Etc/GMT+12',
      })
      .returning();
    locationId = location.id;
  });

  afterAll(async () => {
    // Deleted child-first, explicitly, rather than leaning on the tenant-level
    // ON DELETE CASCADE: several tables here point at their parent with
    // ON DELETE RESTRICT (orders.location_id and cash_sessions.location_id ->
    // locations, production_tickets.station_id -> kitchen_stations,
    // locations.legal_entity_id -> legal_entities). Postgres does not order
    // cascade actions across sibling tables to satisfy those, so a single
    // `DELETE FROM tenants` can abort on a RESTRICT violation depending on the
    // order it happens to process them in. Tables whose only parent link is
    // CASCADE (order_items, cash_movements, production_ticket_items) are left
    // to their parent's cascade.
    if (!db) return;
    await db
      .delete(schema.productionTickets)
      .where(eq(schema.productionTickets.tenantId, tenantId));
    await db.delete(schema.kitchenStations).where(eq(schema.kitchenStations.tenantId, tenantId));
    await db.delete(schema.orders).where(eq(schema.orders.tenantId, tenantId));
    await db.delete(schema.cashSessions).where(eq(schema.cashSessions.tenantId, tenantId));
    await db.delete(schema.employees).where(eq(schema.employees.tenantId, tenantId));
    await db.delete(schema.locations).where(eq(schema.locations.tenantId, tenantId));
    await db.delete(schema.legalEntities).where(eq(schema.legalEntities.tenantId, tenantId));
    await db.delete(schema.tenants).where(eq(schema.tenants.id, tenantId));
    await closePostgresTestDb();
  });

  describe('cashSessionVariance', () => {
    it('uključuje closed/reconciled, isključuje open, i grupiše po lokalnom datumu zatvaranja preko ponoći', async () => {
      const [openerA] = await db
        .insert(schema.employees)
        .values({ tenantId, firstName: 'Opener', lastName: 'A' })
        .returning();
      const [closerB] = await db
        .insert(schema.employees)
        .values({ tenantId, firstName: 'Closer', lastName: 'B' })
        .returning();

      // 2026-01-02T01:00:00Z u Etc/GMT+12 (UTC-12) je 2026-01-01 13:00 lokalno
      // — dan PRE UTC datuma, dokazuje da bucketing koristi lokalnu, ne UTC zonu.
      const closedAtNearMidnight = new Date('2026-01-02T01:00:00Z');

      const [closedSession] = await db
        .insert(schema.cashSessions)
        .values({
          tenantId,
          locationId,
          employeeId: openerA.id,
          status: 'closed',
          openingFloatMinor: 1000,
          closingCountMinor: 900,
          expectedCashMinor: 1000,
          varianceMinor: -100,
          openedAt: new Date('2026-01-01T20:00:00Z'),
          closedAt: closedAtNearMidnight,
        })
        .returning();

      await db.insert(schema.cashMovements).values({
        cashSessionId: closedSession.id,
        type: 'close_count',
        amountMinor: 900,
        employeeId: closerB.id,
      });

      const [openSession] = await db
        .insert(schema.cashSessions)
        .values({
          tenantId,
          locationId,
          employeeId: openerA.id,
          status: 'open',
          openingFloatMinor: 500,
          openedAt: new Date('2026-01-01T20:00:00Z'),
        })
        .returning();

      const rows = await service.cashSessionVariance({
        locationId,
        tenantId,
        from: '2026-01-01',
        to: '2026-01-01',
      });

      const sessionIds = rows.map((r) => r.sessionId);
      expect(sessionIds).toContain(closedSession.id);
      expect(sessionIds).not.toContain(openSession.id);

      const row = rows.find((r) => r.sessionId === closedSession.id)!;
      expect(row.openedByEmployeeName).toBe('Opener A');
      expect(row.latestCloseCountByEmployeeName).toBe('Closer B');
      expect(row.varianceMinor).toBe(-100);
    });

    it('employeeId filter pogađa opener-a ILI poslednjeg close_count zaposlenog, ne bilo koji istorijski close_count (Critical fix regresija)', async () => {
      const [opener] = await db
        .insert(schema.employees)
        .values({ tenantId, firstName: 'Opener2', lastName: 'X' })
        .returning();
      const [olderCloser] = await db
        .insert(schema.employees)
        .values({ tenantId, firstName: 'Older', lastName: 'Closer' })
        .returning();
      const [latestCloser] = await db
        .insert(schema.employees)
        .values({ tenantId, firstName: 'Latest', lastName: 'Closer' })
        .returning();

      const [session] = await db
        .insert(schema.cashSessions)
        .values({
          tenantId,
          locationId,
          employeeId: opener.id,
          status: 'closed',
          openingFloatMinor: 1000,
          closingCountMinor: 1000,
          expectedCashMinor: 1000,
          varianceMinor: 0,
          openedAt: new Date('2026-02-01T10:00:00Z'),
          closedAt: new Date('2026-02-01T20:00:00Z'),
        })
        .returning();

      // Stariji close_count (ispravljen) pa noviji — lateral join mora izabrati NOVIJI.
      await db.insert(schema.cashMovements).values({
        cashSessionId: session.id,
        type: 'close_count',
        amountMinor: 950,
        employeeId: olderCloser.id,
        createdAt: new Date('2026-02-01T19:00:00Z'),
      });
      await db.insert(schema.cashMovements).values({
        cashSessionId: session.id,
        type: 'close_count',
        amountMinor: 1000,
        employeeId: latestCloser.id,
        createdAt: new Date('2026-02-01T20:00:00Z'),
      });

      const filters = { locationId, tenantId, from: '2026-02-01', to: '2026-02-01' };

      const byOlderCloser = await service.cashSessionVariance({
        ...filters,
        employeeId: olderCloser.id,
      });
      expect(byOlderCloser.map((r) => r.sessionId)).not.toContain(session.id);

      const byLatestCloser = await service.cashSessionVariance({
        ...filters,
        employeeId: latestCloser.id,
      });
      const found = byLatestCloser.find((r) => r.sessionId === session.id);
      expect(found).toBeDefined();
      expect(found!.latestCloseCountByEmployeeName).toBe('Latest Closer');
    });
  });

  describe('kdsSlaBreachRate', () => {
    it('poštuje per-stanica override (uključujući ne-celobrojan) i >= granicu prekršaja', async () => {
      const [station] = await db
        .insert(schema.kitchenStations)
        .values({
          tenantId,
          locationId,
          code: `pg-station-${Date.now()}`,
          name: 'PG Test Station',
          settings: { slaCriticalSeconds: 100.5 },
        })
        .returning();

      const [order] = await db
        .insert(schema.orders)
        .values({
          tenantId,
          locationId,
          orderNumber: Math.floor(Math.random() * 1_000_000),
          businessDate: '2026-03-01',
        })
        .returning();

      const [ticket] = await db
        .insert(schema.productionTickets)
        .values({
          tenantId,
          locationId,
          stationId: station.id,
          sourceOrderId: order.id,
          sourceOrderNumber: order.orderNumber,
          sourceRoundId: crypto.randomUUID(),
          orderTypeSnapshot: 'dine_in',
          sentAt: new Date('2026-03-01T10:00:00Z'),
        })
        .returning();

      const [orderItemAtThreshold] = await db
        .insert(schema.orderItems)
        .values({ orderId: order.id, productName: 'Item at threshold' })
        .returning();
      const [orderItemUnderThreshold] = await db
        .insert(schema.orderItems)
        .values({ orderId: order.id, productName: 'Item under threshold' })
        .returning();

      // Stavka tačno na pragu (100.5s) — mora se brojati kao prekršaj (>=).
      await db.insert(schema.productionTicketItems).values({
        productionTicketId: ticket.id,
        sourceOrderItemId: orderItemAtThreshold.id,
        nameSnapshot: 'Item at threshold',
        queuedAt: new Date('2026-03-01T10:00:00.000Z'),
        readyAt: new Date('2026-03-01T10:01:40.500Z'), // +100.5s
      });
      // Stavka ispod praga — ne broji se.
      await db.insert(schema.productionTicketItems).values({
        productionTicketId: ticket.id,
        sourceOrderItemId: orderItemUnderThreshold.id,
        nameSnapshot: 'Item under threshold',
        queuedAt: new Date('2026-03-01T10:00:00.000Z'),
        readyAt: new Date('2026-03-01T10:01:00.000Z'), // +60s
      });

      const rows = await service.kdsSlaBreachRate({
        locationId,
        tenantId,
        stationId: station.id,
        from: '2026-03-01',
        to: '2026-03-01',
      });

      expect(rows).toHaveLength(1);
      expect(rows[0].totalCount).toBe(2);
      expect(rows[0].breachCount).toBe(1);
      expect(rows[0].breachRatePercent).toBeCloseTo(50, 5);
    });
  });

  describe('kdsTicketPerformance', () => {
    it('računa P50/P90/P95 preko percentile_cont — provereno ručno na 10 ravnomerno raspoređenih vrednosti', async () => {
      const [station] = await db
        .insert(schema.kitchenStations)
        .values({
          tenantId,
          locationId,
          code: `pg-station-perf-${Date.now()}`,
          name: 'PG Performance Station',
        })
        .returning();

      const [order] = await db
        .insert(schema.orders)
        .values({
          tenantId,
          locationId,
          orderNumber: Math.floor(Math.random() * 1_000_000),
          businessDate: '2026-03-02',
        })
        .returning();

      const [ticket] = await db
        .insert(schema.productionTickets)
        .values({
          tenantId,
          locationId,
          stationId: station.id,
          sourceOrderId: order.id,
          sourceOrderNumber: order.orderNumber,
          sourceRoundId: crypto.randomUUID(),
          orderTypeSnapshot: 'dine_in',
          sentAt: new Date('2026-03-02T10:00:00Z'),
        })
        .returning();

      // 10 stavki sa elapsed vremenima 10s, 20s, ..., 100s (queuedAt fiksan,
      // readyAt pomeren). Ravnomeran razmak čini percentile_cont ručno
      // proverljivim linearnom interpolacijom:
      //   P50: rank = 0.5*(10-1) = 4.5  -> (arr[4]+arr[5])/2 = (50+60)/2 = 55
      //   P90: rank = 0.9*9 = 8.1       -> arr[8] + 0.1*(arr[9]-arr[8]) = 90 + 1 = 91
      //   P95: rank = 0.95*9 = 8.55     -> arr[8] + 0.55*(arr[9]-arr[8]) = 90 + 5.5 = 95.5
      // (0-indexed arr = [10,20,...,100])
      for (let i = 1; i <= 10; i++) {
        const [item] = await db
          .insert(schema.orderItems)
          .values({ orderId: order.id, productName: `Item ${i}` })
          .returning();
        await db.insert(schema.productionTicketItems).values({
          productionTicketId: ticket.id,
          sourceOrderItemId: item.id,
          nameSnapshot: `Item ${i}`,
          queuedAt: new Date('2026-03-02T10:00:00.000Z'),
          readyAt: new Date(new Date('2026-03-02T10:00:00.000Z').getTime() + i * 10_000),
        });
      }

      const rows = await service.kdsTicketPerformance({
        locationId,
        tenantId,
        stationId: station.id,
        from: '2026-03-02',
        to: '2026-03-02',
      });

      expect(rows).toHaveLength(1);
      expect(rows[0].ticketCount).toBe(1);
      expect(rows[0].ticketItemCount).toBe(10);
      expect(rows[0].avgElapsedSeconds).toBeCloseTo(55, 5);
      expect(rows[0].medianElapsedSeconds).toBeCloseTo(55, 5);
      expect(rows[0].p90ElapsedSeconds).toBeCloseTo(91, 5);
      expect(rows[0].p95ElapsedSeconds).toBeCloseTo(95.5, 5);
    });
  });
});
