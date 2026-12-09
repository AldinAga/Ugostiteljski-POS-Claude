#!/usr/bin/env node
/*
 * cloud-api boot-time migration runner (plain CommonJS, no build step).
 *
 * Why not `drizzle-kit migrate`: it exits 1 with no diagnostics on this
 * project, and drizzle-kit is a devDependency that is not in the prod image.
 *
 * Mirrors apps/cloud-api/test/postgres/db.ts readMigrationFiles():
 *   - read meta/_journal.json entries in order
 *   - read <tag>.sql, split on "--> statement-breakpoint", trim, drop empties
 * Applied migrations are tracked in drizzle.__drizzle_migrations with
 * hash = journal tag. Already-recorded tags are skipped (migrations
 * 0000-0013 are NOT re-runnable). Each migration runs in its own transaction
 * together with its tracking row, and the whole run holds a Postgres advisory
 * lock so two replicas booting at once cannot race.
 *
 * Env: DATABASE_URL (required), MIGRATIONS_DIR (default /app/migrations).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

const LOCK_KEY = 482917301; // arbitrary, stable advisory-lock id

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const dir = process.env.MIGRATIONS_DIR || path.join(__dirname, 'migrations');
  const journal = JSON.parse(fs.readFileSync(path.join(dir, 'meta', '_journal.json'), 'utf8'));
  const entries = journal.entries || [];
  if (entries.length === 0) throw new Error(`no journal entries in ${dir}`);

  const client = new Client({ connectionString: url });
  // Postgres may still be starting when the container boots: retry connect.
  for (let attempt = 1; ; attempt++) {
    try {
      await client.connect();
      break;
    } catch (err) {
      if (attempt >= 30) throw err;
      console.log(
        `[migrate] waiting for database (${err.code || err.message}), attempt ${attempt}/30`
      );
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    await client.query('CREATE SCHEMA IF NOT EXISTS drizzle');
    await client.query(
      'CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint)'
    );
    const { rows } = await client.query('SELECT hash FROM drizzle.__drizzle_migrations');
    const applied = new Set(rows.map((r) => r.hash));

    let ran = 0;
    for (const entry of entries) {
      if (applied.has(entry.tag)) continue;
      const sql = fs.readFileSync(path.join(dir, `${entry.tag}.sql`), 'utf8');
      const statements = sql
        .split('--> statement-breakpoint')
        .map((s) => s.trim())
        .filter(Boolean);
      console.log(`[migrate] applying ${entry.tag} (${statements.length} statements)`);
      await client.query('BEGIN');
      try {
        for (const stmt of statements) await client.query(stmt);
        await client.query(
          'INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ($1, $2)',
          [entry.tag, entry.when]
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw new Error(`migration ${entry.tag} failed: ${err.message}`);
      }
      ran++;
    }
    console.log(
      `[migrate] done: ${ran} applied, ${entries.length - ran} already up to date (${entries.length} total)`
    );
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => {});
    await client.end();
  }
}

main().catch((err) => {
  console.error('[migrate] FAILED:', err.message);
  process.exit(1);
});
