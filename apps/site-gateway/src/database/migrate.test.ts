import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { runMigrations, SCHEMA_VERSION } from './migrate.js';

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
    expect((db.prepare('SELECT version FROM schema_version').get() as any).version).toBe(
      SCHEMA_VERSION
    );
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

    // Read as MAX(version) = 12 (not 11), so only the v13 step runs -- and the row count must
    // collapse to exactly one, proving the fix self-heals the pre-fix double-row state.
    expect((db.prepare('SELECT version FROM schema_version').get() as any).version).toBe(
      SCHEMA_VERSION
    );
    expect((db.prepare('SELECT COUNT(*) AS c FROM schema_version').get() as any).c).toBe(1);
    db.close();
  });
});

describe('runMigrations v13 — payment status/void and order closed_at', () => {
  it('v12 database gains payment status/void columns and local_orders.closed_at at v13', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
             INSERT INTO schema_version (version) VALUES (12);
             CREATE TABLE local_orders (
               id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, location_id TEXT NOT NULL,
               table_id TEXT, area_id TEXT, employee_id TEXT, type TEXT NOT NULL DEFAULT 'dine_in',
               guest_count INTEGER NOT NULL DEFAULT 1, currency TEXT NOT NULL DEFAULT 'RSD',
               note TEXT, business_date TEXT NOT NULL, local_sequence INTEGER NOT NULL,
               created_at TEXT NOT NULL DEFAULT (datetime('now')),
               updated_at TEXT NOT NULL DEFAULT (datetime('now')));
             CREATE TABLE local_payments (
               id TEXT PRIMARY KEY, local_order_id TEXT NOT NULL, tenant_id TEXT NOT NULL,
               location_id TEXT NOT NULL, method_type TEXT NOT NULL DEFAULT 'cash',
               amount_minor INTEGER NOT NULL, tip_minor INTEGER NOT NULL DEFAULT 0,
               currency TEXT NOT NULL DEFAULT 'RSD', reference TEXT, employee_id TEXT,
               cash_session_id TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')));
             INSERT INTO local_orders (id, tenant_id, location_id, business_date, local_sequence)
             VALUES ('order-1', 't', 'l', '2026-09-29', 1);
             INSERT INTO local_payments (id, local_order_id, tenant_id, location_id, amount_minor)
             VALUES ('pay-1', 'order-1', 't', 'l', 500);`);

    runMigrations(db);

    expect(columns(db, 'local_payments')).toEqual(
      expect.arrayContaining(['status', 'voided_at', 'void_reason'])
    );
    expect(columns(db, 'local_orders')).toEqual(expect.arrayContaining(['closed_at']));
    const pay = db.prepare('SELECT * FROM local_payments WHERE id = ?').get('pay-1') as any;
    expect(pay.status).toBe('captured');
    expect(pay.voided_at).toBeNull();
    const order = db.prepare('SELECT * FROM local_orders WHERE id = ?').get('order-1') as any;
    expect(order.closed_at).toBeNull();
    expect((db.prepare('SELECT version FROM schema_version').get() as any).version).toBe(
      SCHEMA_VERSION
    );
    db.close();
  });
});

describe('runMigrations v14 — outbox dead-letter columns', () => {
  it('v13 database keeps its pending outbox rows and gains rejection_count/dead_lettered_at', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
             INSERT INTO schema_version (version) VALUES (13);
             CREATE TABLE outbox (
               id TEXT PRIMARY KEY, aggregate_type TEXT NOT NULL, aggregate_id TEXT NOT NULL,
               event_type TEXT NOT NULL, payload TEXT NOT NULL,
               created_at TEXT NOT NULL DEFAULT (datetime('now')), processed_at TEXT,
               retry_count INTEGER NOT NULL DEFAULT 0, last_error TEXT, next_attempt_at TEXT,
               last_attempt_at TEXT);
             INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload, retry_count, last_error)
             VALUES ('evt-1', 'order', 'order-1', 'order.payment_recorded.offline', '{}', 8, 'down');`);

    runMigrations(db);

    expect(columns(db, 'outbox')).toEqual(
      expect.arrayContaining(['rejection_count', 'dead_lettered_at'])
    );
    // A row the old 8-attempt budget had stranded is NOT dead-lettered by the upgrade: it was
    // only ever failing on transient errors, so it goes straight back to being retried.
    const row = db.prepare('SELECT * FROM outbox WHERE id = ?').get('evt-1') as any;
    expect(row.retry_count).toBe(8);
    expect(row.rejection_count).toBe(0);
    expect(row.dead_lettered_at).toBeNull();
    expect((db.prepare('SELECT version FROM schema_version').get() as any).version).toBe(
      SCHEMA_VERSION
    );
    db.close();
  });
});

