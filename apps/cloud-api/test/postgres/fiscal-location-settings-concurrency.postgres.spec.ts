import { randomUUID } from 'crypto';
import { sql } from 'drizzle-orm';
import { FiscalSettingsService } from '../../src/modules/fiscal/fiscal-settings.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';
import { requireRealConcurrency } from './concurrency-guard';

jest.setTimeout(120_000);

/** The single-statement upsert under real contention. Refused on PGlite; runs on a real server (CI). */
describe('FiscalSettingsService concurrency (real SQL)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let service: FiscalSettingsService;

  beforeAll(async () => {
    requireRealConcurrency();
    db = await getPostgresTestDb();
    service = new FiscalSettingsService(db as any, { log: async () => undefined } as any);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('parallel writes each get their own version, none lost', async () => {
    const tenantId = randomUUID();
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${tenantId}, 'flsc', ${'flsc-' + tenantId})`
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
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => service.set(tenantId, locationId, 100 + i, undefined))
    );
    expect(results.map((r) => r.version).sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect((await service.get(tenantId, locationId)).version).toBe(8);
  });
});
