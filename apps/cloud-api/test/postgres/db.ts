import { PGlite } from '@electric-sql/pglite';
import { drizzle as drizzlePg, NodePgDatabase } from 'drizzle-orm/node-postgres';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';
import * as schema from '../../src/database/schema';

/**
 * Real-Postgres test harness, with two ways to get a database.
 *
 * `DATABASE_URL` set  -> a real PostgreSQL server, which is what CI supplies
 *                        (postgres:16-alpine) and what the tier was originally
 *                        written against.
 * `DATABASE_URL` unset -> PGlite: PostgreSQL compiled to WebAssembly, running
 *                        in this process from an npm package. No Docker, no
 *                        service, no install.
 *
 * WHY THE SECOND PATH EXISTS: this tier used to skip entirely on a developer
 * machine, because there is no Docker here — and that meant the only tests
 * that touch real SQL never ran until CI ran them, which in this repository
 * has never happened at all. Every one of this project's 22 migrations applies
 * cleanly to PGlite, so the tier can now run anywhere.
 *
 * TWO LIMITS, BOTH LOAD-BEARING:
 *
 * 1. PGlite reports PostgreSQL 18.3; CI pins postgres:16-alpine. They agree on
 *    everything this schema uses — the migrations apply, and LATERAL, AT TIME
 *    ZONE, percentile_cont and FILTER all work — but they are different major
 *    versions. A green local run is a fast check, never a claim about CI. Do
 *    not assert version-specific behaviour in this tier.
 *
 * 2. PGlite is single-connection, and it does NOT fail like one. Opening a
 *    second instance on the same data directory succeeds, the second can read
 *    what the first wrote, and the first never sees what the second writes —
 *    measured, not inferred. Concurrency specs are therefore forbidden here
 *    and enforced by `requireRealConcurrency()` in ./concurrency-guard, not by
 *    this comment.
 */

const MIGRATIONS_DIR = join(__dirname, '..', '..', 'src', 'database', 'migrations');

type TestDb = NodePgDatabase<typeof schema>;

let pool: Pool | undefined;
let pglite: PGlite | undefined;
let db: TestDb | undefined;

/** True when the in-process WASM database is in use rather than a real server. */
export function isPgliteTier(): boolean {
  return pglite !== undefined;
}

/**
 * Async because PGlite has to have the migrations applied to it before any
 * spec can use it — an empty database is not one the tier can run against.
 * The server path stays lazy and does no work here; CI migrates separately,
 * before this tier runs.
 */
export async function getPostgresTestDb(): Promise<TestDb> {
  if (db) return db;

  if (process.env.DATABASE_URL) {
    pool = new Pool({ connectionString: process.env.DATABASE_URL });
    db = drizzlePg(pool, { schema });
    return db;
  }

  pglite = new PGlite();
  // The two drivers expose the same surface for everything this tier uses —
  // `execute()` returning `{ rows }`, and the query builder — but they are
  // separate types. Casting keeps every existing spec unchanged; this file is
  // test-only, and the alternative is a union that each spec would have to
  // narrow for no benefit.
  db = drizzlePglite(pglite, { schema }) as unknown as TestDb;
  await applyMigrations(pglite);
  return db;
}

/**
 * Apply every migration in journal order, the way drizzle itself does:
 * statements are separated by `--> statement-breakpoint`.
 *
 * Also records them in `drizzle.__drizzle_migrations`, because the tier's
 * liveness spec asserts that table is populated — its whole purpose is to
 * catch a database that was reached but never migrated, and a locally-built
 * one must not be able to slip past that check by being special.
 */
async function applyMigrations(client: PGlite): Promise<void> {
  const journal = JSON.parse(
    readFileSync(join(MIGRATIONS_DIR, 'meta', '_journal.json'), 'utf8')
  ) as { entries: Array<{ tag: string; when: number }> };

  for (const entry of journal.entries) {
    const sqlText = readFileSync(join(MIGRATIONS_DIR, `${entry.tag}.sql`), 'utf8');
    const statements = sqlText
      .split('--> statement-breakpoint')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const statement of statements) {
      await client.exec(statement);
    }
  }

  await client.exec(`
    create schema if not exists drizzle;
    create table if not exists drizzle.__drizzle_migrations (
      id serial primary key,
      hash text not null,
      created_at bigint
    );
  `);
  for (const entry of journal.entries) {
    await client.query(
      'insert into drizzle.__drizzle_migrations (hash, created_at) values ($1, $2)',
      [entry.tag, entry.when]
    );
  }
}

export async function closePostgresTestDb(): Promise<void> {
  await pool?.end();
  await pglite?.close();
  pool = undefined;
  pglite = undefined;
  db = undefined;
}