describe('runMigrations v15 — adopted cloud orders', () => {
  it('v14 database gains local_orders.adopted_at and local_payments.adopted, nothing adopted', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
             INSERT INTO schema_version (version) VALUES (14);
             CREATE TABLE local_orders (
               id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, location_id TEXT NOT NULL,
               table_id TEXT, area_id TEXT, employee_id TEXT, type TEXT NOT NULL DEFAULT 'dine_in',
               guest_count INTEGER NOT NULL DEFAULT 1, currency TEXT NOT NULL DEFAULT 'RSD',
               note TEXT, business_date TEXT NOT NULL, local_sequence INTEGER NOT NULL,
               created_at TEXT NOT NULL DEFAULT (datetime('now')),
               updated_at TEXT NOT NULL DEFAULT (datetime('now')), closed_at TEXT);
             CREATE TABLE local_payments (
               id TEXT PRIMARY KEY, local_order_id TEXT NOT NULL, tenant_id TEXT NOT NULL,
               location_id TEXT NOT NULL, method_type TEXT NOT NULL DEFAULT 'cash',
               amount_minor INTEGER NOT NULL, tip_minor INTEGER NOT NULL DEFAULT 0,
               currency TEXT NOT NULL DEFAULT 'RSD', reference TEXT, employee_id TEXT,
               cash_session_id TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
               status TEXT NOT NULL DEFAULT 'captured', voided_at TEXT, void_reason TEXT);
             INSERT INTO local_orders (id, tenant_id, location_id, business_date, local_sequence)
             VALUES ('order-1', 't', 'l', '2026-10-01', 1);
             INSERT INTO local_payments (id, local_order_id, tenant_id, location_id, amount_minor)
             VALUES ('pay-1', 'order-1', 't', 'l', 500);`);

    runMigrations(db);

    const order = db.prepare('SELECT * FROM local_orders WHERE id = ?').get('order-1') as any;
    expect(order.adopted_at).toBeNull();
    expect(order.stale_at).toBeNull();
    const pay = db.prepare('SELECT * FROM local_payments WHERE id = ?').get('pay-1') as any;
    expect(pay.adopted).toBe(0);
    expect((db.prepare('SELECT version FROM schema_version').get() as any).version).toBe(
      SCHEMA_VERSION
    );
    db.close();
  });
});

describe('runMigrations v16 — stale_at for gateways that ran the earlier v15', () => {
  it('a v15 database WITHOUT stale_at gains it, keeping its rows, and the lookup works', () => {
    const db = new Database(':memory:');
    // What an earlier build left: schema at v15 with adopted_at but no stale_at.
    db.exec(`CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
             INSERT INTO schema_version (version) VALUES (15);
             CREATE TABLE local_orders (
               id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, location_id TEXT NOT NULL,
               table_id TEXT, area_id TEXT, employee_id TEXT, type TEXT NOT NULL DEFAULT 'dine_in',
               guest_count INTEGER NOT NULL DEFAULT 1, currency TEXT NOT NULL DEFAULT 'RSD',
               note TEXT, business_date TEXT NOT NULL, local_sequence INTEGER NOT NULL,
               created_at TEXT NOT NULL DEFAULT (datetime('now')),
               updated_at TEXT NOT NULL DEFAULT (datetime('now')), closed_at TEXT,
               adopted_at TEXT);
             INSERT INTO local_orders (id, tenant_id, location_id, table_id, business_date, local_sequence)
             VALUES ('order-1', 't', 'l', 'table-1', '2026-10-02', 1);`);

    runMigrations(db);

    expect(columns(db, 'local_orders')).toEqual(expect.arrayContaining(['stale_at']));
    const order = db.prepare('SELECT * FROM local_orders WHERE id = ?').get('order-1') as any;
    expect(order.stale_at).toBeNull();
    expect(order.table_id).toBe('table-1');
    expect(
      db.prepare('SELECT COUNT(*) AS n FROM local_orders WHERE stale_at IS NULL').get()
    ).toEqual({ n: 1 });
    expect((db.prepare('SELECT version FROM schema_version').get() as any).version).toBe(
      SCHEMA_VERSION
    );
    db.close();
  });
});

describe('runMigrations v17 — the licence comes from Centralni admin', () => {
  const tables = (db: Database.Database) =>
    (
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{
        name: string;
      }>
    ).map((t) => t.name);

  it('a v16 database loses the retired entitlement cache and gains installation_licence', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
             INSERT INTO schema_version (version) VALUES (16);
             CREATE TABLE entitlement_cache (tenant_id TEXT NOT NULL, snapshot_hash TEXT NOT NULL,
               payload TEXT NOT NULL, PRIMARY KEY (tenant_id, snapshot_hash));
             INSERT INTO entitlement_cache VALUES ('t', 'h', '{}');`);

    runMigrations(db);

    expect(tables(db)).not.toContain('entitlement_cache');
    expect(columns(db, 'installation_licence')).toEqual(
      expect.arrayContaining(['installation_id', 'envelope', 'key_set', 'memory', 'revoked_at'])
    );
    // No private key column: the installation key lives in a 0600 file, never in the database.
    expect(columns(db, 'installation_licence').some((c) => /private|secret/.test(c))).toBe(false);
    db.close();
  });

  it('a fresh database has no entitlement cache at all', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    expect(tables(db)).not.toContain('entitlement_cache');
    expect(tables(db)).toContain('installation_licence');
    db.close();
  });
});

