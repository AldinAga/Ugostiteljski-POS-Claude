import { NotFoundException } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { AnalyticsService } from '../../src/modules/analytics/analytics.service';
import { OwnerService } from '../../src/modules/owner/owner.service';
import { LocationService } from '../../src/modules/tenant/location.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * A location's `legalEntityId` arrives in the request body and is not
 * authorization. Two paths trusted it: LocationService.create stored another
 * tenant's entity id, and OwnerService.resolvePhone then read that entity's
 * contactPhone by id alone. Asserted against real SQL because a fake harness
 * ignores predicates it was not taught.
 */
describe('Location legal-entity tenant scoping — real SQL', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let locations: LocationService;
  let owner: OwnerService;

  const FOREIGN_PHONE = '+381 11 000 0002';
  let tenantA: string;
  let tenantB: string;
  let leA: string;
  let leB: string;

  async function seed(label: string, phone: string) {
    const suffix = `${label}-${Date.now()}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `Tenant ${label}`, slug: `lfle-${suffix}` })
      .returning();
    const [le] = await db
      .insert(schema.legalEntities)
      .values({ tenantId: tenant.id, name: `LE ${label}`, isDefault: true, contactPhone: phone })
      .returning();
    return { tenantId: tenant.id as string, leId: le.id as string };
  }

  beforeAll(async () => {
    db = await getPostgresTestDb();
    locations = new LocationService(db);
    owner = new OwnerService(db, locations, new AnalyticsService(db));
    const a = await seed('a', '+381 11 000 0001');
    const b = await seed('b', FOREIGN_PHONE);
    tenantA = a.tenantId;
    leA = a.leId;
    tenantB = b.tenantId;
    leB = b.leId;
    // PGlite applies every migration on first use; the 5s default is too short.
  }, 300_000);

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('create rejects a legalEntityId owned by another tenant and writes no row', async () => {
    await expect(
      locations.create({ legalEntityId: leB, name: 'Napad', code: `x-${Date.now()}` }, tenantA)
    ).rejects.toBeInstanceOf(NotFoundException);

    const rows = await db
      .select()
      .from(schema.locations)
      .where(eq(schema.locations.legalEntityId, leB));
    expect(rows).toHaveLength(0);
  });

  it('create accepts the tenant’s own legal entity', async () => {
    const created = await locations.create(
      { legalEntityId: leA, name: 'Moja', code: `own-${Date.now()}` },
      tenantA
    );
    expect(created.legalEntityId).toBe(leA);
    expect(created.tenantId).toBe(tenantA);
  });

  it('getRestaurant does not return a foreign entity phone for a poisoned location', async () => {
    // Seeded directly: this is the pre-fix state that create used to allow.
    const [poisoned] = await db
      .insert(schema.locations)
      .values({
        tenantId: tenantA,
        legalEntityId: leB,
        name: 'Otrovana',
        code: `poison-${Date.now()}`,
      })
      .returning();

    const view = await owner.getRestaurant(tenantA, poisoned.id);
    expect(view.phone).toBe('');
    expect(view.phone).not.toBe(FOREIGN_PHONE);
  });

  it('getRestaurant still returns the own entity phone (control)', async () => {
    const [own] = await db
      .insert(schema.locations)
      .values({
        tenantId: tenantA,
        legalEntityId: leA,
        name: 'Svoja',
        code: `ctl-${Date.now()}`,
      })
      .returning();
    const view = await owner.getRestaurant(tenantA, own.id);
    expect(view.phone).toBe('+381 11 000 0001');
    expect(tenantB).toBeDefined();
  });
});
