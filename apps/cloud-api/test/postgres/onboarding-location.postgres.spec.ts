import { NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { sql } from 'drizzle-orm';
import { FirstRunStepsService } from '../../src/modules/onboarding/first-run-steps.service';
import { OnboardingService } from '../../src/modules/onboarding/onboarding.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * The location step is the root of the wizard: every later step hangs off its result_ref. These
 * specs run against SQL because the guarantees (one claim winner, tenant-scoped adoption) live in
 * statements a hand-rolled fake would not evaluate.
 */
describe('first-run step "Lokal"', () => {
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const tenantC = randomUUID();
  const tenantNoEntity = randomUUID();
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let onboarding: OnboardingService;
  let service: FirstRunStepsService;
  let locationOfB: string;

  async function seedTenant(id: string, entity?: { name: string; street?: string }) {
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${id}, 'Lokal', ${'loc-' + id})`
    );
    if (entity) {
      await db.execute(
        sql`insert into legal_entities (tenant_id, name, address, is_default)
            values (${id}, ${entity.name}, ${JSON.stringify(entity.street ? { street: entity.street } : {})}::jsonb, true)`
      );
    }
  }

  async function locationCount(tenantId: string): Promise<number> {
    const res: any = await db.execute(
      sql`select count(*)::int as n from locations where tenant_id = ${tenantId} and is_active = true`
    );
    return res.rows[0].n;
  }

  beforeAll(async () => {
    db = await getPostgresTestDb();
    onboarding = new OnboardingService(db as any);
    service = new FirstRunStepsService(db as any, onboarding, {} as any);
    await seedTenant(tenantA, { name: 'Gostionica A d.o.o.', street: 'Terazije 23' });
    await seedTenant(tenantB, { name: 'Gostionica B d.o.o.' });
    await seedTenant(tenantC, { name: 'Gostionica C d.o.o.' });
    await seedTenant(tenantNoEntity);
    // Tenant B owns a real location, so "another tenant's id" is a genuine foreign row.
    locationOfB = (await service.createLocation(tenantB, { name: 'Lokal B' })).locationId;
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('creates one location and claims the step', async () => {
    const result = await service.createLocation(tenantA, {
      name: 'Kafana',
      address: 'Knez Mihailova 1',
    });

    expect(result.created).toBe(true);
    expect(await locationCount(tenantA)).toBe(1);
    expect((await onboarding.getProgress(tenantA)).locationId).toBe(result.locationId);
    const row: any = await db.execute(
      sql`select name, code, address, legal_entity_id from locations where id = ${result.locationId}`
    );
    expect(row.rows[0].name).toBe('Kafana');
    expect(row.rows[0].code).toBe('L1');
    expect(row.rows[0].address).toEqual({ street: 'Knez Mihailova 1' });
  });

  it('a second call returns the same location without creating another', async () => {
    const first = await service.createLocation(tenantA, { name: 'Drugi naziv' });

    expect(first.created).toBe(false);
    expect(first.locationId).toBe((await onboarding.getProgress(tenantA)).locationId);
    expect(await locationCount(tenantA)).toBe(1);
  });

  it('useExistingLocationId of another tenant is refused', async () => {
    expect(await locationCount(tenantA)).toBe(1);
    await expect(
      service.createLocation(tenantC, { useExistingLocationId: locationOfB })
    ).rejects.toBeInstanceOf(NotFoundException);

    // The refused adoption must leave no claim behind.
    expect((await onboarding.getProgress(tenantC)).locationId).toBeNull();
    expect(await locationCount(tenantC)).toBe(0);
  });

  it('adopts the tenant own existing location instead of creating one', async () => {
    // A fresh tenant that already owns a location from before the wizard existed.
    const t = randomUUID();
    await seedTenant(t, { name: 'Postojeci' });
    const le: any = await db.execute(sql`select id from legal_entities where tenant_id = ${t}`);
    const locId = randomUUID();
    await db.execute(
      sql`insert into locations (id, tenant_id, legal_entity_id, name, code) values (${locId}, ${t}, ${le.rows[0].id}, 'Stari', 'L1')`
    );

    const result = await service.createLocation(t, { useExistingLocationId: locId });

    expect(result).toEqual({ locationId: locId, created: false });
    expect((await onboarding.getProgress(t)).locationId).toBe(locId);
    expect(await locationCount(t)).toBe(1);
  });

  it('picks a free code when L1 is already taken', async () => {
    const t = randomUUID();
    await seedTenant(t, { name: 'Zauzet kod' });
    const le: any = await db.execute(sql`select id from legal_entities where tenant_id = ${t}`);
    await db.execute(
      sql`insert into locations (tenant_id, legal_entity_id, name, code) values (${t}, ${le.rows[0].id}, 'Prvi', 'L1')`
    );

    const result = await service.createLocation(t, { name: 'Novi' });

    const row: any = await db.execute(
      sql`select code from locations where id = ${result.locationId}`
    );
    expect(result.created).toBe(true);
    expect(row.rows[0].code).toBe('L2');
  });

  it('a tenant without a legal entity gets an honest refusal and no claim', async () => {
    await expect(service.createLocation(tenantNoEntity, { name: 'Bez firme' })).rejects.toThrow(
      /pravn/i
    );

    expect((await onboarding.getProgress(tenantNoEntity)).locationId).toBeNull();
    expect(await locationCount(tenantNoEntity)).toBe(0);
    // The rolled-back claim must not leave the step marked done.
    const progress = await onboarding.getProgress(tenantNoEntity);
    expect(progress.steps.find((s) => s.key === 'location')?.status).toBe('pending');
  });

  it('useExistingLocationId after the step is settled returns the stored location, not the id passed', async () => {
    const t = randomUUID();
    await seedTenant(t, { name: 'Vec gotov' });
    const first = await service.createLocation(t, { name: 'Prvi' });
    const le: any = await db.execute(sql`select id from legal_entities where tenant_id = ${t}`);
    const other = randomUUID();
    await db.execute(
      sql`insert into locations (id, tenant_id, legal_entity_id, name, code) values (${other}, ${t}, ${le.rows[0].id}, 'Drugi', 'L9')`
    );

    const result = await service.createLocation(t, { useExistingLocationId: other });

    expect(result).toEqual({ locationId: first.locationId, created: false });
    expect((await onboarding.getProgress(t)).locationId).toBe(first.locationId);
  });

  it('refuses the tenant own location when it is inactive', async () => {
    const t = randomUUID();
    await seedTenant(t, { name: 'Neaktivan' });
    const le: any = await db.execute(sql`select id from legal_entities where tenant_id = ${t}`);
    const locId = randomUUID();
    await db.execute(
      sql`insert into locations (id, tenant_id, legal_entity_id, name, code, is_active) values (${locId}, ${t}, ${le.rows[0].id}, 'Ugasen', 'L1', false)`
    );

    await expect(
      service.createLocation(t, { useExistingLocationId: locId })
    ).rejects.toBeInstanceOf(NotFoundException);
    expect((await onboarding.getProgress(t)).locationId).toBeNull();
  });

  it('prefill returns the legal entity name and street', async () => {
    expect(await service.prefill(tenantA)).toEqual({
      name: 'Gostionica A d.o.o.',
      address: 'Terazije 23',
    });
    expect(await service.prefill(tenantNoEntity)).toEqual({ name: null, address: null });
  });
});