describe('runMigrations v18 — terminals paired through the cloud', () => {
  const NEW = ['device_type', 'origin', 'last_seen_at', 'app_version', 'cloud_device_id'];

  it('a fresh database has the columns, origin defaulting to local', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    expect(columns(db, 'device')).toEqual(expect.arrayContaining(NEW));
    db.prepare(`INSERT INTO device (id, site_id) VALUES ('d1', 's')`).run();
    const row = db.prepare('SELECT * FROM device').get() as any;
    expect(row.origin).toBe('local');
    expect(row.cloud_device_id).toBeNull();
    db.close();
  });

  it('migrate v17 to v18 adds the columns and keeps existing rows as origin local', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
             INSERT INTO schema_version (version) VALUES (17);
             CREATE TABLE device (
               id TEXT PRIMARY KEY, site_id TEXT NOT NULL, name TEXT, credential_hash TEXT,
               tenant_id TEXT, location_id TEXT, status TEXT NOT NULL DEFAULT 'active',
               revoked_at TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
               updated_at TEXT NOT NULL DEFAULT (datetime('now')));
             INSERT INTO device (id, site_id, name, credential_hash, tenant_id)
             VALUES ('dev-old', 'site-1', 'Kasa', 'abc', 'tenant-a');`);

    runMigrations(db);

    expect(columns(db, 'device')).toEqual(expect.arrayContaining(NEW));
    const row = db.prepare('SELECT * FROM device WHERE id = ?').get('dev-old') as any;
    expect(row.name).toBe('Kasa');
    expect(row.credential_hash).toBe('abc');
    expect(row.origin).toBe('local');
    expect(row.device_type).toBeNull();
    // Nothing is guessed: an old row has no cloud id, so the proxy refuses it honestly.
    expect(row.cloud_device_id).toBeNull();
    expect((db.prepare('SELECT version FROM schema_version').get() as any).version).toBe(
      SCHEMA_VERSION
    );
    db.close();
  });
});

describe('runMigrations v19 — a terminal can adopt itself on a new gateway address', () => {
  const NEW = ['locator_hash', 'kitchen_station_id'];

  it('a fresh database has the columns and an index on locator_hash', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    expect(columns(db, 'device')).toEqual(expect.arrayContaining(NEW));
    const indexes = (db.prepare(`PRAGMA index_list(device)`).all() as Array<{ name: string }>).map(
      (i) => i.name
    );
    expect(indexes).toContain('idx_device_locator_hash');
    db.close();
  });

  it('migrate v18 to v19 adds the columns and leaves existing rows without a locator', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
             INSERT INTO schema_version (version) VALUES (18);
             CREATE TABLE device (
               id TEXT PRIMARY KEY, site_id TEXT NOT NULL, name TEXT, credential_hash TEXT,
               tenant_id TEXT, location_id TEXT, status TEXT NOT NULL DEFAULT 'active',
               revoked_at TEXT, device_type TEXT, origin TEXT NOT NULL DEFAULT 'local',
               cloud_device_id TEXT, last_seen_at TEXT, app_version TEXT,
               created_at TEXT NOT NULL DEFAULT (datetime('now')),
               updated_at TEXT NOT NULL DEFAULT (datetime('now')));
             INSERT INTO device (id, site_id, name, credential_hash, tenant_id, origin, cloud_device_id)
             VALUES ('dev-cloud', 'site-1', 'Kasa', 'abc', 'tenant-a', 'cloud', 'dev-cloud');`);

    runMigrations(db);

    expect(columns(db, 'device')).toEqual(expect.arrayContaining(NEW));
    const row = db.prepare('SELECT * FROM device WHERE id = ?').get('dev-cloud') as any;
    expect(row.credential_hash).toBe('abc');
    // The token was never stored before v19, so nothing is guessed: this terminal cannot adopt
    // and asks for a code after an address change, exactly as before.
    expect(row.locator_hash).toBeNull();
    expect(row.kitchen_station_id).toBeNull();
    expect((db.prepare('SELECT version FROM schema_version').get() as any).version).toBe(
      SCHEMA_VERSION
    );
    db.close();
  });
});

