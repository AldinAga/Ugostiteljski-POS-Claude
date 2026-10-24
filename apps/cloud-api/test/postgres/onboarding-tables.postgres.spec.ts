import { BadRequestException, ConflictException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { sql } from 'drizzle-orm';
import { FirstRunStepsService } from '../../src/modules/onboarding/first-run-steps.service';
import { OnboardingService } from '../../src/modules/onboarding/onboarding.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * The tables step writes areas keyed on (location_id, code) and tables keyed on (area_id, number).
 * Tables carry no tenant column, so their tenant scope is the location the step resolves for the
 * authenticated tenant. These specs run against SQL because that scope and the idempotent inserts
 * live in statements a hand-rolled fake would not evaluate.
 */
describe('first-run step "Stolovi"', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let onboarding: OnboardingService;
  let service: FirstRunStepsService;

  async function seedTenantWithLocation(): Promise<{ tenantId: string; locationId: string }> {
    const tenantId = randomUUID();
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${tenantId}, 'Stolovi', ${'tb-' + tenantId})`
    );
    await db.execute(
      sql`insert into legal_entities (tenant_id, name, address, is_default)
          values (${tenantId}, 'Firma', '{}'::jsonb, true)`
    );
    const { locationId } = await service.createLocation(tenantId, { name: 'Lokal' });
    return { tenantId, locationId };
  }

  async function areaRows(locationId: string) {
    const res: any = await db.execute(
      sql`select id, name, code from areas where location_id = ${locationId} order by created_at`
    );
    return res.rows as Array<{ id: string; name: string; code: string }>;
  }

  async function tableNumbers(areaId: string): Promise<number[]> {
    const res: any = await db.execute(
      sql`select number from tables where area_id = ${areaId} order by number`
    );
    return res.rows.map((r: any) => r.number);
  }

  async function stepStatus(tenantId: string) {
    const progress = await onboarding.getProgress(tenantId);
    return progress.steps.find((s) => s.key === 'tables')?.status;
  }

  beforeAll(async () => {
    db = await getPostgresTestDb();
    onboarding = new OnboardingService(db as any);
    service = new FirstRunStepsService(db as any, onboarding, {} as any);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('creates area Sala with tables 1..N', async () => {
    const { tenantId, locationId } = await seedTenantWithLocation();

    const result = await service.createTables(tenantId, 10);

    const areas = await areaRows(locationId);
    expect(areas).toHaveLength(1);
    expect(areas[0]).toMatchObject({ name: 'Sala', code: 'SALA' });
    expect(result).toEqual({ areaId: areas[0].id, created: 10, kept: 0 });
    expect(await tableNumbers(areas[0].id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(await stepStatus(tenantId)).toBe('done');
  });

  it('defaults to 10 tables', async () => {
    const { tenantId, locationId } = await seedTenantWithLocation();

    const result = await service.createTables(tenantId);

    expect(result.created).toBe(10);
    expect(await tableNumbers((await areaRows(locationId))[0].id)).toHaveLength(10);
  });

  it('raising the count adds only the missing tables', async () => {
    const { tenantId, locationId } = await seedTenantWithLocation();
    const first = await service.createTables(tenantId, 10);

    const second = await service.createTables(tenantId, 12);

    expect(second).toEqual({ areaId: first.areaId, created: 2, kept: 10 });
    expect(await tableNumbers(first.areaId)).toHaveLength(12);
    expect(await areaRows(locationId)).toHaveLength(1);
  });

  it('lowering the count deletes nothing and creates nothing', async () => {
    const { tenantId } = await seedTenantWithLocation();
    const first = await service.createTables(tenantId, 10);

    const second = await service.createTables(tenantId, 5);

    expect(second).toEqual({ areaId: first.areaId, created: 0, kept: 5 });
    expect(await tableNumbers(first.areaId)).toHaveLength(10);
  });

  it('count 0 and 201 are rejected before a transaction, as is a non-integer', async () => {
    const { tenantId, locationId } = await seedTenantWithLocation();

    for (const bad of [0, 201, -1, 2.5, Number.NaN]) {
      await expect(service.createTables(tenantId, bad)).rejects.toBeInstanceOf(BadRequestException);
    }

    expect(await areaRows(locationId)).toHaveLength(0);
    expect(await stepStatus(tenantId)).toBe('pending');
  });

  it('accepts the bounds 1 and 200', async () => {
    const a = await seedTenantWithLocation();
    const b = await seedTenantWithLocation();

    expect((await service.createTables(a.tenantId, 1)).created).toBe(1);
    expect((await service.createTables(b.tenantId, 200)).created).toBe(200);
  });

  it('keeps a Sala area that already exists and fills only the missing tables', async () => {
    const { tenantId, locationId } = await seedTenantWithLocation();
    const areaId = randomUUID();
    await db.execute(
      sql`insert into areas (id, location_id, name, code) values (${areaId}, ${locationId}, 'Moja sala', 'SALA')`
    );
    await db.execute(sql`insert into tables (area_id, number) values (${areaId}, 3)`);

    const result = await service.createTables(tenantId, 5);

    expect(result).toEqual({ areaId, created: 4, kept: 1 });
    expect(await tableNumbers(areaId)).toEqual([1, 2, 3, 4, 5]);
    expect((await areaRows(locationId))[0].name).toBe('Moja sala');
  });

  it('refuses an existing Sala that was switched off instead of filling a hidden area', async () => {
    const { tenantId, locationId } = await seedTenantWithLocation();
    const areaId = randomUUID();
    await db.execute(
      sql`insert into areas (id, location_id, name, code, is_active)
          values (${areaId}, ${locationId}, 'Stara sala', 'SALA', false)`
    );

    await expect(service.createTables(tenantId, 5)).rejects.toBeInstanceOf(ConflictException);

    expect(await tableNumbers(areaId)).toEqual([]);
    expect(await stepStatus(tenantId)).toBe('pending');
  });

  it('refuses before the location step with a 409 and leaves no claim', async () => {
    const tenantId = randomUUID();
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${tenantId}, 'Bez lokala', ${'tn-' + tenantId})`
    );

    const attempt = service.createTables(tenantId, 10);

    await expect(attempt).rejects.toBeInstanceOf(ConflictException);
    await expect(attempt).rejects.toThrow('Prvo napravite lokal.');
    expect(await stepStatus(tenantId)).toBe('pending');
  });

  it('a skipped step can still be completed and upgrades to done', async () => {
    const { tenantId } = await seedTenantWithLocation();
    await onboarding.skip(tenantId, 'tables');

    await service.createTables(tenantId, 4);

    expect(await stepStatus(tenantId)).toBe('done');
  });

  it("never touches another tenant's area: a Sala elsewhere is not adopted", async () => {
    const a = await seedTenantWithLocation();
    const b = await seedTenantWithLocation();
    // B's area is older and also coded SALA; A's own SALA exists too, so A's insert conflicts and
    // falls back to a lookup, which must stay on A's location.
    const bArea = randomUUID();
    const aArea = randomUUID();
    await db.execute(
      sql`insert into areas (id, location_id, name, code) values (${bArea}, ${b.locationId}, 'Tudja', 'SALA')`
    );
    await db.execute(
      sql`insert into areas (id, location_id, name, code) values (${aArea}, ${a.locationId}, 'Moja', 'SALA')`
    );

    const result = await service.createTables(a.tenantId, 3);

    expect(result.areaId).toBe(aArea);
    expect(await tableNumbers(aArea)).toEqual([1, 2, 3]);
    expect(await tableNumbers(bArea)).toEqual([]);
  });

  it("refuses a recorded location that is not the tenant's own and writes nothing", async () => {
    const a = await seedTenantWithLocation();
    const b = await seedTenantWithLocation();
    // Forge A's location step so it points at B's location.
    await db.execute(
      sql`update onboarding_steps set result_ref = ${b.locationId}
          where tenant_id = ${a.tenantId} and step_key = 'location'`
    );

    await expect(service.createTables(a.tenantId, 3)).rejects.toBeInstanceOf(ConflictException);

    expect(await areaRows(b.locationId)).toHaveLength(0);
    expect(await stepStatus(a.tenantId)).toBe('pending');
  });

  it('two concurrent calls leave exactly one area and one set of tables', async () => {
    const { tenantId, locationId } = await seedTenantWithLocation();

    const results = await Promise.allSettled([
      service.createTables(tenantId, 6),
      service.createTables(tenantId, 6),
    ]);

    // PGlite is single-connection, so this is a smoke check there; on real Postgres the unique
    // indexes are what hold. Either call may lose with a conflict, never with a duplicate.
    expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
    const areas = await areaRows(locationId);
    expect(areas).toHaveLength(1);
    expect(await tableNumbers(areas[0].id)).toEqual([1, 2, 3, 4, 5, 6]);
  });
});
