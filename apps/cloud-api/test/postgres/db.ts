import { drizzle, NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from '../../src/database/schema';

/**
 * Real-Postgres test harness — connects to `DATABASE_URL` from the
 * environment (no override, unlike `setup-e2e.ts`). Requires an externally
 * running, MIGRATED Postgres — see jest-postgres.config.js's doc comment.
 */
let pool: Pool | undefined;
let db: NodePgDatabase<typeof schema> | undefined;

export function getPostgresTestDb(): NodePgDatabase<typeof schema> {
  if (!db) {
    if (!process.env.DATABASE_URL) {
      throw new Error(
        'DATABASE_URL nije podešen — testovi u test/postgres/ zahtevaju spoljni, migriran Postgres.'
      );
    }
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
    db = drizzle(pool, { schema });
  }
  return db;
}

export async function closePostgresTestDb(): Promise<void> {
  await pool?.end();
  pool = undefined;
  db = undefined;
}