describe('runMigrations v20 — a new terminal asks to be approved', () => {
  it('v19 database gains pairing_request at v20', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
             INSERT INTO schema_version (version) VALUES (19);
             CREATE TABLE device (
               id TEXT PRIMARY KEY, site_id TEXT NOT NULL, name TEXT, credential_hash TEXT,
               tenant_id TEXT, location_id TEXT, status TEXT NOT NULL DEFAULT 'active',
               revoked_at TEXT, device_type TEXT, origin TEXT NOT NULL DEFAULT 'local',
               cloud_device_id TEXT, last_seen_at TEXT, app_version TEXT, locator_hash TEXT,
               kitchen_station_id TEXT,
               created_at TEXT NOT NULL DEFAULT (datetime('now')),
               updated_at TEXT NOT NULL DEFAULT (datetime('now')));
             INSERT INTO device (id, site_id, name, credential_hash, device_type)
             VALUES ('dev-1', 'site-1', 'Kasa 1', 'abc', 'pos');`);

    runMigrations(db);

    expect(columns(db, 'pairing_request')).toEqual([
      'id',
      'device_type',
      'suggested_name',
      'verification_code',
      'secret_hash',
      'status',
      'terminal_device_id',
      'client_ip',
      'created_at',
      'expires_at',
      'decided_at',
      'relayed_at',
      'withdraw_owed',
    ]);
    // The existing terminal is untouched.
    expect((db.prepare('SELECT credential_hash FROM device').get() as any).credential_hash).toBe(
      'abc'
    );
    // The CHECKs hold: an unknown device type or status is refused by the database itself.
    const insert = (deviceType: string, status: string) =>
      db
        .prepare(
          `INSERT INTO pairing_request (id, device_type, suggested_name, verification_code,
             secret_hash, status, client_ip, created_at, expires_at)
           VALUES (?, ?, 'Kasa 2', '123456', 'h', ?, '192.168.1.2', 'a', 'b')`
        )
        .run(`${deviceType}-${status}`, deviceType, status);
    expect(() => insert('pos', 'pending')).not.toThrow();
    expect(() => insert('mobile', 'pending')).toThrow(/CHECK/);
    expect(() => insert('kds', 'done')).toThrow(/CHECK/);
    expect((db.prepare('SELECT version FROM schema_version').get() as any).version).toBe(
      SCHEMA_VERSION
    );
    db.close();
  });
});

describe('runMigrations v21 — a local approval on a till owes the cloud a withdraw', () => {
  it('v20 database gains pairing_request.withdraw_owed, existing rows owing nothing', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
             INSERT INTO schema_version (version) VALUES (20);
             CREATE TABLE pairing_request (
               id TEXT PRIMARY KEY, device_type TEXT NOT NULL, suggested_name TEXT NOT NULL,
               verification_code TEXT NOT NULL, secret_hash TEXT NOT NULL,
               status TEXT NOT NULL DEFAULT 'pending', terminal_device_id TEXT,
               client_ip TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
               decided_at TEXT, relayed_at TEXT);
             INSERT INTO pairing_request (id, device_type, suggested_name, verification_code,
               secret_hash, status, client_ip, created_at, expires_at, relayed_at)
             VALUES ('r-1', 'pos', 'Kasa 2', '123456', 'h', 'approved', '192.168.1.2', 'a', 'b',
               'c');`);

    runMigrations(db);

    expect(columns(db, 'pairing_request')).toContain('withdraw_owed');
    expect(
      (db.prepare('SELECT withdraw_owed FROM pairing_request').get() as any).withdraw_owed
    ).toBe(0);
    expect((db.prepare('SELECT version FROM schema_version').get() as any).version).toBe(
      SCHEMA_VERSION
    );
    db.close();
  });
});

