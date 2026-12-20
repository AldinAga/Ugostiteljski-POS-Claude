import { ConflictException, HttpException, NotFoundException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { GuestRequestsService } from '../../src/modules/guest-requests/guest-requests.service';
import { GuestRequestsEventsService } from '../../src/modules/guest-requests/guest-requests-events.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Real-SQL proof for call-waiter v2 (migration 0065). The unit spec runs against a scripted fake
 * chain and cannot tell `status = 'acknowledged'` from `status = 'open'` in the close claim, nor
 * evaluate the cooldown window or the rewritten CHECKs; these can.
 */
describe('GuestRequestsService call-waiter v2 (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let service: GuestRequestsService;
  const OLD_FLAG = process.env.CALL_WAITER_V2_ENABLED;

  beforeAll(async () => {
    process.env.CALL_WAITER_V2_ENABLED = 'true';
    db = await getPostgresTestDb();
    service = new GuestRequestsService(db as any, new GuestRequestsEventsService());
  });

  afterAll(async () => {
    if (OLD_FLAG === undefined) delete process.env.CALL_WAITER_V2_ENABLED;
    else process.env.CALL_WAITER_V2_ENABLED = OLD_FLAG;
    await closePostgresTestDb();
  });

  async function seedVenue() {
    const suffix = `v2-${Date.now()}-${Math.random().toString(36).slice(2)}`;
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
    const [table] = await db
      .insert(schema.tables)
      .values({ areaId: area.id, number: 4 })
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
    return { tenantId: tenant.id, tableId: table.id, employeeId: employee.id };
  }

  async function acknowledged(
    v: Awaited<ReturnType<typeof seedVenue>>,
    type: 'call_waiter' | 'request_bill'
  ) {
    const { request } = await service.createForTable({
      tenantId: v.tenantId,
      tableId: v.tableId,
      type,
    });
    await service.acknowledge(v.tenantId, request.id, v.employeeId);
    return request.id;
  }

  describe('close', () => {
    it('refuses an open (not yet acknowledged) request with 409 and leaves it open', async () => {
      const v = await seedVenue();
      const { request } = await service.createForTable({
        tenantId: v.tenantId,
        tableId: v.tableId,
        type: 'call_waiter',
      });

      await expect(service.close(v.tenantId, request.id)).rejects.toBeInstanceOf(ConflictException);

      const [row] = await db
        .select()
        .from(schema.guestRequests)
        .where(eq(schema.guestRequests.id, request.id));
      expect(row.status).toBe('open');
    });

    it('closes an acknowledged request once; the second close loses with 409', async () => {
      const v = await seedVenue();
      const id = await acknowledged(v, 'call_waiter');

      const view = await service.close(v.tenantId, id);
      expect(view.status).toBe('closed');
      expect(view.closedReason).toBe('done');
      expect(view.closedAt).toBeInstanceOf(Date);

      await expect(service.close(v.tenantId, id)).rejects.toBeInstanceOf(ConflictException);
    });

    it('another tenant cannot close it: 404, and the row is untouched', async () => {
      const v = await seedVenue();
      const other = await seedVenue();
      const id = await acknowledged(v, 'call_waiter');

      await expect(service.close(other.tenantId, id)).rejects.toBeInstanceOf(NotFoundException);

      const [row] = await db
        .select()
        .from(schema.guestRequests)
        .where(eq(schema.guestRequests.id, id));
      expect(row.status).toBe('acknowledged');
    });

    it('two waiters closing at once: exactly one wins', async () => {
      const v = await seedVenue();
      const id = await acknowledged(v, 'call_waiter');

      const results = await Promise.allSettled([
        service.close(v.tenantId, id),
        service.close(v.tenantId, id),
      ]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    });
  });

  describe('cooldown', () => {
    it('a guest cannot re-send the same request right after a waiter took it', async () => {
      const v = await seedVenue();
      await acknowledged(v, 'call_waiter');

      const err = await service
        .createForTable({ tenantId: v.tenantId, tableId: v.tableId, type: 'call_waiter' })
        .catch((e) => e);

      expect(err).toBeInstanceOf(HttpException);
      expect(err.getStatus()).toBe(429);
    });

    it('is per type: asking for the bill is still allowed', async () => {
      const v = await seedVenue();
      await acknowledged(v, 'call_waiter');

      const out = await service.createForTable({
        tenantId: v.tenantId,
        tableId: v.tableId,
        type: 'request_bill',
      });

      expect(out.created).toBe(true);
    });

    it('ends after 60 s: an acknowledgement older than that no longer blocks', async () => {
      const v = await seedVenue();
      const id = await acknowledged(v, 'call_waiter');
      await db
        .update(schema.guestRequests)
        .set({ acknowledgedAt: new Date(Date.now() - 61_000) })
        .where(eq(schema.guestRequests.id, id));

      const out = await service.createForTable({
        tenantId: v.tenantId,
        tableId: v.tableId,
        type: 'call_waiter',
      });

      expect(out.created).toBe(true);
    });
  });

  describe('rewritten CHECK constraints', () => {
    it("a 'closed' row without closed_at is rejected", async () => {
      const v = await seedVenue();
      const id = await acknowledged(v, 'call_waiter');

      await expect(
        db
          .update(schema.guestRequests)
          .set({ status: 'closed' })
          .where(eq(schema.guestRequests.id, id))
      ).rejects.toThrow();
    });

    it("an 'acknowledged' row without acknowledged_at is still rejected", async () => {
      const v = await seedVenue();
      const { request } = await service.createForTable({
        tenantId: v.tenantId,
        tableId: v.tableId,
        type: 'call_waiter',
      });

      await expect(
        db
          .update(schema.guestRequests)
          .set({ status: 'acknowledged' })
          .where(eq(schema.guestRequests.id, request.id))
      ).rejects.toThrow();
    });
  });
});
