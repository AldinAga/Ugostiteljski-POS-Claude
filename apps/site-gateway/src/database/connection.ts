import Database from 'better-sqlite3';
import type { Database as DatabaseType } from 'better-sqlite3';
import type { DatabaseConfig } from '../config/index.js';
import { runMigrations } from './migrate.js';
import { backupBeforeMigration, type PreUpgradePaths } from './pre-upgrade-backup.js';

export function createDatabase(config: DatabaseConfig, preUpgrade?: PreUpgradePaths): DatabaseType {
  const db = new Database(config.filename);

  // Enable WAL mode for better concurrency
  if (config.wal) {
    db.pragma('journal_mode = WAL');
  }

  // Enable foreign keys
  db.pragma('foreign_keys = ON');

  try {
    // A database that is about to change schema is copied first; no good copy, no migration.
    if (preUpgrade) backupBeforeMigration(db, config.filename, preUpgrade);

    // Run migrations
    runMigrations(db);
  } catch (err) {
    // A handle left open would keep the file locked for the restore and for the next attempt.
    db.close();
    throw err;
  }

  return db;
}