describe('runMigrations v22 — offline approvers and owed could-not-apply reports', () => {
  it('v21 database gains device.approved_by_employee_id (NULL for existing rows) and the owed table', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
             INSERT INTO schema_version (version) VALUES (21);
             CREATE TABLE device (
               id TEXT PRIMARY KEY, site_id TEXT NOT NULL, name TEXT, credential_hash TEXT,
               tenant_id TEXT, location_id TEXT, status TEXT NOT NULL DEFAULT 'active',
               revoked_at TEXT, device_type TEXT, origin TEXT NOT NULL DEFAULT 'local',
               cloud_device_id TEXT, last_seen_at TEXT, app_version TEXT, locator_hash TEXT,
               kitchen_station_id TEXT,
               created_at TEXT NOT NULL DEFAULT (datetime('now')),
               updated_at TEXT NOT NULL DEFAULT (datetime('now')));
             INSERT INTO device (id, site_id, name, credential_hash, device_type)
             VALUES ('dev-1', 'site-1', 'Kasa 1', 'abc', 'pos');`);

    runMigrations(db);

    expect(columns(db, 'device')).toContain('approved_by_employee_id');
    const row = db
      .prepare('SELECT approved_by_employee_id, credential_hash FROM device')
      .get() as any;
    expect(row).toEqual({ approved_by_employee_id: null, credential_hash: 'abc' });
    expect(columns(db, 'pairing_unapplied_owed')).toEqual([
      'local_request_id',
      'reason',
      'cloud_device_id',
      'created_at',
    ]);
    const owe = (id: string, reason: string) =>
      db
        .prepare(
          `INSERT INTO pairing_unapplied_owed (local_request_id, reason, created_at) VALUES (?, ?, 'a')`
        )
        .run(id, reason);
    expect(() => owe('r-1', 'not_applied')).not.toThrow();
    expect(() => owe('r-2', 'lost')).not.toThrow();
    expect(() => owe('r-3', 'approved')).toThrow(/CHECK/);
    expect((db.prepare('SELECT version FROM schema_version').get() as any).version).toBe(
      SCHEMA_VERSION
    );

    // Running again changes nothing and throws nothing (the step is guarded).
    expect(() => runMigrations(db)).not.toThrow();
    db.close();
  });
});

describe('runMigrations v26 — supervisor approval of a storno', () => {
  it('v25 database gains the threshold (0 = approval always required) and the approver columns, all NULL/0 for old rows', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
             INSERT INTO schema_version (version) VALUES (25);
             CREATE TABLE fiscal_profiles (
               id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL DEFAULT '', location_id TEXT NOT NULL DEFAULT '',
               provider TEXT NOT NULL DEFAULT 'mock', base_url TEXT, api_key_ref TEXT,
               pfr_type TEXT NOT NULL DEFAULT 'LPFR', business_name TEXT, tin TEXT,
               active INTEGER NOT NULL DEFAULT 1,
               fiscal_compliance_mode TEXT NOT NULL DEFAULT 'required',
               created_at TEXT NOT NULL DEFAULT (datetime('now')),
               updated_at TEXT NOT NULL DEFAULT (datetime('now')));
             INSERT INTO fiscal_profiles (id) VALUES ('p1');
             CREATE TABLE fiscal_documents (
               id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL DEFAULT '', location_id TEXT NOT NULL DEFAULT '',
               order_id TEXT NOT NULL, invoice_type TEXT NOT NULL, transaction_type TEXT NOT NULL,
               total_amount_minor INTEGER NOT NULL, employee_id TEXT, employee_assertion TEXT,
               payments TEXT, status TEXT NOT NULL DEFAULT 'pending',
               next_attempt_at TEXT,
               created_at TEXT NOT NULL DEFAULT (datetime('now')));
             INSERT INTO fiscal_documents (id, order_id, invoice_type, transaction_type, total_amount_minor)
             VALUES ('d1', 'o1', 'Normal', 'Refund', 500);`);

    runMigrations(db);

    expect(
      (db.prepare('SELECT storno_approval_threshold_minor AS t FROM fiscal_profiles').get() as any)
        .t
    ).toBe(0);
    expect(
      db
        .prepare(
          'SELECT approved_by_employee_id AS a, approval_assertion AS b FROM fiscal_documents'
        )
        .get()
    ).toEqual({ a: null, b: null });
    expect((db.prepare('SELECT version FROM schema_version').get() as any).version).toBe(
      SCHEMA_VERSION
    );
    db.close();
  });
});

