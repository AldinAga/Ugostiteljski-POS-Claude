import { ConflictException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { sql } from 'drizzle-orm';
import { DEMO_CATALOG_PRODUCTS } from '../../src/database/demo-catalog';
import { DEMO_CATEGORIES } from '../../src/modules/demo-tenant/scenario/demo-menu';
import { FirstRunStepsService } from '../../src/modules/onboarding/first-run-steps.service';
import { OnboardingService } from '../../src/modules/onboarding/onboarding.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * The menu step copies the sample menu into the caller's own tenant. These specs run against SQL
 * because the guarantees (one copy per tenant, tenant-scoped lookups of existing rows, a claim
 * that rolls back with a refused load) live in statements a hand-rolled fake would not evaluate.
 */
describe('first-run step "Meni"', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let onboarding: OnboardingService;
  let service: FirstRunStepsService;

  const DEFAULTS = [
    { code: 'Kitchen' as const, name: 'Kuhinja' },
    { code: 'Beverages' as const, name: 'Šank' },
    { code: 'Pastry' as const, name: 'Poslastičarnica' },
  ];

  async function seedTenant(
    withLocation = true
  ): Promise<{ tenantId: string; locationId: string }> {
    const tenantId = randomUUID();
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${tenantId}, 'Meni', ${'mn-' + tenantId})`
    );
    await db.execute(
      sql`insert into legal_entities (tenant_id, name, address, is_default)
          values (${tenantId}, 'Firma', '{}'::jsonb, true)`
    );
    if (!withLocation) return { tenantId, locationId: '' };
    const { locationId } = await service.createLocation(tenantId, { name: 'Lokal' });
    return { tenantId, locationId };
  }

  async function one<T = any>(query: ReturnType<typeof sql>): Promise<T[]> {
    const res: any = await db.execute(query);
    return res.rows as T[];
  }

  const productCount = async (tenantId: string) =>
    Number(
      (await one(sql`select count(*)::int as n from products where tenant_id = ${tenantId}`))[0].n
    );

  const menuStatus = async (tenantId: string) =>
    (await onboarding.getProgress(tenantId)).steps.find((s) => s.key === 'menu')!.status;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    onboarding = new OnboardingService(db as any);
    service = new FirstRunStepsService(db as any, onboarding, {} as any);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('sample copies every product into the tenant, each with a photo', async () => {
    const { tenantId } = await seedTenant();

    const result = await service.loadMenu(tenantId, 'sample');

    expect(result).toEqual({
      copied: true,
      products: DEMO_CATALOG_PRODUCTS.length,
      missingStationCodes: [],
    });
    expect(await productCount(tenantId)).toBe(DEMO_CATALOG_PRODUCTS.length);
    const noPhoto = await one(
      sql`select sku from products where tenant_id = ${tenantId} and image_url is null`
    );
    expect(noPhoto).toEqual([]);
    expect(await menuStatus(tenantId)).toBe('done');
    // A restaurant cannot sell without a tax profile and a way to be paid.
    const tax = await one(sql`select 1 from tax_profiles where tenant_id = ${tenantId}`);
    const pay = await one(sql`select 1 from payment_methods where tenant_id = ${tenantId}`);
    expect(tax.length).toBeGreaterThan(0);
    expect(pay.length).toBeGreaterThan(0);
  });

  it('a second sample load copies nothing and is not an error', async () => {
    const { tenantId } = await seedTenant();
    await service.loadMenu(tenantId, 'sample');

    const second = await service.loadMenu(tenantId, 'sample');

    expect(second.copied).toBe(false);
    expect(await productCount(tenantId)).toBe(DEMO_CATALOG_PRODUCTS.length);
  });

  it("copied products are the tenant's own rows", async () => {
    const a = await seedTenant();
    const b = await seedTenant();
    await service.loadMenu(a.tenantId, 'sample');
    const sku = DEMO_CATALOG_PRODUCTS[0].sku;
    await db.execute(
      sql`update products set base_price_minor = 1 where tenant_id = ${a.tenantId} and sku = ${sku}`
    );

    await service.loadMenu(b.tenantId, 'sample');

    const [rowB] = await one(
      sql`select base_price_minor from products where tenant_id = ${b.tenantId} and sku = ${sku}`
    );
    expect(Number(rowB.base_price_minor)).toBeGreaterThan(1);
    const shared = await one(
      sql`select 1 from products pa join products pb on pa.id = pb.id
          where pa.tenant_id = ${a.tenantId} and pb.tenant_id = ${b.tenantId}`
    );
    expect(shared).toEqual([]);
  });

  it('sample routes items to the three stations Stanice created and adds no extra', async () => {
    const { tenantId } = await seedTenant();
    await service.createStations(tenantId, { stations: DEFAULTS });

    await service.loadMenu(tenantId, 'sample');

    const used = await one<{ kitchen_station: string }>(
      sql`select distinct kitchen_station from products where tenant_id = ${tenantId}`
    );
    const codes = (
      await one<{ code: string }>(
        sql`select code from kitchen_stations where tenant_id = ${tenantId}`
      )
    ).map((r) => r.code);
    expect(codes.sort()).toEqual(['Beverages', 'Kitchen', 'Pastry']);
    for (const u of used) expect(codes).toContain(u.kitchen_station);
  });

  it('creates the three default stations when Stanice was skipped', async () => {
    const { tenantId } = await seedTenant();
    await onboarding.skip(tenantId, 'stations');

    await service.loadMenu(tenantId, 'sample');

    const rows = await one<{ code: string; name: string }>(
      sql`select code, name from kitchen_stations where tenant_id = ${tenantId} order by display_order`
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows).toEqual([
      { code: 'Kitchen', name: 'Kuhinja' },
      { code: 'Beverages', name: 'Šank' },
      { code: 'Pastry', name: 'Poslastičarnica' },
    ]);
    // Skipped stays skipped: the sample load does not decide that step.
    const stations = (await onboarding.getProgress(tenantId)).steps.find(
      (s) => s.key === 'stations'
    )!;
    expect(stations.status).toBe('skipped');
  });

  it('empty claims the step without products but keeps the tax profile and payment methods', async () => {
    const { tenantId } = await seedTenant();

    const result = await service.loadMenu(tenantId, 'empty');

    expect(result).toEqual({ copied: false, products: 0, missingStationCodes: [] });
    expect(await productCount(tenantId)).toBe(0);
    expect(await menuStatus(tenantId)).toBe('done');
    const cats = await one(sql`select 1 from categories where tenant_id = ${tenantId}`);
    expect(cats).toEqual([]);
    const tax = await one(sql`select 1 from tax_profiles where tenant_id = ${tenantId}`);
    const pay = await one(sql`select 1 from payment_methods where tenant_id = ${tenantId}`);
    expect(tax.length).toBeGreaterThan(0);
    expect(pay.length).toBeGreaterThan(0);
  });

  it('refuses the sample over an existing menu and leaves the step pending', async () => {
    const { tenantId } = await seedTenant();
    await db.execute(
      sql`insert into products (tenant_id, sku, name, base_price_minor, currency)
          values (${tenantId}, 'MOJ-1', 'Moj proizvod', 10000, 'RSD')`
    );

    await expect(service.loadMenu(tenantId, 'sample')).rejects.toThrow(ConflictException);
    await expect(service.loadMenu(tenantId, 'sample')).rejects.toThrow(
      'Meni već postoji, primer nije učitan.'
    );

    expect(await productCount(tenantId)).toBe(1);
    expect(await menuStatus(tenantId)).toBe('pending');
    // The refused load rolled back everything it began, including the default stations.
    const st = await one(sql`select 1 from kitchen_stations where tenant_id = ${tenantId}`);
    expect(st).toHaveLength(0);
  });

  it('answers "Prvo napravite lokal." before the location exists and claims nothing', async () => {
    const { tenantId } = await seedTenant(false);

    await expect(service.loadMenu(tenantId, 'sample')).rejects.toThrow('Prvo napravite lokal.');

    expect(await menuStatus(tenantId)).toBe('pending');
  });

  it('reuses a category the tenant already has instead of failing on its code', async () => {
    const { tenantId } = await seedTenant();
    const code = DEMO_CATEGORIES[0].code;
    const existingId = randomUUID();
    await db.execute(
      sql`insert into categories (id, tenant_id, code, name) values (${existingId}, ${tenantId}, ${code}, 'Moja')`
    );

    await service.loadMenu(tenantId, 'sample');

    const cats = await one(
      sql`select id from categories where tenant_id = ${tenantId} and code = ${code}`
    );
    expect(cats).toHaveLength(1);
    const onIt = await one(
      sql`select 1 from products where tenant_id = ${tenantId} and category_id = ${existingId}`
    );
    expect(onIt.length).toBeGreaterThan(0);
  });

  it("finds existing rows by code on the caller's tenant only", async () => {
    const a = await seedTenant();
    const b = await seedTenant();
    const code = DEMO_CATEGORIES[0].code;
    // A's own row is older than B's copy of the same code, so an unscoped lookup would pick B's.
    await db.execute(
      sql`insert into categories (tenant_id, code, name) values (${a.tenantId}, ${code}, 'Moja')`
    );
    await service.loadMenu(b.tenantId, 'sample');

    await service.loadMenu(a.tenantId, 'sample');

    const foreign = await one(
      sql`select 1 from products p join categories c on c.id = p.category_id
          where p.tenant_id = ${a.tenantId} and c.tenant_id <> ${a.tenantId}`
    );
    expect(foreign).toEqual([]);
    const foreignTax = await one(
      sql`select 1 from products p join tax_profiles t on t.id = p.tax_profile_id
          where p.tenant_id = ${a.tenantId} and t.tenant_id <> ${a.tenantId}`
    );
    expect(foreignTax).toEqual([]);
  });

  const stepRef = async (tenantId: string) =>
    (
      await one(
        sql`select result_ref from onboarding_steps where tenant_id = ${tenantId} and step_key = 'menu'`
      )
    )[0].result_ref;

  it('the sample is still on offer after an empty menu while there are no products', async () => {
    const { tenantId } = await seedTenant();
    await service.loadMenu(tenantId, 'empty');

    const result = await service.loadMenu(tenantId, 'sample');

    expect(result.copied).toBe(true);
    expect(await productCount(tenantId)).toBe(DEMO_CATALOG_PRODUCTS.length);
    expect(await stepRef(tenantId)).toBe('sample');
    // The upgrade is spent: pressing again copies nothing.
    const again = await service.loadMenu(tenantId, 'sample');
    expect(again.copied).toBe(false);
    expect(await productCount(tenantId)).toBe(DEMO_CATALOG_PRODUCTS.length);
  });

  it('a sample that was copied once is never copied again, even if the owner deleted every product', async () => {
    const { tenantId } = await seedTenant();
    await service.loadMenu(tenantId, 'sample');
    await db.execute(
      sql`delete from price_list_items where product_id in (select id from products where tenant_id = ${tenantId})`
    );
    await db.execute(
      sql`delete from product_variants where product_id in (select id from products where tenant_id = ${tenantId})`
    );
    await db.execute(
      sql`delete from product_modifier_groups where product_id in (select id from products where tenant_id = ${tenantId})`
    );
    await db.execute(sql`delete from products where tenant_id = ${tenantId}`);

    const result = await service.loadMenu(tenantId, 'sample');

    expect(result.copied).toBe(false);
    expect(await productCount(tenantId)).toBe(0);
    expect(await stepRef(tenantId)).toBe('sample');
  });

  it('after an empty menu the sample is not copied once the owner has products', async () => {
    const { tenantId } = await seedTenant();
    await service.loadMenu(tenantId, 'empty');
    await db.execute(
      sql`insert into products (tenant_id, sku, name, base_price_minor, currency)
          values (${tenantId}, 'MOJ-2', 'Moj proizvod', 10000, 'RSD')`
    );

    const result = await service.loadMenu(tenantId, 'sample');

    expect(result).toEqual({ copied: false, products: 1, missingStationCodes: [] });
    expect(await productCount(tenantId)).toBe(1);
    expect(await stepRef(tenantId)).toBe('empty');
  });

  it('reports the stations the owner removed instead of leaving items silently unrouted', async () => {
    const { tenantId } = await seedTenant();
    await service.createStations(tenantId, { stations: [DEFAULTS[0]] });

    const result = await service.loadMenu(tenantId, 'sample');

    expect(result.copied).toBe(true);
    expect([...result.missingStationCodes].sort()).toEqual(['Beverages', 'Pastry']);
  });

  it('reuses a tax profile and payment method the tenant already has', async () => {
    const { tenantId } = await seedTenant();
    await db.execute(
      sql`insert into tax_profiles (tenant_id, code, name, rate_bps, is_default)
          values (${tenantId}, 'VAT20', 'Moj PDV', 2000, true)`
    );
    await db.execute(
      sql`insert into payment_methods (tenant_id, code, name, type)
          values (${tenantId}, 'CASH', 'Moj keš', 'cash')`
    );

    await service.loadMenu(tenantId, 'sample');

    const tax = await one(
      sql`select id, name from tax_profiles where tenant_id = ${tenantId} and code = 'VAT20'`
    );
    const pay = await one(
      sql`select name from payment_methods where tenant_id = ${tenantId} and code = 'CASH'`
    );
    expect(tax).toHaveLength(1);
    expect(tax[0].name).toBe('Moj PDV');
    expect(pay).toEqual([{ name: 'Moj keš' }]);
    const onIt = await one(
      sql`select 1 from products where tenant_id = ${tenantId} and tax_profile_id = ${tax[0].id}`
    );
    expect(onIt.length).toBeGreaterThan(0);
  });
});
