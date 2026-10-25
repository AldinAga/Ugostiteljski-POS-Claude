import type Database from 'better-sqlite3';

/**
 * Key/value settings of this gateway (the `local_config` table). Values are plain strings; a
 * secret stored here is protected the way the database file is, which is also where the
 * credential-bearing outbox lives.
 */

export function getLocalConfig(db: Database.Database, key: string): string | null {
  const row = db.prepare('SELECT value FROM local_config WHERE key = ?').get(key) as
    { value: string } | undefined;
  return row?.value ?? null;
}

export function setLocalConfig(db: Database.Database, key: string, value: string): void {
  db.prepare(
    `INSERT INTO local_config (key, value, updated_at)
       VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(key, value);
}

export function deleteLocalConfig(db: Database.Database, key: string): void {
  db.prepare('DELETE FROM local_config WHERE key = ?').run(key);
}
