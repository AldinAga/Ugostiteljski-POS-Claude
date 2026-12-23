import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDatabase } from '../database/connection.js';

/**
 * Helpers for the backup/restore tests, which must run against REAL SQLite files (a fake
 * filesystem or an in-memory database cannot show a WAL, a lock or a torn page).
 */

export function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gw-backup-'));
}

export function removeDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

/**
 * The gateway's own database (WAL, migrations, v-current schema) plus two probe tables. The
 * checkpoint is switched off so committed rows stay in the `-wal` file: that is the state in
 * which a raw copy of the main file silently loses data.
 */
export function openGatewayDb(filename: string, bulkRows = 0): Database.Database {
  const db = createDatabase({ filename, wal: true });
  db.pragma('wal_autocheckpoint = 0');
  db.exec(`
    CREATE TABLE IF NOT EXISTS backup_probe (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS backup_pair (id INTEGER PRIMARY KEY, probe_id INTEGER NOT NULL);
  `);
  if (bulkRows > 0) {
    const insert = db.prepare('INSERT INTO backup_probe (payload) VALUES (?)');
    const filler = 'x'.repeat(1000);
    db.transaction(() => {
      for (let i = 0; i < bulkRows; i++) insert.run(filler);
    })();
    db.pragma('wal_checkpoint(TRUNCATE)');
  }
  return db;
}

/** One transaction that touches both tables: a consistent snapshot always sees equal counts. */
export function insertPair(db: Database.Database): void {
  db.transaction(() => {
    const r = db.prepare('INSERT INTO backup_probe (payload) VALUES (?)').run('pair');
    db.prepare('INSERT INTO backup_pair (probe_id) VALUES (?)').run(r.lastInsertRowid);
  })();
}

export function countRows(file: string, table: string): number {
  const db = new Database(file);
  try {
    return (db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;
  } finally {
    db.close();
  }
}

/**
 * Scribbles over pages in the middle of the file, behind the schema pages. The file still opens
 * and `schema_version` still reads, so only `PRAGMA integrity_check` can tell it is damaged.
 */
export function corruptMidFile(file: string): void {
  const size = fs.statSync(file).size;
  const fd = fs.openSync(file, 'r+');
  try {
    const from = Math.floor(size * 0.6);
    fs.writeSync(fd, Buffer.alloc(64 * 1024, 0xff), 0, 64 * 1024, from - (from % 4096));
  } finally {
    fs.closeSync(fd);
  }
}
