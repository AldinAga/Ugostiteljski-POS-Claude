import Database from 'better-sqlite3';
import type { Database as DatabaseType } from 'better-sqlite3';
import type { DatabaseConfig } from '../config/index.js';
import { runMigrations } from './migrate.js';

export function createDatabase(config: DatabaseConfig): DatabaseType {
  const db = new Database(config.filename);

  // Enable WAL mode for better concurrency
  if (config.wal) {
    db.pragma('journal_mode = WAL');
  }

  // Enable foreign keys
  db.pragma('foreign_keys = ON');

  // Run migrations
  runMigrations(db);

  return db;
}
