import * as crypto from 'node:crypto';
import * as schema from '../../src/database/schema';
import { KdsService } from '../../src/modules/kds/kds.service';
import { KdsOfflineSyncService } from '../../src/modules/sync/kds-offline-sync.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * GET /sync/kds/mirror and /sync/kds/boards (design 3.3 point 8) on real SQL: the reads are
 * scoped to the device's tenant AND location, and the licence gate lives in the service because
 * /sync/* skips LicenceGuard.
 */
describe('sync KDS mirror and boards (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let licenceState: { state: string; reason?: string };
  let svc: KdsOfflineSyncService;

  beforeAll(async () => {
    db = await getPostgresTestDb();
    const licence = { getForTenant: async () => licenceState } as any;
    svc = new KdsOfflineSyncService(db, new KdsService(db), licence);
    // First use of PGlite applies every migration, far over jest's 5 s hook default.
  }, 600_000);
  beforeEach(() => {
    licenceState = { state: 'VALID' };
  });
  afterAll(async () => {
    await closePostgresTestDb();
  });

  async function seed(tag: string) {
    const suffix = `${tag}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `T ${suffix}`, slug: `t-${suffix}` })
      .returning();
    const [le] = await db
      .insert(schema.legalEntities)
      .values({ tenantId: tenant.id, name: `LE ${suffix}`, isDefault: true })
      .returning();
    const mkLoc = async (n: string) =>
      (
        await db
          .insert(schema.locations)
          .values({
            tenantId: tenant.id,
            legalEntityId: le.id,
            name: `L${n} ${suffix}`,
            code: `l${n}-${suffix}`,
          })
          .returning()
      )[0];
    const loc = await mkLoc('a');
    const sibling = await mkLoc('b');
    const mkStation = async (locationId: string, code: string) =>
      (
        await db
          .insert(schema.kitchenStations)
          .values({ tenantId: tenant.id, locationId, code, name: `S ${code}` })
          .returning()
      )[0];
    const station = await mkStation(loc.id, `kuh-${tag}`);
    const siblingStation = await mkStation(sibling.id, `bar-${tag}`);
    const mkArea = async (locationId: string, code: string) =>
      (
        await db
          .insert(schema.areas)
          .values({ locationId, name: `Zona ${code}`, code })
          .returning()
      )[0];
    const area = await mkArea(loc.id, `z-${tag}`);
    const siblingArea = await mkArea(sibling.id, `zs-${tag}`);
    await db.insert(schema.tables).values({ areaId: area.id, number: 1, name: `Sto ${tag}` });
    await db
      .insert(schema.tables)
      .values({ areaId: siblingArea.id, number: 1, name: `Sibling ${tag}` });
    const [product] = await db
      .insert(schema.products)
      .values({
        tenantId: tenant.id,
        name: `Burger ${tag}`,
        sku: `sku-${suffix}`,
        priceMinor: 1000,
        kitchenStation: station.code,
      } as any)
      .returning();
    return { tenantId: tenant.id as string, loc, sibling, station, siblingStation, product, area };
  }

  it('mirror: only this tenant and this location, with the routing', async () => {
    const a = await seed('a');
    const b = await seed('b');
    const m = await svc.getMirror(a.tenantId, a.loc.id);
    expect(m.stations.map((s: any) => s.id)).toEqual([a.station.id]);
    expect(m.areas.map((x: any) => x.id)).toEqual([a.area.id]);
    expect(m.tables.map((t: any) => t.name)).toEqual(['Sto a']);
    expect(m.productRouting.map((r: any) => r.productId)).toEqual([a.product.id]);
    expect(JSON.stringify(m)).not.toContain(b.tenantId);
    expect(JSON.stringify(m)).not.toContain(b.product.id);
  });

  it('boards: one board per own station, never a sibling location or another tenant', async () => {
    const a = await seed('c');
    const b = await seed('d');
    const r = await svc.getBoards(a.tenantId, a.loc.id);
    expect(Object.keys(r.boards)).toEqual([a.station.id]);
    expect(r.expo).toEqual({ orders: [] });
    expect(Object.keys(r.boards)).not.toContain(a.siblingStation.id);
    expect(Object.keys(r.boards)).not.toContain(b.station.id);
  });

  it.each([
    ['NONE', undefined, 'no_entitlement'],
    ['EXPIRED', 'suspended', 'licence_blocked'],
    ['EXPIRED', 'revoked', 'licence_blocked'],
    ['EXPIRED', 'cancelled', 'licence_blocked'],
  ])('402 for %s/%s on both reads, nothing returned', async (state, reason, code) => {
    const a = await seed(`l${crypto.randomUUID().slice(0, 4)}`);
    licenceState = { state, reason };
    for (const call of [
      () => svc.getMirror(a.tenantId, a.loc.id),
      () => svc.getBoards(a.tenantId, a.loc.id),
    ]) {
      await expect(call()).rejects.toMatchObject({
        status: 402,
        response: expect.objectContaining({ code }),
      });
    }
  });

  it('a genuine expiry still reads (owner rule)', async () => {
    const a = await seed('e');
    licenceState = { state: 'EXPIRED', reason: 'expired' };
    await expect(svc.getMirror(a.tenantId, a.loc.id)).resolves.toBeDefined();
    await expect(svc.getBoards(a.tenantId, a.loc.id)).resolves.toBeDefined();
  });
});
