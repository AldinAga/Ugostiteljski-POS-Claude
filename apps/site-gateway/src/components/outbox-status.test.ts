import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import {
  getOutboxStatus,
  listFailedOutbox,
  listHeldOutbox,
  listPendingSnapshotRequests,
  listStuckOutboxHeads,
} from './outbox-status.js';

const BUMP = 'kds.item.bumped.offline';
const STATUS = 'order.status_changed.offline';
const PAYMENT = 'order.payment_recorded.offline';
const VOID = 'order.item_voided.offline';
const HELD = 'Held: the cloud refused while the licence is not valid; will be sent again';

interface Seed {
  type?: string;
  payload?: Record<string, unknown>;
  retry?: number;
  error?: string | null;
  deadLettered?: boolean;
  attempted?: boolean;
}

describe('outbox status with the KDS lane', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
  });
  afterEach(() => db.close());

  function add(id: string, aggregateId: string, seed: Seed = {}) {
    db.prepare(
      `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload,
                           retry_count, last_error, dead_lettered_at, last_attempt_at)
       VALUES (?, 'order', ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      aggregateId,
      seed.type ?? PAYMENT,
      JSON.stringify(seed.payload ?? { orderId: aggregateId }),
      seed.retry ?? 0,
      seed.error ?? null,
      seed.deadLettered ? '2026-12-22T08:00:00.000Z' : null,
      seed.attempted === false ? null : '2026-12-22T08:00:00.000Z'
    );
  }

  it('a held bump is not stuck however old, and it does not make the payment behind it a follower', () => {
    add('b1', 'o1', { type: BUMP, payload: { orderItemId: 'i1' }, error: HELD, retry: 20 });
    add('p1', 'o1', { retry: 12, error: 'Cloud sync endpoint returned 500: x' });
    add('p2', 'o1'); // waits for p1 (plain FIFO), not for the held bump
    add('b2', 'o1', { type: BUMP, payload: { orderItemId: 'i2' } }); // waits for p1: order lands first

    const stuck = listStuckOutboxHeads(db);
    expect(stuck.map((s) => s.id)).toEqual(['p1']); // b1 is held, never stuck
    expect(stuck[0].blockedCount).toBe(2); // p2 and b2; b1 is earlier and does not count
    expect(getOutboxStatus(db)).toMatchObject({ pending: 4, held: 1, stuck: 1, failed: 0 });
  });

  it('a stuck KDS head counts only its own lane followers: not other items, payments or voids', () => {
    add('b1', 'o1', {
      type: BUMP,
      payload: { orderItemId: 'i1' },
      retry: 10,
      error: 'Cloud sync endpoint returned 500: x',
    });
    add('b2', 'o1', { type: BUMP, payload: { orderItemId: 'i1' } }); // same item: blocked
    add('b3', 'o1', { type: BUMP, payload: { orderItemId: 'i2' } }); // other item: free
    add('s1', 'o1', { type: STATUS, payload: { toStatus: 'ready' } }); // order-level: blocked
    add('v1', 'o1', { type: VOID, payload: { clientItemId: 'i1' } }); // non-KDS: not in the lane
    add('p1', 'o1'); // payment: free of the KDS lane (it waits for v1 by plain FIFO)

    const stuck = listStuckOutboxHeads(db);
    expect(stuck.map((s) => s.id)).toEqual(['b1']);
    expect(stuck[0].blockedCount).toBe(2); // b2 and s1 only
  });

  it('a quarantined row is failed AND quarantined, is flagged in the list, and releases its followers', () => {
    add('b1', 'o1', {
      type: BUMP,
      payload: { orderItemId: 'i1' },
      deadLettered: true,
      error: 'Quarantine: Unknown status from the cloud after 10 answers: {"status":"x"}',
    });
    add('b2', 'o1', { type: BUMP, payload: { orderItemId: 'i1' }, retry: 10, error: 'boom' });

    const s = getOutboxStatus(db);
    expect(s).toMatchObject({ pending: 2, failed: 1, quarantined: 1, held: 0, stuck: 1 });
    expect(listFailedOutbox(db)).toEqual([
      expect.objectContaining({ id: 'b1', quarantined: true }),
    ]);
    expect(listStuckOutboxHeads(db).map((h) => h.id)).toEqual(['b2']); // b1 does not block it
  });

  it('a plain dead letter is failed but not quarantined', () => {
    add('d1', 'o1', { deadLettered: true, error: 'Rejected by the cloud: item_cancelled' });
    expect(getOutboxStatus(db)).toMatchObject({ failed: 1, quarantined: 0 });
    expect(listFailedOutbox(db)[0].quarantined).toBe(false);
  });

  it('held rows are listed without their payload, held rows are not counted as retrying', () => {
    add('b1', 'o1', {
      type: BUMP,
      payload: { orderItemId: 'i1', secret: 'x' },
      error: HELD,
      retry: 9,
    });
    add('p1', 'o1', { retry: 6, error: 'Cloud sync endpoint returned 500: x' });

    const held = listHeldOutbox(db);
    expect(held.map((h) => h.id)).toEqual(['b1']);
    expect(held[0]).not.toHaveProperty('payload');
    expect(held[0].lastError).toMatch(/^Held: /);
    expect(getOutboxStatus(db)).toMatchObject({ held: 1, retrying: 1 });
  });

  it('delivered and dead-lettered rows are not listed as held', () => {
    add('b1', 'o1', {
      type: BUMP,
      payload: { orderItemId: 'i1' },
      error: HELD,
      deadLettered: true,
    });
    add('b2', 'o1', { type: BUMP, payload: { orderItemId: 'i2' }, error: HELD });
    db.prepare("UPDATE outbox SET processed_at = '2026-12-22T09:00:00.000Z' WHERE id = 'b2'").run();
    expect(listHeldOutbox(db)).toEqual([]);
    expect(getOutboxStatus(db).held).toBe(0);
  });

  describe('pending snapshot requests', () => {
    const seed = (id: string, order: string, doneAt: string | null, at = '2026-12-22T08:00:00Z') =>
      db
        .prepare(
          `INSERT INTO outbox_snapshot_requests
             (event_id, order_id, event_type, aggregate_type, payload, status, outcome,
              requested_at, done_at)
           VALUES (?, ?, ?, 'order', '{"secret":"x"}', 'accepted', 'delivered', ?, ?)`
        )
        .run(id, order, BUMP, at, doneAt);

    it('is empty (not an error) on a database the worker never opened', () => {
      expect(listPendingSnapshotRequests(db)).toEqual({ count: 0, requests: [] });
    });

    it('lists only undone requests, oldest first, with the real count beyond the limit and no payload', () => {
      db.exec(
        `CREATE TABLE outbox_snapshot_requests (
           event_id TEXT PRIMARY KEY, order_id TEXT NOT NULL, event_type TEXT NOT NULL,
           aggregate_type TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL,
           reason TEXT, outcome TEXT NOT NULL, requested_at TEXT NOT NULL, done_at TEXT,
           tenant_id TEXT, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT)`
      );
      seed('r2', 'order-2', null, '2026-12-22T09:00:00Z');
      seed('r1', 'order-1', null, '2026-12-22T08:00:00Z');
      seed('r3', 'order-3', null, '2026-12-22T10:00:00Z');
      seed('done', 'order-done', '2026-12-22T11:00:00Z');

      const all = listPendingSnapshotRequests(db);
      expect(all.count).toBe(3);
      expect(all.requests.map((r) => r.orderId)).toEqual(['order-1', 'order-2', 'order-3']);
      expect(JSON.stringify(all)).not.toContain('secret');

      const capped = listPendingSnapshotRequests(db, 2);
      expect(capped.count).toBe(3);
      expect(capped.requests).toHaveLength(2);
    });
  });
});
