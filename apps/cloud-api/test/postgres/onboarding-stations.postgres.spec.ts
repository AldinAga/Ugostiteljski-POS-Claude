import { BadRequestException, ConflictException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { sql } from 'drizzle-orm';
import { FirstRunStepsService } from '../../src/modules/onboarding/first-run-steps.service';
import { OnboardingService } from '../../src/modules/onboarding/onboarding.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * The stations step writes rows keyed on (location_id, code). These specs run against SQL because
 * the guarantees (idempotent upsert, tenant-scoped reads, a rolled-back claim) live in statements a
 * hand-rolled fake would not evaluate.
 */
describe('first-run step "Stanice"', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let onboarding: OnboardingService;
  let service: FirstRunStepsService;

  const DEFAULTS = [
    { code: 'Kitchen' as const, name: 'Kuhinja' },
    { code: 'Beverages' as const, name: 'Šank' },
    { code: 'Pastry' as const, name: 'Poslastičarnica' },
  ];

  async function seedTenantWithLocation(): Promise<{ tenantId: string; locationId: string }> {
    const tenantId = randomUUID();
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${tenantId}, 'Stanice', ${'st-' + tenantId})`
    );
    await db.execute(
      sql`insert into legal_entities (tenant_id, name, address, is_default)
          values (${tenantId}, 'Firma', '{}'::jsonb, true)`
    );
    const { locationId } = await service.createLocation(tenantId, { name: 'Lokal' });
    return { tenantId, locationId };
  }

  async function stationRows(tenantId: string) {
    const res: any = await db.execute(
      sql`select id, code, name, display_order from kitchen_stations
          where tenant_id = ${tenantId} order by display_order`
    );
    return res.rows as Array<{ id: string; code: string; name: string; display_order: number }>;
  }

  beforeAll(async () => {
    db = await getPostgresTestDb();
    onboarding = new OnboardingService(db as any);
    service = new FirstRunStepsService(db as any, onboarding, {} as any);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('creates the three default stations with Serbian names', async () => {
    const { tenantId } = await seedTenantWithLocation();

    const result = await service.createStations(tenantId, { stations: DEFAULTS });

    const rows = await stationRows(tenantId);
    expect(rows.map((r) => r.name)).toEqual(['Kuhinja', 'Šank', 'Poslastičarnica']);
    expect(rows.map((r) => r.code)).toEqual(['Kitchen', 'Beverages', 'Pastry']);
    expect(rows.map((r) => r.display_order)).toEqual([1, 2, 3]);
    expect(result.stationIdsByCode).toEqual({
      Kitchen: rows[0].id,
      Beverages: rows[1].id,
      Pastry: rows[2].id,
    });
    const progress = await onboarding.getProgress(tenantId);
    expect(progress.steps.find((s) => s.key === 'stations')?.status).toBe('done');
  });

  it('repeating the call creates no duplicates and returns the same ids', async () => {
    const { tenantId } = await seedTenantWithLocation();
    const first = await service.createStations(tenantId, { stations: DEFAULTS });

    const second = await service.createStations(tenantId, { stations: DEFAULTS });

    expect(second.stationIdsByCode).toEqual(first.stationIdsByCode);
    expect(first.created).toEqual(['Kitchen', 'Beverages', 'Pastry']);
    expect(first.kept).toEqual([]);
    expect(second.created).toEqual([]);
    expect(second.kept).toEqual(['Kitchen', 'Beverages', 'Pastry']);
    expect(await stationRows(tenantId)).toHaveLength(3);
  });

  it('a renamed station keeps its code', async () => {
    const { tenantId } = await seedTenantWithLocation();

    await service.createStations(tenantId, {
      stations: [
        { code: 'Kitchen', name: 'Kuhinja' },
        { code: 'Beverages', name: 'Bar' },
      ],
    });

    const rows = await stationRows(tenantId);
    expect(rows.find((r) => r.code === 'Beverages')?.name).toBe('Bar');
    expect(rows.map((r) => r.code)).toEqual(['Kitchen', 'Beverages']);
  });

  it('keeps a station that already exists at the location and reports it as kept', async () => {
    const { tenantId, locationId } = await seedTenantWithLocation();
    await db.execute(
      sql`insert into kitchen_stations (tenant_id, location_id, code, name, display_order)
          values (${tenantId}, ${locationId}, 'Beverages', 'Moj šank', 7)`
    );

    // Resolves (the controller answers 200 for it) instead of failing on the unique index.
    const result = await service.createStations(tenantId, { stations: DEFAULTS });

    const rows = await stationRows(tenantId);
    expect(rows).toHaveLength(3);
    expect(rows.find((r) => r.code === 'Beverages')?.name).toBe('Moj šank');
    expect(result.kept).toEqual(['Beverages']);
    expect(result.created).toEqual(['Kitchen', 'Pastry']);
    expect(result.stationIdsByCode.Beverages).toBe(rows.find((r) => r.code === 'Beverages')?.id);
    const progress = await onboarding.getProgress(tenantId);
    expect(progress.steps.find((s) => s.key === 'stations')?.status).toBe('done');
  });

  it('counts an inactive station as existing: kept, not reactivated or renamed', async () => {
    const { tenantId, locationId } = await seedTenantWithLocation();
    await db.execute(
      sql`insert into kitchen_stations (tenant_id, location_id, code, name, is_active)
          values (${tenantId}, ${locationId}, 'Kitchen', 'Stara kuhinja', false)`
    );

    const result = await service.createStations(tenantId, { stations: DEFAULTS });

    expect(result.kept).toEqual(['Kitchen']);
    const row: any = await db.execute(
      sql`select name, is_active from kitchen_stations where location_id = ${locationId} and code = 'Kitchen'`
    );
    expect(row.rows).toEqual([{ name: 'Stara kuhinja', is_active: false }]);
  });

  it('a requested code the tenant cannot see rolls the claim back', async () => {
    const a = await seedTenantWithLocation();
    const b = await seedTenantWithLocation();
    // A row on A's location that carries tenant B: the insert is skipped by the unique index,
    // and A's tenant-filtered read cannot see it.
    await db.execute(
      sql`insert into kitchen_stations (tenant_id, location_id, code, name)
          values (${b.tenantId}, ${a.locationId}, 'Kitchen', 'Tudja')`
    );

    const attempt = service.createStations(a.tenantId, { stations: DEFAULTS });
    await expect(attempt).rejects.toBeInstanceOf(ConflictException);
    // The owner reads the stations by the names the wizard showed, never by their codes.
    await expect(attempt).rejects.toThrow('Stanice nisu napravljene: Kuhinja.');

    expect(await stationRows(a.tenantId)).toHaveLength(0);
    const progress = await onboarding.getProgress(a.tenantId);
    expect(progress.steps.find((s) => s.key === 'stations')?.status).toBe('pending');
  });

  it('a repeat call never renames: only the first create sets the names', async () => {
    const { tenantId } = await seedTenantWithLocation();
    await service.createStations(tenantId, { stations: DEFAULTS });

    await service.createStations(tenantId, {
      stations: [{ code: 'Beverages', name: 'Bar' }],
    });

    const rows = await stationRows(tenantId);
    expect(rows.find((r) => r.code === 'Beverages')?.name).toBe('Šank');
  });

  it('refuses before the location step with a 409 and leaves no claim', async () => {
    const tenantId = randomUUID();
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${tenantId}, 'Bez lokala', ${'nl-' + tenantId})`
    );

    const attempt = service.createStations(tenantId, { stations: DEFAULTS });

    await expect(attempt).rejects.toBeInstanceOf(ConflictException);
    await expect(attempt).rejects.toThrow('Prvo napravite lokal.');
    expect(await stationRows(tenantId)).toHaveLength(0);
    const progress = await onboarding.getProgress(tenantId);
    expect(progress.steps.find((s) => s.key === 'stations')?.status).toBe('pending');
  });

  it('a skipped step can still be completed and upgrades to done', async () => {
    const { tenantId } = await seedTenantWithLocation();
    await onboarding.skip(tenantId, 'stations');

    await service.createStations(tenantId, { stations: DEFAULTS });

    expect(await stationRows(tenantId)).toHaveLength(3);
    const progress = await onboarding.getProgress(tenantId);
    expect(progress.steps.find((s) => s.key === 'stations')?.status).toBe('done');
  });

  it('never touches another tenant stations', async () => {
    const a = await seedTenantWithLocation();
    const b = await seedTenantWithLocation();
    await service.createStations(a.tenantId, { stations: DEFAULTS });

    const result = await service.createStations(b.tenantId, {
      stations: [{ code: 'Kitchen', name: 'Moja kuhinja' }],
    });

    const rowsA = await stationRows(a.tenantId);
    const rowsB = await stationRows(b.tenantId);
    expect(rowsA.map((r) => r.name)).toEqual(['Kuhinja', 'Šank', 'Poslastičarnica']);
    expect(rowsB.map((r) => r.name)).toEqual(['Moja kuhinja']);
    expect(result.stationIdsByCode.Kitchen).toBe(rowsB[0].id);
    expect(rowsA.map((r) => r.id)).not.toContain(result.stationIdsByCode.Kitchen);
  });

  it('reports only the wizard location and tenant, not other rows nearby', async () => {
    const a = await seedTenantWithLocation();
    const b = await seedTenantWithLocation();
    // A second location of the same tenant with its own station, and a row that claims tenant B
    // but sits on tenant A's location: neither may leak into A's answer.
    const le: any = await db.execute(
      sql`select id from legal_entities where tenant_id = ${a.tenantId}`
    );
    const otherLoc = randomUUID();
    await db.execute(
      sql`insert into locations (id, tenant_id, legal_entity_id, name, code)
          values (${otherLoc}, ${a.tenantId}, ${le.rows[0].id}, 'Drugi', 'L9')`
    );
    await db.execute(
      sql`insert into kitchen_stations (tenant_id, location_id, code, name)
          values (${a.tenantId}, ${otherLoc}, 'Pastry', 'Tudja kuhinja'),
                 (${b.tenantId}, ${a.locationId}, 'Extra', 'Tudja stanica')`
    );

    const result = await service.createStations(a.tenantId, {
      stations: [{ code: 'Kitchen', name: 'Kuhinja' }],
    });

    expect(Object.keys(result.stationIdsByCode)).toEqual(['Kitchen']);
    const own: any = await db.execute(
      sql`select id from kitchen_stations where location_id = ${a.locationId}
          and tenant_id = ${a.tenantId} and code = 'Kitchen'`
    );
    expect(result.stationIdsByCode.Kitchen).toBe(own.rows[0].id);
  });

  it('refuses an unknown code or an empty name before opening a transaction', async () => {
    const { tenantId } = await seedTenantWithLocation();

    await expect(
      service.createStations(tenantId, { stations: [{ code: 'Grill' as any, name: 'Roštilj' }] })
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.createStations(tenantId, { stations: [{ code: 'Kitchen', name: '   ' }] })
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(await stationRows(tenantId)).toHaveLength(0);
  });
});