describe('runMigrations v30 — cloud board mirror', () => {
  it('a v29 database gains the three mirror tables and the indexes, and every KDS row survives', () => {
    // Build the REAL v29 shape: run the current schema, drop only what v30 added, set the version.
    const db = new Database(':memory:');
    runMigrations(db);
    db.exec(`DROP TABLE kds_cloud_mirror_state; DROP TABLE kds_cloud_mirror_orders;
             DROP TABLE kds_cloud_mirror_items;
             DELETE FROM schema_version; INSERT INTO schema_version (version) VALUES (29);`);
    db.prepare(
      `INSERT INTO local_kds_items (tenant_id, item_id, location_id, local_order_id, status, local_revision, pending_sync, sent_at, updated_at)
       VALUES ('t', 'i1', 'l', 'o1', 'preparing', 2, 1, 'x', 'x')`
    ).run();
    db.prepare(
      `INSERT INTO kds_bump_log (id, tenant_id, location_id, device_id, order_id, item_id, from_status, to_status,
         base_revision, new_revision, dedupe_key, occurred_at)
       VALUES ('b1', 't', 'l', 'd', 'o1', 'i1', 'queued', 'preparing', 1, 2, 'k', 'x')`
    ).run();
    db.prepare(
      `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload) VALUES ('b1', 'order', 'o1', 'kds.item.bumped.offline', '{}')`
    ).run();

    runMigrations(db);

    expect(columns(db, 'kds_cloud_mirror_state')).toEqual([
      'tenant_id',
      'location_id',
      'station_key',
      'last_synced_at',
    ]);
    expect(columns(db, 'kds_cloud_mirror_orders')).toEqual([
      'tenant_id',
      'location_id',
      'station_key',
      'order_id',
      'order_json',
    ]);
    expect(columns(db, 'kds_cloud_mirror_items')).toEqual([
      'tenant_id',
      'location_id',
      'station_key',
      'item_id',
      'order_id',
      'status',
      'item_json',
      'sent_at',
      'ready_at',
    ]);
    const indexes = (
      db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'kds_cloud_mirror_items'`
        )
        .all() as Array<{ name: string }>
    ).map((i) => i.name);
    expect(indexes).toEqual(
      expect.arrayContaining([
        'idx_kds_cloud_mirror_items_item',
        'idx_kds_cloud_mirror_items_order',
      ])
    );
    // The existing kitchen state is exactly as it was.
    expect(
      db.prepare('SELECT status, local_revision, pending_sync FROM local_kds_items').all()
    ).toEqual([{ status: 'preparing', local_revision: 2, pending_sync: 1 }]);
    expect(db.prepare('SELECT COUNT(*) AS c FROM kds_bump_log').get()).toEqual({ c: 1 });
    expect(db.prepare('SELECT COUNT(*) AS c FROM outbox').get()).toEqual({ c: 1 });
    expect((db.prepare('SELECT version FROM schema_version').get() as any).version).toBe(
      SCHEMA_VERSION
    );

    // Mirror rows written now survive a second run of the migration (idempotent).
    db.prepare(
      `INSERT INTO kds_cloud_mirror_state (tenant_id, location_id, station_key, last_synced_at) VALUES ('t', 'l', '', 'x')`
    ).run();
    db.exec('DELETE FROM schema_version; INSERT INTO schema_version (version) VALUES (29);');
    runMigrations(db);
    expect(db.prepare('SELECT COUNT(*) AS c FROM kds_cloud_mirror_state').get()).toEqual({ c: 1 });
    db.close();
  });

  it('refuses a status the board cannot show, and a second row for one item of one screen', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const insert = (status: string) =>
      db
        .prepare(
          `INSERT INTO kds_cloud_mirror_items (tenant_id, location_id, station_key, item_id, order_id, status, item_json, sent_at)
           VALUES ('t', 'l', '', 'i', 'o', ?, '{}', 'x')`
        )
        .run(status);
    expect(() => insert('cancelled')).toThrow(/CHECK/);
    insert('sent');
    expect(() => insert('ready')).toThrow(/UNIQUE|PRIMARY/);
    db.close();
  });
});

describe('runMigrations v34 — fiscal profile change record', () => {
  it('a v33 database gains fiscal_profile_changes, keeps its profile, and a second run changes nothing', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    db.exec(`DROP TABLE fiscal_profile_changes;
             DELETE FROM schema_version; INSERT INTO schema_version (version) VALUES (33);`);
    db.prepare(
      `INSERT INTO fiscal_profiles (id, tenant_id, location_id, provider) VALUES ('p1', 't', 'l', 'mock')`
    ).run();

    runMigrations(db);

    expect(columns(db, 'fiscal_profile_changes')).toEqual(
      expect.arrayContaining(['profile_id', 'source', 'employee_id', 'before_json', 'after_json'])
    );
    expect(db.prepare('SELECT COUNT(*) AS c FROM fiscal_profiles').get()).toEqual({ c: 1 });
    expect((db.prepare('SELECT version FROM schema_version').get() as any).version).toBe(
      SCHEMA_VERSION
    );
    db.prepare(
      `INSERT INTO fiscal_profile_changes (id, profile_id, tenant_id, location_id, source, after_json)
       VALUES ('c1', 'p1', 't', 'l', 'till', '{}')`
    ).run();
    db.exec('DELETE FROM schema_version; INSERT INTO schema_version (version) VALUES (33);');
    runMigrations(db);
    expect(db.prepare('SELECT COUNT(*) AS c FROM fiscal_profile_changes').get()).toEqual({ c: 1 });
    db.close();
  });
});

describe('runMigrations v33 — fiscal resend record', () => {
  it('a v32 database gains fiscal_resends, keeps its fiscal rows, and a second run changes nothing', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    db.exec(`DROP TABLE fiscal_resends;
             DELETE FROM schema_version; INSERT INTO schema_version (version) VALUES (32);`);
    db.prepare(
      `INSERT INTO fiscal_documents (id, tenant_id, location_id, order_id, invoice_type, transaction_type, total_amount_minor, status)
       VALUES ('d1', 't', 'l', 'o', 'Normal', 'Sale', 100, 'failed_terminal')`
    ).run();

    runMigrations(db);

    expect(columns(db, 'fiscal_resends')).toEqual(
      expect.arrayContaining([
        'fiscal_document_id',
        'resent_by_employee_id',
        'approved_by_employee_id',
        'approval_assertion',
        'previous_attempt_count',
        'previous_error',
      ])
    );
    expect(db.prepare('SELECT COUNT(*) AS c FROM fiscal_documents').get()).toEqual({ c: 1 });
    expect((db.prepare('SELECT version FROM schema_version').get() as any).version).toBe(
      SCHEMA_VERSION
    );
    db.prepare(
      `INSERT INTO fiscal_resends (id, fiscal_document_id, tenant_id, location_id, resent_by_employee_id, approved_by_employee_id, approval_assertion, previous_attempt_count)
       VALUES ('r1', 'd1', 't', 'l', 'e', 's', 'a', 5)`
    ).run();
    db.exec('DELETE FROM schema_version; INSERT INTO schema_version (version) VALUES (32);');
    runMigrations(db);
    expect(db.prepare('SELECT COUNT(*) AS c FROM fiscal_resends').get()).toEqual({ c: 1 });
    db.close();
  });
});

describe('runMigrations v32 — payment allocations per item', () => {
  it('a v31 database gains local_payment_allocations, keeps its payments, and a second run changes nothing', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    db.exec('DROP TABLE local_payment_allocations;');
    db.exec('DELETE FROM schema_version; INSERT INTO schema_version (version) VALUES (31);');
    db.prepare(
      `INSERT INTO local_orders (id, tenant_id, location_id, type, currency, business_date, local_sequence) VALUES ('o1', 't', 'l', 'dine_in', 'RSD', '2026-12-27', 1)`
    ).run();
    db.prepare(
      `INSERT INTO local_payments (id, local_order_id, tenant_id, location_id, method_type, amount_minor, currency) VALUES ('p1', 'o1', 't', 'l', 'cash', 500, 'RSD')`
    ).run();

    runMigrations(db);

    expect(columns(db, 'local_payment_allocations')).toEqual(
      expect.arrayContaining(['payment_id', 'local_order_id', 'order_item_id', 'amount_minor'])
    );
    expect(db.prepare('SELECT COUNT(*) AS c FROM local_payments').get()).toEqual({ c: 1 });
    expect((db.prepare('SELECT version FROM schema_version').get() as any).version).toBe(
      SCHEMA_VERSION
    );
    expect(() => runMigrations(db)).not.toThrow();
    db.close();
  });
});

describe('runMigrations v31 — cached station list', () => {
  it('a v30 database gains kds_cloud_mirror_stations, keeps the mirror, and a second run changes nothing', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    db.exec(`DROP TABLE kds_cloud_mirror_stations;
             DELETE FROM schema_version; INSERT INTO schema_version (version) VALUES (30);`);
    db.prepare(
      `INSERT INTO kds_cloud_mirror_state (tenant_id, location_id, station_key, last_synced_at) VALUES ('t', 'l', '', 'x')`
    ).run();

    runMigrations(db);

    expect(columns(db, 'kds_cloud_mirror_stations')).toEqual([
      'tenant_id',
      'location_id',
      'include_inactive',
      'stations_json',
      'last_synced_at',
    ]);
    expect(db.prepare('SELECT COUNT(*) AS c FROM kds_cloud_mirror_state').get()).toEqual({ c: 1 });
    expect((db.prepare('SELECT version FROM schema_version').get() as any).version).toBe(
      SCHEMA_VERSION
    );

    db.prepare(
      `INSERT INTO kds_cloud_mirror_stations VALUES ('t', 'l', '0', '[]', '2026-12-23T10:00:00.000Z')`
    ).run();
    db.exec('DELETE FROM schema_version; INSERT INTO schema_version (version) VALUES (30);');
    runMigrations(db);
    expect(db.prepare('SELECT COUNT(*) AS c FROM kds_cloud_mirror_stations').get()).toEqual({
      c: 1,
    });
    db.close();
  });

  it('refuses an includeInactive flag other than 0 or 1, and a second row for one query', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const insert = (flag: string) =>
      db.prepare(`INSERT INTO kds_cloud_mirror_stations VALUES ('t', 'l', ?, '[]', 'x')`).run(flag);
    expect(() => insert('2')).toThrow(/CHECK/);
    insert('0');
    expect(() => insert('0')).toThrow(/UNIQUE|PRIMARY/);
    db.close();
  });
});

describe('runMigrations v29 — local kitchen state', () => {
  it('a v28 database gains local_kds_items and kds_bump_log and keeps its rows', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    db.exec('DROP TABLE local_kds_items; DROP TABLE kds_bump_log;');
    db.exec('DELETE FROM schema_version; INSERT INTO schema_version (version) VALUES (28);');
    db.prepare(
      `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload) VALUES ('o1', 'order', 'x', 't', '{}')`
    ).run();

    runMigrations(db);

    expect(columns(db, 'local_kds_items')).toEqual(
      expect.arrayContaining(['tenant_id', 'item_id', 'status', 'local_revision', 'pending_sync'])
    );
    expect(columns(db, 'kds_bump_log')).toEqual(
      expect.arrayContaining(['dedupe_key', 'base_revision', 'sync_result'])
    );
    expect(db.prepare('SELECT COUNT(*) AS c FROM outbox').get()).toEqual({ c: 1 });
    expect((db.prepare('SELECT version FROM schema_version').get() as any).version).toBe(
      SCHEMA_VERSION
    );
    db.close();
  });

  it('running the schema again on a v29 database is a no-op that keeps kitchen rows', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    db.prepare(
      `INSERT INTO local_kds_items (tenant_id, item_id, location_id, local_order_id, sent_at, updated_at)
       VALUES ('t', 'i', 'l', 'o', 'x', 'x')`
    ).run();
    db.exec('DELETE FROM schema_version; INSERT INTO schema_version (version) VALUES (28);');
    runMigrations(db);
    expect(db.prepare('SELECT COUNT(*) AS c FROM local_kds_items').get()).toEqual({ c: 1 });
    db.close();
  });

  it('refuses a status the board cannot show and a second row for one tenant and item', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const insert = (status: string) =>
      db
        .prepare(
          `INSERT INTO local_kds_items (tenant_id, item_id, location_id, local_order_id, status, sent_at, updated_at)
           VALUES ('t', 'i', 'l', 'o', ?, 'x', 'x')`
        )
        .run(status);
    expect(() => insert('served')).toThrow();
    insert('queued');
    expect(() => insert('queued')).toThrow();
    db.close();
  });
});

describe('runMigrations v36 — the once-per-order index is per receipt kind', () => {
  const insertDoc = (db: Database.Database, id: string, kind: string) =>
    db
      .prepare(
        `INSERT INTO fiscal_documents (id, tenant_id, location_id, order_id, invoice_type, transaction_type, total_amount_minor, status, receipt_kind)
         VALUES (?, 't', 'l', 'o', 'Normal', 'Sale', 100, 'succeeded', ?)`
      )
      .run(id, kind);

  it('a v35 database gets the new index: one document per order and kind, not one per order', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    // Rewind to v35: the old index, without receipt_kind, which refuses a second document per order.
    db.exec(`DROP INDEX idx_fiscal_documents_original_unique;
             CREATE UNIQUE INDEX idx_fiscal_documents_original_unique
               ON fiscal_documents(tenant_id, location_id, order_id, transaction_type, split_index)
               WHERE invoice_type != 'Copy' AND NOT (transaction_type = 'Refund' AND status = 'failed_terminal');
             DELETE FROM schema_version; INSERT INTO schema_version (version) VALUES (35);`);
    insertDoc(db, 'd-real', 'fiscal');
    expect(() => insertDoc(db, 'd-train', 'training')).toThrow(); // the old behaviour

    runMigrations(db);

    expect(
      (db.prepare(`PRAGMA index_info('idx_fiscal_documents_original_unique')`).all() as any[]).map(
        (c) => c.name
      )
    ).toContain('receipt_kind');
    insertDoc(db, 'd-train', 'training'); // now allowed next to the real one
    expect(() => insertDoc(db, 'd-real-2', 'fiscal')).toThrow(); // still one real per order
    expect(() => insertDoc(db, 'd-train-2', 'training')).toThrow(); // and one training per order
    expect((db.prepare('SELECT version FROM schema_version').get() as any).version).toBe(
      SCHEMA_VERSION
    );
    expect(() => runMigrations(db)).not.toThrow();
    db.close();
  });
});

describe('runMigrations v35 — receipt kind on documents and orders', () => {
  it('a v34 database gains receipt_kind: old documents are real fiscal ones, old orders unstamped', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    // The v36 index names receipt_kind, so it has to go before the column can.
    db.exec(`DROP INDEX idx_fiscal_documents_original_unique;
             ALTER TABLE fiscal_documents DROP COLUMN receipt_kind;
             ALTER TABLE local_orders DROP COLUMN receipt_kind;
             DROP TABLE fiscal_training_state; DROP TABLE fiscal_training_changes;
             DROP TABLE fiscal_proforma_prints;
             DELETE FROM schema_version; INSERT INTO schema_version (version) VALUES (34);`);
    db.prepare(
      `INSERT INTO fiscal_documents (id, tenant_id, location_id, order_id, invoice_type, transaction_type, total_amount_minor, status)
       VALUES ('d1', 't', 'l', 'o', 'Normal', 'Sale', 100, 'succeeded')`
    ).run();
    db.prepare(
      `INSERT INTO local_orders (id, tenant_id, location_id, type, currency, business_date, local_sequence) VALUES ('o1', 't', 'l', 'dine_in', 'RSD', '2026-12-01', 1)`
    ).run();

    runMigrations(db);

    // A document issued before the choice existed was a real receipt. If the default said anything
    // else it would not count as real and a location that already sold could switch training on.
    expect(
      (db.prepare('SELECT receipt_kind FROM fiscal_documents').get() as any).receipt_kind
    ).toBe('fiscal');
    expect(
      (db.prepare('SELECT receipt_kind FROM local_orders').get() as any).receipt_kind
    ).toBeNull();
    expect(columns(db, 'fiscal_training_state')).toContain('closed_at');
    expect(columns(db, 'fiscal_training_changes')).toContain('after_enabled');
    expect(columns(db, 'fiscal_proforma_prints')).toContain('paid_minor');
    expect((db.prepare('SELECT version FROM schema_version').get() as any).version).toBe(
      SCHEMA_VERSION
    );
    expect(() => runMigrations(db)).not.toThrow();
    db.close();
  });
});
