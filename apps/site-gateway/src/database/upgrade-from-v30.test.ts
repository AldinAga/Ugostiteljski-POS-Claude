import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runMigrations, SCHEMA_VERSION } from './migrate.js';

/**
 * A gateway installed from an older Setup keeps its database; the new Setup's dist must lift it to
 * SCHEMA_VERSION without losing what is in it. A new database never runs the ALTER steps, so the
 * migration tests that start empty cannot see a broken one. The fixture is the real schema.sql of
 * the commit that introduced v30 (installer/fixtures/schema-v30.sql); the installer's startup
 * smoke (installer/build.mjs) does the same against the built dist.
 */
const fixture = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../installer/fixtures/schema-v30.sql'
);

function v30Database(): Database.Database {
  const db = new Database(':memory:');
  db.exec(fs.readFileSync(fixture, 'utf8'));
  db.prepare('INSERT INTO schema_version (version) VALUES (30)').run();
  db.prepare("INSERT INTO local_config (key, value) VALUES ('kept', 'yes')").run();
  return db;
}

describe('a database left by a v30 gateway', () => {
  it('is lifted to SCHEMA_VERSION with one version row, its data and a sound file', () => {
    const db = v30Database();
    runMigrations(db);
    expect(db.prepare('SELECT MAX(version) AS v FROM schema_version').get()).toEqual({
      v: SCHEMA_VERSION,
    });
    expect(db.prepare('SELECT COUNT(*) AS n FROM schema_version').get()).toEqual({ n: 1 });
    expect(db.prepare("SELECT value FROM local_config WHERE key = 'kept'").get()).toEqual({
      value: 'yes',
    });
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  it('runs a second time without changing anything', () => {
    const db = v30Database();
    runMigrations(db);
    const tables = () =>
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
    const before = tables();
    runMigrations(db);
    expect(tables()).toEqual(before);
  });
});

describe('a v30 database with a restaurant running on it keeps everything that matters', () => {
  // The rows a real lokal has the day the owner runs the new Setup: the licence, a paired till, a
  // fiscal profile, a receipt still waiting for the PFR, an open bill with a payment and an event
  // not yet sent to the cloud. Each table is compared column by column over the v30 columns.
  const SEED: Record<string, { rows: Array<Record<string, unknown>>; order: string }> = {
    installation_licence: {
      order: 'id',
      rows: [
        {
          id: 1,
          installation_id: 'inst-1',
          envelope: '{"format":1,"payload":{"revision":7}}',
          key_set: '{"keys":[{"key_id":"key-2"}]}',
          key_chain: '[]',
          memory: '{"highestRevision":7}',
          revoked_at: null,
          last_refresh_at: '2026-12-20T08:00:00.000Z',
        },
      ],
    },
    device: {
      order: 'id',
      rows: [
        {
          id: 'pos-1',
          site_id: 'site',
          name: 'Kasa 1',
          credential_hash: 'a'.repeat(64),
          tenant_id: 't1',
          location_id: 'l1',
          status: 'active',
          device_type: 'pos',
          origin: 'cloud',
          cloud_device_id: 'cloud-pos-1',
        },
        {
          id: 'kds-1',
          site_id: 'site',
          name: 'Kuhinja',
          credential_hash: 'b'.repeat(64),
          tenant_id: 't1',
          location_id: 'l1',
          status: 'active',
          device_type: 'kds',
          origin: 'local',
          cloud_device_id: null,
        },
      ],
    },
    fiscal_profiles: {
      order: 'id',
      rows: [
        {
          id: 'fp-1',
          tenant_id: 't1',
          location_id: 'l1',
          provider: 'http',
          base_url: 'http://pfr.local',
          pfr_type: 'LPFR',
          tin: '123456789',
          active: 1,
          storno_approval_threshold_minor: 500000,
        },
      ],
    },
    fiscal_documents: {
      order: 'id',
      rows: [
        {
          id: 'doc-waiting',
          tenant_id: 't1',
          location_id: 'l1',
          order_id: 'o-1',
          invoice_type: 'Normal',
          transaction_type: 'Sale',
          total_amount_minor: 125000,
          status: 'failed_retryable',
          attempt_count: 2,
          last_error: 'PFR busy',
          next_attempt_at: '2026-12-20T09:00:00.000Z',
          request_payload: '{"items":[{"name":"Kafa"}]}',
        },
        {
          id: 'doc-done',
          tenant_id: 't1',
          location_id: 'l1',
          order_id: 'o-0',
          invoice_type: 'Normal',
          transaction_type: 'Sale',
          total_amount_minor: 90000,
          invoice_number: 'AB-1-1',
          status: 'succeeded',
          attempt_count: 1,
        },
      ],
    },
    local_orders: {
      order: 'id',
      rows: [
        {
          id: 'o-1',
          tenant_id: 't1',
          location_id: 'l1',
          table_id: 'tb-7',
          business_date: '2026-12-20',
          local_sequence: 41,
        },
      ],
    },
    local_payments: {
      order: 'id',
      rows: [
        {
          id: 'p-1',
          local_order_id: 'o-1',
          tenant_id: 't1',
          location_id: 'l1',
          method_type: 'cash',
          amount_minor: 125000,
          status: 'captured',
        },
      ],
    },
    outbox: {
      order: 'id',
      rows: [
        {
          id: 'ev-1',
          aggregate_type: 'order',
          aggregate_id: 'o-1',
          event_type: 'order.created',
          payload: '{"id":"o-1"}',
          processed_at: null,
          retry_count: 3,
        },
      ],
    },
  };

  const insert = (db: Database.Database, table: string, row: Record<string, unknown>) => {
    const cols = Object.keys(row);
    db.prepare(
      `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`
    ).run(...cols.map((c) => row[c]));
  };
  const read = (db: Database.Database, table: string, cols: string[], order: string) =>
    db.prepare(`SELECT ${cols.join(', ')} FROM ${table} ORDER BY ${order}`).all();

  it('keeps every seeded row, column by column, through the lift to SCHEMA_VERSION', () => {
    const db = v30Database();
    for (const [table, { rows }] of Object.entries(SEED))
      for (const r of rows) insert(db, table, r);
    // Control against a vacuous pass: what is compared is really in the v30 database.
    for (const [table, { rows, order }] of Object.entries(SEED)) {
      expect(read(db, table, Object.keys(rows[0]!), order), table).toHaveLength(rows.length);
    }

    runMigrations(db);

    for (const [table, { rows, order }] of Object.entries(SEED)) {
      const cols = Object.keys(rows[0]!);
      const expected = [...rows].sort((a, b) => String(a[order]).localeCompare(String(b[order])));
      expect(read(db, table, cols, order), table).toEqual(
        expected.map((r) => Object.fromEntries(cols.map((c) => [c, r[c] ?? null])))
      );
    }
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });
});
