/**
 * Fills `products.image_url` on the seeded DEMO tenant's existing menu.
 *
 * Why this exists: seed.ts only inserts, and its getOrCreate never updates a row that is
 * already there, so a database seeded before the demo menu had photos (the NAS staging one)
 * would keep an empty image_url forever. Re-seeding is not an option on a populated database.
 *
 * Run (from apps/cloud-api, DATABASE_URL exported or in .env):
 *   pnpm db:backfill:menu-images
 *
 * Safety, in the order it matters:
 *  - It only ever touches the tenant with slug `demo` AND is_demo = true. A real restaurant
 *    whose products happen to share a SKU (B-ESPR is not a rare string) is never reached,
 *    and neither is a sales demo (slug `demo-xxxxxxxx`) that carries its own menu.
 *  - It only fills rows whose image_url IS NULL: a photo the owner uploaded is never replaced.
 *  - Every statement names the tenant id it resolved, so a future edit cannot widen the
 *    update to other tenants without deleting a predicate that a Postgres-tier spec covers.
 *  - Idempotent: a second run matches nothing and reports 0.
 */
import { and, eq, isNull } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from './schema';
import { DEMO_MENU_IMAGES, DEMO_TENANT_SLUG } from './menu-images';

export interface BackfillResult {
  /** False when no demo tenant exists in this database (nothing to do, not an error). */
  tenantFound: boolean;
  /** Rows that went from NULL to a photo in this run. */
  updated: number;
}

export async function backfillMenuImages(
  db: NodePgDatabase<typeof schema>,
  // Overridable only so the Postgres-tier spec can use a unique slug on a shared server;
  // the CLI never passes it.
  options: { demoSlug?: string } = {}
): Promise<BackfillResult> {
  const demoSlug = options.demoSlug ?? DEMO_TENANT_SLUG;

  const [tenant] = await db
    .select({ id: schema.tenants.id })
    .from(schema.tenants)
    .where(and(eq(schema.tenants.slug, demoSlug), eq(schema.tenants.isDemo, true)))
    .limit(1);
  if (!tenant) return { tenantFound: false, updated: 0 };

  let updated = 0;
  for (const [sku, imageUrl] of Object.entries(DEMO_MENU_IMAGES)) {
    // The UPDATE itself is the guard (tenant + NULL), not a read followed by a write.
    const rows = await db
      .update(schema.products)
      .set({ imageUrl, updatedAt: new Date() })
      .where(
        and(
          eq(schema.products.tenantId, tenant.id),
          eq(schema.products.sku, sku),
          isNull(schema.products.imageUrl)
        )
      )
      .returning({ id: schema.products.id });
    updated += rows.length;
  }
  return { tenantFound: true, updated };
}

async function main(): Promise<void> {
  try {
    process.loadEnvFile();
  } catch {
    // No .env in cwd: fine when DATABASE_URL is already exported.
  }
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    // No localhost default, unlike seed.ts: a backfill that silently picks a database
    // is one that can run against the wrong one.
    throw new Error('DATABASE_URL is not set');
  }

  // Required lazily so importing this module (the spec does) never opens a driver.
  const { Pool } = await import('pg');
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const pool = new Pool({ connectionString: databaseUrl, max: 2 });
  try {
    const result = await backfillMenuImages(drizzle(pool, { schema }));
    if (!result.tenantFound) {
      console.log(
        `[backfill-menu-images] no demo tenant (slug "${DEMO_TENANT_SLUG}"); nothing to do`
      );
    } else {
      console.log(`[backfill-menu-images] set image_url on ${result.updated} product(s)`);
    }
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[backfill-menu-images] failed:', err);
    process.exitCode = 1;
  });
}
