import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { sql } from 'drizzle-orm';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { FiscalSettingsService } from '../../src/modules/fiscal/fiscal-settings.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

jest.setTimeout(120_000);

/**
 * Storno threshold settings against real SQL: tenant scoping, the atomic upsert and the
 * monotonic acknowledgement are SQL predicates, which a hand-rolled fake would not evaluate.
 */
describe('FiscalSettingsService (real SQL)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let service: FiscalSettingsService;
  const auditLog = jest.fn(async (_entry: any) => undefined);

  async function makeTenant(): Promise<{ tenantId: string; locationId: string }> {
    const tenantId = randomUUID();
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${tenantId}, 'fls', ${'fls-' + tenantId})`
    );
    const le: any = await db.execute(
      sql`insert into legal_entities (tenant_id, name, address, is_default)
          values (${tenantId}, 'Firma', '{}'::jsonb, true) returning id`
    );
    const locationId = randomUUID();
    await db.execute(
      sql`insert into locations (id, tenant_id, legal_entity_id, name, code)
          values (${locationId}, ${tenantId}, ${le.rows[0].id}, 'Lokal', ${'L-' + locationId.slice(0, 8)})`
    );
    return { tenantId, locationId };
  }

  const settingsRows = async (tenantId: string) =>
    (
      (await db.execute(
        sql`select * from fiscal_location_settings where tenant_id = ${tenantId}`
      )) as any
    ).rows as any[];

  beforeAll(async () => {
    db = await getPostgresTestDb();
    service = new FiscalSettingsService(db as any, { log: auditLog } as any);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  beforeEach(() => auditLog.mockClear());

  it('no row reads as threshold 0, version 0, nothing applied', async () => {
    const a = await makeTenant();
    expect(await service.get(a.tenantId, a.locationId)).toEqual({
      locationId: a.locationId,
      thresholdMinor: 0,
      version: 0,
      appliedVersion: null,
      appliedThresholdMinor: null,
      appliedAt: null,
      updatedAt: null,
      updatedBy: null,
    });
  });

  it('the first write is version 1, every later one adds 1 in the same row', async () => {
    const a = await makeTenant();
    const actor = randomUUID();
    const v1 = await service.set(a.tenantId, a.locationId, 5000, actor);
    expect(v1).toMatchObject({ thresholdMinor: 5000, version: 1, updatedBy: actor });
    const v2 = await service.set(a.tenantId, a.locationId, 0, actor);
    expect(v2).toMatchObject({ thresholdMinor: 0, version: 2 });
    expect(await settingsRows(a.tenantId)).toHaveLength(1);
    expect(await service.get(a.tenantId, a.locationId)).toMatchObject({
      thresholdMinor: 0,
      version: 2,
    });
  });

  it('audits before and after', async () => {
    const a = await makeTenant();
    await service.set(a.tenantId, a.locationId, 100, undefined);
    await service.set(a.tenantId, a.locationId, 250, undefined);
    expect(auditLog).toHaveBeenLastCalledWith(
      expect.objectContaining({
        tenantId: a.tenantId,
        action: 'fiscal.storno_threshold.updated',
        locationId: a.locationId,
        metadata: {
          before: { thresholdMinor: 100 },
          after: { thresholdMinor: 250, version: 2 },
        },
      })
    );
  });

  it("tenant A can neither read nor write tenant B's location, and nothing is written", async () => {
    const a = await makeTenant();
    const b = await makeTenant();
    await expect(service.get(a.tenantId, b.locationId)).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.set(a.tenantId, b.locationId, 999, undefined)).rejects.toBeInstanceOf(
      NotFoundException
    );
    expect(await settingsRows(a.tenantId)).toHaveLength(0);
    expect(await settingsRows(b.tenantId)).toHaveLength(0);
    expect(auditLog).not.toHaveBeenCalled();
  });

  it('a write for tenant A never touches the same-numbered setting of tenant B', async () => {
    const a = await makeTenant();
    const b = await makeTenant();
    await service.set(b.tenantId, b.locationId, 700, undefined);
    await service.set(a.tenantId, a.locationId, 100, undefined);
    expect(await service.get(b.tenantId, b.locationId)).toMatchObject({
      thresholdMinor: 700,
      version: 1,
    });
  });

  describe('gateway side', () => {
    const gw = (t: { tenantId: string; locationId: string | null }) => t;

    it('pending shows only an unacknowledged version of the gateway’s own location', async () => {
      const a = await makeTenant();
      const other = await makeTenant();
      expect(await service.pendingForGateway(gw(a))).toEqual({ pending: null });
      await service.set(a.tenantId, a.locationId, 5000, undefined);
      await service.set(other.tenantId, other.locationId, 9999, undefined);
      expect(await service.pendingForGateway(gw(a))).toEqual({
        pending: { locationId: a.locationId, thresholdMinor: 5000, version: 1 },
      });
      // a gateway bound to no location sees nothing, whatever exists in the tenant
      expect(await service.pendingForGateway({ tenantId: a.tenantId, locationId: null })).toEqual({
        pending: null,
      });
      await service.acknowledge(gw(a), 1);
      expect(await service.pendingForGateway(gw(a))).toEqual({ pending: null });
      await service.set(a.tenantId, a.locationId, 6000, undefined);
      expect(await service.pendingForGateway(gw(a))).toEqual({
        pending: { locationId: a.locationId, thresholdMinor: 6000, version: 2 },
      });
    });

    it("a gateway cannot acknowledge another location's (or tenant's) version", async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      await service.set(b.tenantId, b.locationId, 100, undefined);
      await expect(service.acknowledge(gw(a), 1)).rejects.toBeInstanceOf(NotFoundException);
      // same tenant, different location with a row, gateway bound to a location with none
      const [row] = await settingsRows(b.tenantId);
      expect(row.applied_version).toBeNull();
      await expect(
        service.acknowledge({ tenantId: b.tenantId, locationId: a.locationId }, 1)
      ).rejects.toBeInstanceOf(NotFoundException);
      expect((await settingsRows(b.tenantId))[0].applied_version).toBeNull();
      // B's row exists at (b.tenant, b.location); a gateway of tenant A pointing at that location
      // must still miss it: the tenant predicate, not just the location, is what protects it.
      const forged = { tenantId: a.tenantId, locationId: b.locationId };
      expect(await service.pendingForGateway(forged)).toEqual({ pending: null });
      await expect(service.acknowledge(forged, 1)).rejects.toBeInstanceOf(NotFoundException);
      expect((await settingsRows(b.tenantId))[0].applied_version).toBeNull();
    });

    it('acknowledge records the version, rejects a never-issued one, never moves backwards', async () => {
      const a = await makeTenant();
      await service.set(a.tenantId, a.locationId, 100, undefined);
      await service.set(a.tenantId, a.locationId, 200, undefined);
      await expect(service.acknowledge(gw(a), 3)).rejects.toBeInstanceOf(NotFoundException);
      const ack2 = await service.acknowledge(gw(a), 2);
      expect(ack2).toMatchObject({ locationId: a.locationId, appliedVersion: 2 });
      expect(ack2.appliedAt).toBeInstanceOf(Date);
      // late ack of the older version: refused, applied stays 2
      await expect(service.acknowledge(gw(a), 1)).rejects.toBeInstanceOf(ConflictException);
      // replay of the same version: idempotent, same answer
      expect(await service.acknowledge(gw(a), 2)).toEqual(ack2);
      const view = await service.get(a.tenantId, a.locationId);
      expect(view.appliedVersion).toBe(2);
      expect(view.appliedAt).toEqual(ack2.appliedAt);
    });

    it('stores the confirmed value with the acknowledgement and never overwrites it with a stale ack', async () => {
      const a = await makeTenant();
      await service.set(a.tenantId, a.locationId, 100, undefined);
      expect(await service.get(a.tenantId, a.locationId)).toMatchObject({
        thresholdMinor: 100,
        appliedThresholdMinor: null,
      });
      await service.acknowledge(gw(a), 1);
      expect(await service.get(a.tenantId, a.locationId)).toMatchObject({
        appliedVersion: 1,
        appliedThresholdMinor: 100,
      });
      // admin changes it: the current value moves on, the confirmed one stays what the till has
      await service.set(a.tenantId, a.locationId, 200, undefined);
      expect(await service.get(a.tenantId, a.locationId)).toMatchObject({
        thresholdMinor: 200,
        version: 2,
        appliedVersion: 1,
        appliedThresholdMinor: 100,
      });
      // a replay of the old acknowledgement must not copy the newer value onto version 1
      await service.acknowledge(gw(a), 1);
      expect((await service.get(a.tenantId, a.locationId)).appliedThresholdMinor).toBe(100);
      await service.acknowledge(gw(a), 2);
      expect(await service.get(a.tenantId, a.locationId)).toMatchObject({
        appliedVersion: 2,
        appliedThresholdMinor: 200,
      });
    });

    it('refuses to acknowledge a superseded version and records nothing for it', async () => {
      const a = await makeTenant();
      await service.set(a.tenantId, a.locationId, 100, undefined);
      await service.set(a.tenantId, a.locationId, 200, undefined);
      // version 1 was issued but the row now holds version 2's value: confirming 1 would
      // attribute 200 to it
      await expect(service.acknowledge(gw(a), 1)).rejects.toBeInstanceOf(ConflictException);
      expect(await service.get(a.tenantId, a.locationId)).toMatchObject({
        appliedVersion: null,
        appliedThresholdMinor: null,
      });
    });

    it('acknowledging one location leaves a sibling location of the same tenant alone', async () => {
      const a = await makeTenant();
      const sibling = randomUUID();
      const le: any = await db.execute(
        sql`select id from legal_entities where tenant_id = ${a.tenantId} limit 1`
      );
      await db.execute(
        sql`insert into locations (id, tenant_id, legal_entity_id, name, code)
            values (${sibling}, ${a.tenantId}, ${le.rows[0].id}, 'Drugi', ${'L-' + sibling.slice(0, 8)})`
      );
      await service.set(a.tenantId, a.locationId, 100, undefined);
      await service.set(a.tenantId, sibling, 100, undefined);
      await service.acknowledge(gw(a), 1);
      expect(await service.get(a.tenantId, sibling)).toMatchObject({
        appliedVersion: null,
        appliedThresholdMinor: null,
      });
    });

    it('the acknowledgement of one location never writes into another tenant’s row', async () => {
      const a = await makeTenant();
      const b = await makeTenant();
      await service.set(a.tenantId, a.locationId, 300, undefined);
      await service.set(b.tenantId, b.locationId, 900, undefined);
      await service.acknowledge(gw(a), 1);
      expect(await service.get(b.tenantId, b.locationId)).toMatchObject({
        appliedVersion: null,
        appliedThresholdMinor: null,
      });
      // A gateway of tenant B pointing at A's location (a forged pair) must claim nothing: only
      // the tenant predicate separates this from A's own acknowledgement. A's row is unchanged.
      const c = await makeTenant();
      await service.set(c.tenantId, c.locationId, 700, undefined);
      await expect(
        service.acknowledge({ tenantId: b.tenantId, locationId: c.locationId }, 1)
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(await service.get(c.tenantId, c.locationId)).toMatchObject({
        appliedVersion: null,
        appliedThresholdMinor: null,
      });
    });
  });

  it('migration 0060 backfills only rows acknowledged at their current version', async () => {
    const file = path.join(
      __dirname,
      '../../src/database/migrations/0060_fiscal_applied_threshold.sql'
    );
    const backfill = fs.readFileSync(file, 'utf8').split('--> statement-breakpoint')[1];
    const same = await makeTenant();
    const older = await makeTenant();
    const none = await makeTenant();
    await service.set(same.tenantId, same.locationId, 111, undefined);
    await service.acknowledge(same, 1);
    await service.set(older.tenantId, older.locationId, 222, undefined);
    await service.acknowledge(older, 1);
    await service.set(older.tenantId, older.locationId, 333, undefined);
    await service.set(none.tenantId, none.locationId, 444, undefined);
    await db.execute(sql`update fiscal_location_settings set applied_threshold_minor = null`);
    await db.execute(sql.raw(backfill));
    const val = async (t: { tenantId: string }) =>
      (await settingsRows(t.tenantId))[0].applied_threshold_minor;
    expect(await val(same)).toBe(111);
    expect(await val(older)).toBeNull();
    expect(await val(none)).toBeNull();
  });
});
