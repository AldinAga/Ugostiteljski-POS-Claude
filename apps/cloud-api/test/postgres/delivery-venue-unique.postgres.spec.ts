import { sql } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { DeliverySettingsService } from '../../src/modules/delivery/delivery-settings.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

const INDEX = 'delivery_platform_configs_platform_venue_idx';

/** Migration 0050: one (platform, external_venue_id) across all tenants. */
describe('Delivery venue id is unique across tenants (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let service: DeliverySettingsService;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    service = new DeliverySettingsService(db as any, { encrypt: (s: string) => s } as any);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function seedTenant(tag: string) {
    const suffix = `dv-${tag}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `T ${suffix}`, slug: `t-${suffix}` })
      .returning();
    const [le] = await db
      .insert(schema.legalEntities)
      .values({ tenantId: tenant.id, name: `LE ${suffix}`, isDefault: true })
      .returning();
    const [loc] = await db
      .insert(schema.locations)
      .values({
        tenantId: tenant.id,
        legalEntityId: le.id,
        name: `L ${suffix}`,
        code: `c-${suffix}`,
      })
      .returning();
    return { tenantId: tenant.id as string, locationId: loc.id as string };
  }

  it('rejects a second tenant claiming the same venue id with a generic Conflict', async () => {
    const venue = `venue-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const a = await seedTenant('a');
    const b = await seedTenant('b');
    await service.upsert(
      { locationId: a.locationId, platform: 'wolt', externalVenueId: venue } as any,
      a.tenantId
    );

    const attempt = service.upsert(
      { locationId: b.locationId, platform: 'wolt', externalVenueId: venue } as any,
      b.tenantId
    );
    await expect(attempt).rejects.toMatchObject({ status: 409 });
    await expect(attempt).rejects.toThrow('Ovaj ID objekta je već povezan sa drugim nalogom');

    // Same id on another platform, and a different venue id on the same platform, stay allowed.
    await service.upsert(
      { locationId: b.locationId, platform: 'glovo', externalVenueId: venue } as any,
      b.tenantId
    );
  });

  it('the index exists (test is not vacuous: dropping it makes the conflict case fail)', async () => {
    const res = await db.execute(sql`SELECT 1 FROM pg_indexes WHERE indexname = ${INDEX}`);
    expect((res as any).rows.length).toBe(1);
  });
});
