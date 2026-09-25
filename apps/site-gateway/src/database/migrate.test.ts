import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { runMigrations } from './migrate.js';

const columns = (db: Database.Database, table: string) =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);

describe('runMigrations v12 — local_order_items modifiers/note', () => {
  it('creates the columns on a fresh database', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    expect(columns(db, 'local_order_items')).toEqual(
      expect.arrayContaining(['modifiers_json', 'note'])
    );
    db.close();
  });

  it('adds the columns to a v11 database and keeps existing rows, defaulting modifiers to []', () => {
    const db = new Database(':memory:');
    // A v11 gateway: version row + the pre-v12 local_order_items shape with one item in it.
    db.exec(`CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
             INSERT INTO schema_version (version) VALUES (11);
             CREATE TABLE local_order_items (
               id TEXT PRIMARY KEY, local_order_id TEXT NOT NULL, product_id TEXT,
               product_name TEXT NOT NULL, quantity INTEGER NOT NULL,
               unit_price_minor INTEGER NOT NULL, line_total_minor INTEGER NOT NULL,
               status TEXT NOT NULL DEFAULT 'pending', kitchen_station TEXT, employee_id TEXT,
               created_at TEXT NOT NULL DEFAULT (datetime('now')),
               updated_at TEXT NOT NULL DEFAULT (datetime('now')));
             INSERT INTO local_order_items (id, local_order_id, product_name, quantity, unit_price_minor, line_total_minor)
             VALUES ('item-1', 'order-1', 'Espresso', 1, 18000, 18000);`);

    runMigrations(db);

    const row = db.prepare('SELECT * FROM local_order_items WHERE id = ?').get('item-1') as any;
    expect(row.product_name).toBe('Espresso');
    expect(row.modifiers_json).toBe('[]');
    expect(row.note).toBeNull();
    // schema_version's PRIMARY KEY is `version` itself, so INSERT OR REPLACE only replaces a
    // row whose version matches exactly -- bumping from 11 to 12 inserts a second row rather
    // than replacing the first. Read the highest version reached, which is what "migrated to
    // 12" actually means; this is a pre-existing quirk of the versioning table, not something
    // this task's migration step should paper over.
    expect(
      (db.prepare('SELECT MAX(version) AS version FROM schema_version').get() as any).version
    ).toBe(12);
    db.close();
  });
});
