/**
 * Demo restorani — jedini ulaz (nema HTTP rute od kada je stari centralni admin uklonjen).
 *
 *   npm run db:seed:demo -- create ["Naziv"]
 *   npm run db:seed:demo -- reset <tenantId>
 *   npm run db:seed:demo -- remove <tenantId>
 *   npm run db:seed:demo -- list
 *
 * Creating/resetting prints the demo's one-time credentials; they are never stored in plain
 * text. Reset and remove refuse any tenant that is not is_demo (DemoTenantService).
 */
try {
  process.loadEnvFile();
} catch {
  // No .env in cwd — fine when DATABASE_URL is already exported.
}

import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '../database/schema';
import { assertDemoSeedAllowed } from '../database/seed-guard';
import { demoTenantLimit } from '../modules/demo-tenant/demo-config';
import {
  DemoTenantService,
  type DemoCredentials,
} from '../modules/demo-tenant/demo-tenant.service';

function printCredentials(c: DemoCredentials): void {
  console.log(`Restoran: ${c.name} (${c.tenantId}), lokacija ${c.locationId}`);
  console.log(`Vlasnik: ${c.ownerEmail} / ${c.password}`);
  for (const e of c.employees) console.log(`  ${e.code} ${e.name} (${e.role}) PIN ${e.pin}`);
}

async function main(): Promise<void> {
  const [command, arg] = process.argv.slice(2);
  // create i reset upisuju poznate kredencijale; list/remove ostaju da bi se demo mogao ocistiti.
  if (command === 'create' || command === 'reset') assertDemoSeedAllowed('demo');
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL nije postavljen.');
  const pool = new Pool({ connectionString: databaseUrl, max: 2 });
  const service = new DemoTenantService(drizzle(pool, { schema }) as any);
  try {
    switch (command) {
      case 'create':
        // Same limit and create lock as the HTTP route (a bad DEMO_TENANT_LIMIT stops it here too).
        printCredentials(
          await service.create(
            { name: arg },
            { maxDemos: demoTenantLimit(process.env.DEMO_TENANT_LIMIT) }
          )
        );
        return;
      case 'reset':
        if (!arg) throw new Error('Navedite id demo restorana.');
        printCredentials(await service.reset(arg));
        return;
      case 'remove':
        if (!arg) throw new Error('Navedite id demo restorana.');
        await service.remove(arg);
        console.log(`Demo restoran ${arg} je obrisan.`);
        return;
      case 'list':
        for (const t of await service.list()) console.log(`${t.id}  ${t.slug}  ${t.name}`);
        return;
      default:
        throw new Error('Komanda: create [naziv] | reset <id> | remove <id> | list');
    }
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('[demo] Greška:', (err as Error).message);
  process.exitCode = 1;
});
