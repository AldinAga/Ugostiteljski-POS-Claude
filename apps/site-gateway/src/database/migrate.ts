import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type Database from 'better-sqlite3';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SCHEMA_VERSION = 10;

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

  if (fromVersion > 0 && fromVersion < 6 && tableExistsSync(db, 'fiscal_profiles')) {
    // v5 -> v6: fiscal_profiles.api_key (raw secret) -> api_key_ref (env var name only) --
    // Phase 5 spec §49-51 "Bez raw secret vrednosti u business bazi" -- plus
    // fiscal_compliance_mode (§6/16/86/113/147-148) for fail-closed checkout.
    const columns = db.prepare(`PRAGMA table_info(fiscal_profiles)`).all() as Array<{ name: string }>;
    const hasOldApiKey = columns.some((c) => c.name === 'api_key');
    const hasNewApiKeyRef = columns.some((c) => c.name === 'api_key_ref');
    if (hasOldApiKey && !hasNewApiKeyRef) {
      // Never carry the old raw value forward -- rename the column shape only, drop the data.
      // Any pre-existing 'http' profile will need its api_key_ref re-registered explicitly.
      db.exec(`ALTER TABLE fiscal_profiles RENAME COLUMN api_key TO api_key_ref`);
      db.exec(`UPDATE fiscal_profiles SET api_key_ref = NULL`);
    } else {
      addColumnIfMissing(db, 'fiscal_profiles', 'api_key_ref', 'api_key_ref TEXT');
    }
    addColumnIfMissing(
      db,
      'fiscal_profiles',
      'fiscal_compliance_mode',
      `fiscal_compliance_mode TEXT NOT NULL DEFAULT 'optional'`,
    );
  }

  if (fromVersion > 0 && fromVersion < 10 && tableExistsSync(db, 'fiscal_documents')) {
    // v9 -> v10: persist the caller's IssueInput (items/payments/cashier) on the document so a
    // retry after a process restart rebuilds the real PFR request instead of fabricating a
    // single synthetic line item with a hardcoded 'Cash' payment type. Pre-existing rows keep
    // request_payload NULL -- those now fail loudly (FISCAL_REQUEST_PAYLOAD_UNAVAILABLE)
    // rather than silently submitting invented data to the tax authority.
    addColumnIfMissing(db, 'fiscal_documents', 'request_payload', 'request_payload TEXT');
  }
}

function tableExistsSync(db: Database.Database, table: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
    .get(table);
  return !!row;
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

    // Strip SQL line comments first — a `--` comment can contain a literal
    // semicolon (e.g. prose referencing "tables; CREATE TABLE..."), which
    // would otherwise fracture a naive split(';') into invalid fragments.
    const schemaWithoutComments = schema
      .split('\n')
      .map(line => {
        const idx = line.indexOf('--');
        return idx === -1 ? line : line.slice(0, idx);
      })
      .join('\n');

    const statements = schemaWithoutComments
      .split(';')
      .map(s => s.trim())
      .filter(s => s.length > 0);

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
