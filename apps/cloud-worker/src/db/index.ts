import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { databaseConfig } from '../config/index.js';
import { logger } from '../config/logger.js';
import * as schema from './schema.js';

export * as schema from './schema.js';

export type WorkerDb = NodePgDatabase<typeof schema>;

let pool: Pool | null = null;
let db: WorkerDb | null = null;

/**
 * Lazily open the shared Postgres pool.
 *
 * Returns `null` when DATABASE_URL is not configured. Mirrors
 * ObjectStorageService's "optional external dependency" contract: the process
 * must still boot without a database, and callers must handle the null rather
 * than assume a connection exists.
 */
export function getDb(): WorkerDb | null {
  if (!databaseConfig.enabled || !databaseConfig.url) {
    return null;
  }
  if (!db) {
    pool = new Pool({ connectionString: databaseConfig.url, max: databaseConfig.poolSize });
    pool.on('error', (error) => {
      logger.error({ error }, 'Postgres pool error');
    });
    db = drizzle(pool, { schema });
    logger.info({ pool_size: databaseConfig.poolSize }, 'Postgres pool opened');
  }
  return db;
}

/**
 * Close the pool during graceful shutdown. No-op when never opened.
 */
export async function closeDb(): Promise<void> {
  if (!pool) return;
  const closing = pool;
  pool = null;
  db = null;
  try {
    await closing.end();
    logger.info('Postgres pool closed');
  } catch (error) {
    logger.warn({ error }, 'Error closing Postgres pool');
  }
}
