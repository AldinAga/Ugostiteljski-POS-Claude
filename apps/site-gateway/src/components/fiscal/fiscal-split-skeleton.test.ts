import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { parseSplitByItem } from '../../config/index.js';
import { runMigrations, SCHEMA_VERSION } from '../../database/migrate.js';
import {
  DeviceAuthService,
  generateDeviceCredential,
  registerDeviceAuth,
  sha256Hex,
} from '../../core/device-auth.js';
import { EmployeeAssertionVerifier } from '../../core/employee-assertion.js';
import { makeKeyPair } from '../../test-support/employee-assertion.js';
import { registerFiscalRoutes } from './fiscal-routes.js';
import { FiscalizationService } from './fiscalization.service.js';

/**
 * B3 skeleton (draft: docs/superpowers/specs/2026-12-20-b3-split-by-item-fiscal-draft.md). The data
 * model and the API shape exist; nothing issues a split receipt. These tests pin that: the switch
 * is strict, a split request never produces a fiscal document, and the new index column leaves
 * today's one-receipt-per-order rule untouched.
 */

const TENANT = 't-split';
const LOCATION = 'loc-split';

function makeLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;
}

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

describe('parseSplitByItem', () => {
  it("is on for '1', off for absent or empty", () => {
    expect(parseSplitByItem('1')).toBe(true);
    expect(parseSplitByItem(undefined)).toBe(false);
    expect(parseSplitByItem('')).toBe(false);
  });

  it.each(['true', 'yes', '0', ' 1'])('refuses %j instead of reading it as off', (raw) => {
    expect(() => parseSplitByItem(raw)).toThrow(/FISCAL_SPLIT_BY_ITEM/);
  });
});

describe('POST /fiscal/invoices with a split', () => {
  async function harness(splitByItem: boolean) {
    const db = makeDb();
    const logger = makeLogger();
    const keys = makeKeyPair();
    const credential = generateDeviceCredential();
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status)
       VALUES ('dev-1', 'site-1', 'dev-1', ?, ?, ?, 'active')`
    ).run(sha256Hex(credential), TENANT, LOCATION);
    const app = Fastify();
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger);
    registerFiscalRoutes(
      app,
      new FiscalizationService(db, logger),
      logger,
      new EmployeeAssertionVerifier({
        publicKey: keys.publicKey,
        now: () => new Date(),
        logger,
        observeIssuedAt: () => {},
      }),
      { splitByItem }
    );
    const headers = { 'x-device-id': 'dev-1', 'x-device-credential': credential };
    const post = (split?: { index: number; count: number }) =>
      app.inject({
        method: 'POST',
        url: '/fiscal/invoices',
        headers,
        payload: {
          orderId: 'o-split',
          totalAmountMinor: 10000,
          items: [
            {
              name: 'Espresso',
              taxLabel: 'Đ',
              totalAmountMinor: 10000,
              unitPriceMinor: 5000,
              quantity: 2,
            },
          ],
          payments: [{ amountMinor: 10000, paymentType: 'Cash' }],
          ...(split ? { split } : {}),
        },
      });
    const documents = () =>
      (db.prepare('SELECT COUNT(*) AS c FROM fiscal_documents').get() as { c: number }).c;
    return { app, db, post, documents };
  }

  it('is refused with SPLIT_BY_ITEM_DISABLED while the flag is off, and nothing is issued', async () => {
    const h = await harness(false);
    const res = await h.post({ index: 1, count: 2 });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('SPLIT_BY_ITEM_DISABLED');
    expect(h.documents()).toBe(0);
    await h.app.close();
    h.db.close();
  });

  it('is accepted in shape with the flag on but still issues nothing (501)', async () => {
    const h = await harness(true);
    const res = await h.post({ index: 1, count: 2 });
    expect(res.statusCode).toBe(501);
    expect(res.json().code).toBe('SPLIT_BY_ITEM_NOT_IMPLEMENTED');
    expect(h.documents()).toBe(0);
    await h.app.close();
    h.db.close();
  });

  it('refuses an index past the count with 400, even with the flag on', async () => {
    const h = await harness(true);
    const res = await h.post({ index: 3, count: 2 });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('SPLIT_INDEX_OUT_OF_RANGE');
    expect(h.documents()).toBe(0);
    await h.app.close();
    h.db.close();
  });
});

describe('fiscal_documents.split_index', () => {
  function insert(db: Database.Database, id: string, splitIndex?: number) {
    const cols = splitIndex === undefined ? '' : ', split_index';
    const vals = splitIndex === undefined ? '' : ', ?';
    db.prepare(
      `INSERT INTO fiscal_documents (id, tenant_id, location_id, order_id, invoice_type, transaction_type, total_amount_minor${cols})
       VALUES (?, 't', 'l', 'o-1', 'Normal', 'Sale', 100${vals})`
    ).run(...(splitIndex === undefined ? [id] : [id, splitIndex]));
  }

  it('defaults to 0, so a second ordinary receipt for the same order is still rejected', () => {
    const db = makeDb();
    insert(db, 'a');
    expect((db.prepare(`SELECT split_index AS s FROM fiscal_documents`).get() as any).s).toBe(0);
    expect(() => insert(db, 'b')).toThrow(/UNIQUE/);
    db.close();
  });

  it('lets receipts with different split numbers coexist, and still rejects the same number twice', () => {
    const db = makeDb();
    insert(db, 'a', 1);
    expect(() => insert(db, 'b', 2)).not.toThrow();
    expect(() => insert(db, 'c', 2)).toThrow(/UNIQUE/);
    db.close();
  });

  it('a v27 database gains the column at 0 and the widened index, with its rows unchanged', () => {
    // Build the real current schema, then take it back to v27: old index, no split_index column.
    const db = makeDb();
    db.exec(`DROP INDEX idx_fiscal_documents_original_unique;
             ALTER TABLE fiscal_documents DROP COLUMN split_index;
             CREATE UNIQUE INDEX idx_fiscal_documents_original_unique
               ON fiscal_documents(tenant_id, location_id, order_id, transaction_type)
               WHERE invoice_type != 'Copy'
                 AND NOT (transaction_type = 'Refund' AND status = 'failed_terminal');
             DELETE FROM schema_version;
             INSERT INTO schema_version (version) VALUES (27);
             INSERT INTO fiscal_documents (id, tenant_id, location_id, order_id, invoice_type, transaction_type, total_amount_minor)
             VALUES ('old', 't', 'l', 'o-1', 'Normal', 'Sale', 100);`);
    expect(
      (db.prepare(`PRAGMA table_info(fiscal_documents)`).all() as { name: string }[]).map(
        (c) => c.name
      )
    ).not.toContain('split_index');
    runMigrations(db);

    expect((db.prepare('SELECT split_index AS s FROM fiscal_documents').get() as any).s).toBe(0);
    expect((db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as any).v).toBe(
      SCHEMA_VERSION
    );
    expect(() => insert(db, 'dup')).toThrow(/UNIQUE/);
    expect(() => insert(db, 'second', 2)).not.toThrow();
    db.close();
  });
});
