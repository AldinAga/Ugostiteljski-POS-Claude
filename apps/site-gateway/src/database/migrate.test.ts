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
    expect((db.prepare('SELECT version FROM schema_version').get() as any).version).toBe(12);
    expect((db.prepare('SELECT COUNT(*) AS c FROM schema_version').get() as any).c).toBe(1);
    db.close();
  });

  it('reads a legacy double-row schema_version (11 and 12 both present) as 12 and collapses it to one row', () => {
    const db = new Database(':memory:');
    // Simulates a gateway that already hit the INSERT OR REPLACE bug pre-fix: two rows survive
    // because `version` is the table's own PRIMARY KEY, so replacing 11 with 12 inserted a
    // second row instead of overwriting the first.
    db.exec(`CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
             INSERT INTO schema_version (version) VALUES (11);
             INSERT INTO schema_version (version) VALUES (12);
             CREATE TABLE local_order_items (
               id TEXT PRIMARY KEY, local_order_id TEXT NOT NULL, product_id TEXT,
               product_name TEXT NOT NULL, quantity INTEGER NOT NULL,
               unit_price_minor INTEGER NOT NULL, line_total_minor INTEGER NOT NULL,
               status TEXT NOT NULL DEFAULT 'pending', kitchen_station TEXT, employee_id TEXT,
               modifiers_json TEXT NOT NULL DEFAULT '[]', note TEXT,
               created_at TEXT NOT NULL DEFAULT (datetime('now')),
               updated_at TEXT NOT NULL DEFAULT (datetime('now')));`);

    runMigrations(db);

    // Already at 12 (read as MAX(version) = 12), so no re-migration work should have happened --
    // but the row count must still collapse to exactly one, proving the fix self-heals a
    // database that already carries the pre-fix double-row state.
    expect((db.prepare('SELECT version FROM schema_version').get() as any).version).toBe(12);
    expect((db.prepare('SELECT COUNT(*) AS c FROM schema_version').get() as any).c).toBe(1);
    db.close();
  });
});
