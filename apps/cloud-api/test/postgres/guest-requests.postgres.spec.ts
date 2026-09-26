import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { GuestRequestsService } from '../../src/modules/guest-requests/guest-requests.service';
import { GuestRequestsEventsService } from '../../src/modules/guest-requests/guest-requests-events.service';
import type { GuestRequestEvent } from '../../src/modules/guest-requests/guest-requests.types';
import { requireRealConcurrency } from './concurrency-guard';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Real-SQL proof for guest requests: the partial unique index, tenant/location
 * scoping and table-from-token creation. A mocked Drizzle chain cannot evaluate
 * a partial index or a WHERE predicate (see CLAUDE.md "Testing traps"), so these
 * live here rather than in a unit spec.
 */
describe('GuestRequestsService (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let events: GuestRequestsEventsService;
  let service: GuestRequestsService;
  const created: GuestRequestEvent[] = [];

  beforeAll(async () => {
    db = await getPostgresTestDb();
    events = new GuestRequestsEventsService();
    events.onCreated((e) => created.push(e));
    service = new GuestRequestsService(db as any, events);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function seedVenue(label = 'v') {
    const suffix = `${label}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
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
        name: `L ${suffix}`,
        code: `l-${suffix}`,
      })
      .returning();
    const [area] = await db
      .insert(schema.areas)
      .values({ locationId: location.id, name: 'Sala', code: `a-${suffix}` })
      .returning();
    const [table4] = await db
      .insert(schema.tables)
      .values({ areaId: area.id, number: 4 })
      .returning();
    const [table5] = await db
      .insert(schema.tables)
      .values({ areaId: area.id, number: 5, name: 'Separe' })
      .returning();
    const [employee] = await db
      .insert(schema.employees)
      .values({
        tenantId: tenant.id,
        locationId: location.id,
        firstName: 'Konobar',
        lastName: suffix,
        email: `k-${suffix}@example.test`,
        employeeCode: `k-${suffix}`,
      })
      .returning();
    return {
      tenantId: tenant.id,
      locationId: location.id,
      table4: table4.id,
      table5: table5.id,
      employeeId: employee.id,
    };
  }

  it('creates an open request whose location comes from the table, labelled "Sto 4"', async () => {
    const v = await seedVenue();
    const { request, created: isNew } = await service.createForTable({
      tenantId: v.tenantId,
      tableId: v.table4,
      type: 'request_bill',
    });
    expect(isNew).toBe(true);
    expect(request).toMatchObject({
      locationId: v.locationId,
      tableId: v.table4,
      tableLabel: 'Sto 4',
      type: 'request_bill',
      status: 'open',
      acknowledgedAt: null,
    });
    expect(created.some((e) => e.request.id === request.id && e.tenantId === v.tenantId)).toBe(
      true
    );
  });

  it('second create returns the same open request and emits nothing new', async () => {
    const v = await seedVenue();
    const first = await service.createForTable({
      tenantId: v.tenantId,
      tableId: v.table4,
      type: 'call_waiter',
    });
    const emittedBefore = created.length;
    const second = await service.createForTable({
      tenantId: v.tenantId,
      tableId: v.table4,
      type: 'call_waiter',
    });
    expect(second.created).toBe(false);
    expect(second.request.id).toBe(first.request.id);
    expect(created.length).toBe(emittedBefore);
  });

  it('different types on one table are independent', async () => {
    const v = await seedVenue();
    const a = await service.createForTable({
      tenantId: v.tenantId,
      tableId: v.table4,
      type: 'call_waiter',
    });
    const b = await service.createForTable({
      tenantId: v.tenantId,
      tableId: v.table4,
      type: 'request_bill',
    });
    expect(b.created).toBe(true);
    expect(b.request.id).not.toBe(a.request.id);
  });

  it('the partial unique index itself rejects a second open row for (tenant, table, type)', async () => {
    const v = await seedVenue();
    const row = {
      tenantId: v.tenantId,
      locationId: v.locationId,
      tableId: v.table4,
      type: 'call_waiter' as const,
    };
    await db.insert(schema.guestRequests).values(row);
    await expect(db.insert(schema.guestRequests).values(row)).rejects.toThrow();
  });

  it('the index allows a new open row once the previous one is acknowledged', async () => {
    const v = await seedVenue();
    const row = {
      tenantId: v.tenantId,
      locationId: v.locationId,
      tableId: v.table4,
      type: 'call_waiter' as const,
    };
    const [first] = await db.insert(schema.guestRequests).values(row).returning();
    await db
      .update(schema.guestRequests)
      .set({ status: 'acknowledged', acknowledgedAt: new Date() })
      .where(eq(schema.guestRequests.id, first.id));
    await expect(db.insert(schema.guestRequests).values(row)).resolves.toBeDefined();
  });

  it('the CHECK refuses an acknowledged row without acknowledged_at', async () => {
    const v = await seedVenue();
    await expect(
      db.insert(schema.guestRequests).values({
        tenantId: v.tenantId,
        locationId: v.locationId,
        tableId: v.table4,
        type: 'call_waiter',
        status: 'acknowledged',
      })
    ).rejects.toThrow();
  });

  it('createForTable refuses a table of another tenant (token tenant wins)', async () => {
    const mine = await seedVenue('mine');
    const theirs = await seedVenue('theirs');
    await expect(
      service.createForTable({
        tenantId: mine.tenantId,
        tableId: theirs.table4,
        type: 'call_waiter',
      })
    ).rejects.toBeInstanceOf(NotFoundException);
    const rows = await db
      .select()
      .from(schema.guestRequests)
      .where(eq(schema.guestRequests.tableId, theirs.table4));
    expect(rows).toHaveLength(0);
  });

  it('listForTable returns only this table, newest first, uses the table name as label', async () => {
    const v = await seedVenue();
    await service.createForTable({ tenantId: v.tenantId, tableId: v.table5, type: 'call_waiter' });
    await service.createForTable({ tenantId: v.tenantId, tableId: v.table5, type: 'request_bill' });
    await service.createForTable({ tenantId: v.tenantId, tableId: v.table4, type: 'call_waiter' });
    const list = await service.listForTable(v.tenantId, v.table5);
    expect(list.map((r) => r.tableId)).toEqual([v.table5, v.table5]);
    expect(list[0].tableLabel).toBe('Separe');
    expect(list[0].createdAt.getTime()).toBeGreaterThanOrEqual(list[1].createdAt.getTime());
  });

  it('listForTable hides requests older than 2 hours', async () => {
    const v = await seedVenue();
    await db.insert(schema.guestRequests).values({
      tenantId: v.tenantId,
      locationId: v.locationId,
      tableId: v.table4,
      type: 'call_waiter',
      status: 'acknowledged',
      createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
      acknowledgedAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
    });
    expect(await service.listForTable(v.tenantId, v.table4)).toEqual([]);
  });

  it('listOpenForLocation returns open requests oldest first, never acknowledged ones', async () => {
    const v = await seedVenue();
    const a = await service.createForTable({
      tenantId: v.tenantId,
      tableId: v.table4,
      type: 'call_waiter',
    });
    const b = await service.createForTable({
      tenantId: v.tenantId,
      tableId: v.table5,
      type: 'request_bill',
    });
    await db
      .update(schema.guestRequests)
      .set({ status: 'acknowledged', acknowledgedAt: new Date() })
      .where(and(eq(schema.guestRequests.id, a.request.id)));
    const list = await service.listOpenForLocation(v.tenantId, v.locationId);
    expect(list.map((r) => r.id)).toEqual([b.request.id]);
    expect(list[0].tableLabel).toBe('Separe');
  });

  it('listOpenForLocation rejects a foreign location', async () => {
    const mine = await seedVenue('mine');
    const theirs = await seedVenue('theirs');
    await service.createForTable({
      tenantId: theirs.tenantId,
      tableId: theirs.table4,
      type: 'call_waiter',
    });
    await expect(
      service.listOpenForLocation(mine.tenantId, theirs.locationId)
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  describe('acknowledge', () => {
    const acked: GuestRequestEvent[] = [];
    beforeAll(() => events.onAcknowledged((e) => acked.push(e)));

    it('claims the open request, stamps who and when, emits once', async () => {
      const v = await seedVenue();
      const { request } = await service.createForTable({
        tenantId: v.tenantId,
        tableId: v.table4,
        type: 'call_waiter',
      });
      const result = await service.acknowledge(v.tenantId, request.id, v.employeeId);
      expect(result).toMatchObject({
        id: request.id,
        status: 'acknowledged',
        acknowledgedBy: v.employeeId,
        tableLabel: 'Sto 4',
      });
      expect(result.acknowledgedAt).toBeInstanceOf(Date);
      expect(acked.filter((e) => e.request.id === request.id)).toHaveLength(1);
    });

    it('a second acknowledge gets 409 "Zahtev je već preuzet"', async () => {
      const v = await seedVenue();
      const { request } = await service.createForTable({
        tenantId: v.tenantId,
        tableId: v.table4,
        type: 'call_waiter',
      });
      await service.acknowledge(v.tenantId, request.id, v.employeeId);
      await expect(service.acknowledge(v.tenantId, request.id, v.employeeId)).rejects.toThrow(
        'Zahtev je već preuzet'
      );
    });

    it("another tenant's id is a 404 and the row stays open", async () => {
      const mine = await seedVenue('mine');
      const theirs = await seedVenue('theirs');
      const { request } = await service.createForTable({
        tenantId: theirs.tenantId,
        tableId: theirs.table4,
        type: 'call_waiter',
      });
      await expect(
        service.acknowledge(mine.tenantId, request.id, mine.employeeId)
      ).rejects.toBeInstanceOf(NotFoundException);
      const [row] = await db
        .select()
        .from(schema.guestRequests)
        .where(eq(schema.guestRequests.id, request.id));
      expect(row.status).toBe('open');
    });
  });

  describe('acknowledge under real concurrency', () => {
    beforeAll(() => {
      requireRealConcurrency();
    });

    it('exactly one of two simultaneous acknowledges wins; the loser gets 409', async () => {
      const v = await seedVenue();
      const { request } = await service.createForTable({
        tenantId: v.tenantId,
        tableId: v.table4,
        type: 'request_bill',
      });
      const results = await Promise.allSettled([
        service.acknowledge(v.tenantId, request.id, v.employeeId),
        service.acknowledge(v.tenantId, request.id, v.employeeId),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason).toBeInstanceOf(ConflictException);
    });

    it('two simultaneous creates for one table and type leave exactly one open row', async () => {
      const v = await seedVenue();
      const results = await Promise.all([
        service.createForTable({ tenantId: v.tenantId, tableId: v.table4, type: 'call_waiter' }),
        service.createForTable({ tenantId: v.tenantId, tableId: v.table4, type: 'call_waiter' }),
      ]);
      expect(new Set(results.map((r) => r.request.id)).size).toBe(1);
      expect(results.filter((r) => r.created)).toHaveLength(1);
    });
  });
});
