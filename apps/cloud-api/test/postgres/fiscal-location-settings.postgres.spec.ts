import { randomUUID } from 'crypto';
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
  });
});
