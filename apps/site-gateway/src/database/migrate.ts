import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type Database from 'better-sqlite3';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SCHEMA_VERSION = 2;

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
