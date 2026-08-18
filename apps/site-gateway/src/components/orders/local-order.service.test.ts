import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../database/migrate.js';
import { LocalOrderService, type CreateLocalOrderInput } from './local-order.service.js';

function makeLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as any;
}

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

function baseInput(overrides: Partial<CreateLocalOrderInput> = {}): CreateLocalOrderInput {
  return {
    tenantId: 'tenant-1',
    locationId: 'loc-1',
    employeeId: 'emp-1',
    type: 'dine_in',
    currency: 'RSD',
    businessDate: '2026-08-18',
    ...overrides,
  };
}

describe('LocalOrderService', () => {
  let db: Database.Database;
  let logger: ReturnType<typeof makeLogger>;

  beforeEach(() => {
    db = makeDb();
    logger = makeLogger();
  });

  afterEach(() => {
    db.close();
  });

  describe('createOrder', () => {
    it('writes a local_orders row and an outbox row in the same transaction', () => {
      const service = new LocalOrderService(db, logger);
      const order = service.createOrder(baseInput({ id: 'client-order-1' }));

      expect(order.id).toBe('client-order-1');
      expect(order.tenant_id).toBe('tenant-1');
      expect(order.location_id).toBe('loc-1');
      expect(order.local_sequence).toBe(1);

      const outboxRows = db
        .prepare(`SELECT * FROM outbox WHERE aggregate_type = 'order' AND aggregate_id = ?`)
        .all('client-order-1') as Array<{ event_type: string; payload: string }>;
      expect(outboxRows).toHaveLength(1);
      expect(outboxRows[0].event_type).toBe('order.created.offline');
      const payload = JSON.parse(outboxRows[0].payload);
      expect(payload).toMatchObject({
        clientOrderId: 'client-order-1',
        tenantId: 'tenant-1',
        locationId: 'loc-1',
        employeeId: 'emp-1',
      });
    });

    it('leaves no local_orders row and no outbox row if the write fails (transactional)', () => {
      const service = new LocalOrderService(db, logger);
      // Force a failure inside the transaction by dropping the outbox table.
      db.exec('DROP TABLE outbox');

      expect(() => service.createOrder(baseInput({ id: 'client-order-fail' }))).toThrow();

      const row = db.prepare('SELECT * FROM local_orders WHERE id = ?').get('client-order-fail');
      expect(row).toBeUndefined();
    });

    it('generates a client id when none is supplied', () => {
      const service = new LocalOrderService(db, logger);
      const order = service.createOrder(baseInput());
      expect(order.id).toBeTruthy();
      expect(order.id.length).toBeGreaterThan(0);
    });

    it('is idempotent: creating twice with the same client id returns the same order and enqueues only one outbox event', () => {
      const service = new LocalOrderService(db, logger);
      const first = service.createOrder(baseInput({ id: 'client-order-2' }));
      const second = service.createOrder(baseInput({ id: 'client-order-2', note: 'different note ignored' }));

      expect(second.id).toBe(first.id);
      expect(second.note).toBe(first.note);

      const orderCount = db.prepare('SELECT COUNT(*) AS c FROM local_orders WHERE id = ?').get('client-order-2') as {
        c: number;
      };
      expect(orderCount.c).toBe(1);

      const outboxCount = db
        .prepare(`SELECT COUNT(*) AS c FROM outbox WHERE aggregate_type = 'order' AND aggregate_id = ?`)
        .get('client-order-2') as { c: number };
      expect(outboxCount.c).toBe(1);
    });

    it('assigns increasing local_sequence numbers scoped to (location, business_date)', () => {
      const service = new LocalOrderService(db, logger);
      const first = service.createOrder(baseInput({ id: 'order-a' }));
      const second = service.createOrder(baseInput({ id: 'order-b' }));
      const otherLocation = service.createOrder(baseInput({ id: 'order-c', locationId: 'loc-2' }));

      expect(first.local_sequence).toBe(1);
      expect(second.local_sequence).toBe(2);
      expect(otherLocation.local_sequence).toBe(1);
    });
  });

  describe('getById / isSynced', () => {
    it('returns null for an unknown id', () => {
      const service = new LocalOrderService(db, logger);
      expect(service.getById('nope')).toBeNull();
    });

    it('is not synced until the outbox row is marked processed', () => {
      const service = new LocalOrderService(db, logger);
      const order = service.createOrder(baseInput({ id: 'client-order-3' }));
      expect(service.isSynced(order.id)).toBe(false);

      db.prepare(
        `UPDATE outbox SET processed_at = datetime('now') WHERE aggregate_type = 'order' AND aggregate_id = ?`,
      ).run(order.id);

      expect(service.isSynced(order.id)).toBe(true);
    });
  });
});
