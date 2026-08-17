import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type Database from 'better-sqlite3';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SCHEMA_VERSION = 4;

/**
 * Add a column to an existing table if it isn't already there.
 * CREATE TABLE IF NOT EXISTS (used for schema.sql) is a no-op against tables that
 * already exist, so columns added to already-shipped tables (outbox, inbox) need an
 * explicit, idempotent ALTER TABLE step here instead.
 */
function addColumnIfMissing(
  db: Database.Database,
  table: string,
  column: string,
  ddl: string,
): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!columns.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  }
}

/** Per-version ALTER TABLE steps for tables that pre-date the target version. */
function applyAlterSteps(db: Database.Database, fromVersion: number): void {
  if (fromVersion > 0 && fromVersion < 4) {
    // v3 -> v4: real outbox delivery backoff + inbox revision/retry tracking.
    addColumnIfMissing(db, 'outbox', 'next_attempt_at', 'next_attempt_at TEXT');
    addColumnIfMissing(db, 'outbox', 'last_attempt_at', 'last_attempt_at TEXT');
    addColumnIfMissing(db, 'inbox', 'revision', 'revision INTEGER');
    addColumnIfMissing(db, 'inbox', 'retry_count', 'retry_count INTEGER NOT NULL DEFAULT 0');
    addColumnIfMissing(db, 'inbox', 'last_error', 'last_error TEXT');
  }
}

export function runMigrations(db: Database.Database): void {
  // Check if schema_version table exists
  const tableExists = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_version'")
    .get();

  const currentVersion = tableExists
    ? (db.prepare('SELECT version FROM schema_version').get() as { version: number } | undefined)?.version || 0
    : 0;

  if (currentVersion < SCHEMA_VERSION) {
    const schemaPath = path.join(__dirname, 'schema.sql');
    const schema = fs.readFileSync(schemaPath, 'utf-8');

    // Split by semicolon and execute each statement
    const statements = schema
      .split(';')
      .map(s => s.trim())
      .filter(s => s.length > 0 && !s.startsWith('--'));

    db.transaction(() => {
      applyAlterSteps(db, currentVersion);

      for (const statement of statements) {
        db.exec(statement + ';');
      }

      // Update schema version
      db.prepare(
        'INSERT OR REPLACE INTO schema_version (version) VALUES (?)'
      ).run(SCHEMA_VERSION);
    })();

    console.log(`Migrated database from version ${currentVersion} to ${SCHEMA_VERSION}`);
  }
}
