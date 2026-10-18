import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { backfillMenuImages } from '../../src/database/backfill-menu-images';
import { DEMO_MENU_IMAGES } from '../../src/database/menu-images';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * The backfill runs against a real database that holds real restaurants, so its isolation is
 * proved with real rows: a "demo" tenant, a real customer and a sales demo, all carrying the
 * SAME SKUs, and the assertion is that only the demo's NULL rows move.
 */
describe('backfillMenuImages (Postgres)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  // A unique slug stands in for `demo` so a shared server that already has the seeded demo
  // tenant cannot collide with (or be modified by) this spec.
  const demoSlug = `demo-bf-${randomUUID().slice(0, 8)}`;
  let demoId: string;
  let realId: string;
  let salesDemoId: string;
  const OWNER_PHOTO = '/uploads/owner-espresso.jpg';
  const SKU_COUNT = Object.keys(DEMO_MENU_IMAGES).length;

  async function tenant(slug: string, isDemo: boolean): Promise<string> {
    const [t] = await db
      .insert(schema.tenants)
      .values({ name: `T ${slug}`, slug, isDemo })
      .returning();
    for (const sku of Object.keys(DEMO_MENU_IMAGES)) {
      await db.insert(schema.products).values({
        tenantId: t.id,
        sku,
        name: `Product ${sku}`,
        // B-ESPR in the demo already has a photo the owner uploaded: it must survive.
        imageUrl: sku === 'B-ESPR' && slug === demoSlug ? OWNER_PHOTO : null,
      });
    }
    return t.id;
  }

  const imagesOf = async (tenantId: string) => {
    const rows = await db
      .select({ sku: schema.products.sku, imageUrl: schema.products.imageUrl })
      .from(schema.products)
      .where(eq(schema.products.tenantId, tenantId));
    return Object.fromEntries(rows.map((r) => [r.sku, r.imageUrl]));
  };

  beforeAll(async () => {
    db = await getPostgresTestDb();
    demoId = await tenant(demoSlug, true);
    realId = await tenant(`real-bf-${randomUUID().slice(0, 8)}`, false);
    salesDemoId = await tenant(`demo-sales-${randomUUID().slice(0, 8)}`, true);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('fills the demo tenant, keeps an existing photo, and leaves every other tenant untouched', async () => {
    const result = await backfillMenuImages(db, { demoSlug });

    // Every menu product, one of which already had a photo.
    expect(result).toEqual({ tenantFound: true, updated: SKU_COUNT - 1 });

    const demo = await imagesOf(demoId);
    expect(demo['B-ESPR']).toBe(OWNER_PHOTO);
    for (const [sku, url] of Object.entries(DEMO_MENU_IMAGES)) {
      if (sku !== 'B-ESPR') expect(demo[sku]).toBe(url);
    }

    // Same SKUs, other tenants: nothing may have moved.
    for (const id of [realId, salesDemoId]) {
      const other = await imagesOf(id);
      expect(Object.keys(other)).toHaveLength(SKU_COUNT);
      expect(Object.values(other).every((u) => u === null)).toBe(true);
    }
  });

  it('is idempotent: a second run changes nothing', async () => {
    const before = await imagesOf(demoId);
    expect(await backfillMenuImages(db, { demoSlug })).toEqual({ tenantFound: true, updated: 0 });
    expect(await imagesOf(demoId)).toEqual(before);
  });

  it('does nothing when the slug names no demo tenant', async () => {
    expect(await backfillMenuImages(db, { demoSlug: 'no-such-demo' })).toEqual({
      tenantFound: false,
      updated: 0,
    });
  });

  it('refuses a tenant that has the demo slug but is not flagged is_demo', async () => {
    const slug = `demo-notflag-${randomUUID().slice(0, 8)}`;
    const id = await tenant(slug, false);
    expect(await backfillMenuImages(db, { demoSlug: slug })).toEqual({
      tenantFound: false,
      updated: 0,
    });
    expect(Object.values(await imagesOf(id)).every((u) => u === null)).toBe(true);
  });
});
