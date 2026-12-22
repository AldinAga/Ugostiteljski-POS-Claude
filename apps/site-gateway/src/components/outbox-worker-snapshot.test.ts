import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { OutboxWorker } from './outbox-worker.js';

const BUMP = 'kds.item.bumped.offline';
const URL = 'https://cloud.example/sync/events';

function makeLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;
}

function insert(db: Database.Database, id: string, orderId: string) {
  db.prepare(
    `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload)
     VALUES (?, 'order', ?, ?, ?)`
  ).run(id, orderId, BUMP, JSON.stringify({ orderId, orderItemId: `item-${id}` }));
}

const answering = (body: unknown) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }));

const requests = (db: Database.Database) =>
  db.prepare('SELECT * FROM outbox_snapshot_requests ORDER BY rowid').all() as any[];

describe('OutboxWorker snapshot requests are persisted, not just called', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
  });
  afterEach(() => db.close());

  const worker = (fetchMock: any, extra: Record<string, unknown> = {}) =>
    new OutboxWorker(
      db,
      makeLogger(),
      { syncEndpointUrl: URL, random: () => 0, ...extra },
      fetchMock
    );

  it('stores the request with the settled row and marks it done after the hook returns', async () => {
    insert(db, 'a1', 'order-1');
    const onSnapshotRequired = vi.fn();
    await worker(answering({ status: 'accepted', reason: 'superseded', snapshotRequired: true }), {
      onSnapshotRequired,
    }).pollOnce();

    expect(onSnapshotRequired).toHaveBeenCalledTimes(1);
    expect(onSnapshotRequired).toHaveBeenCalledWith(
      expect.objectContaining({ aggregateId: 'order-1', eventId: 'a1', snapshotRequired: true })
    );
    const [req] = requests(db);
    expect(req).toMatchObject({ event_id: 'a1', order_id: 'order-1' });
    expect(req.done_at).not.toBeNull();
  });

  it('a crash after processed_at but before the hook leaves a request that the next start replays', async () => {
    insert(db, 'a1', 'order-1');
    // Worker 1 settles the row but never reaches a hook (no hook configured = the same
    // observable state as a process that died between processed_at and the hook).
    await worker(answering({ status: 'accepted', snapshotRequired: true })).pollOnce();
    expect(db.prepare("SELECT processed_at FROM outbox WHERE id = 'a1'").get()).toMatchObject({
      processed_at: expect.any(String),
    });
    expect(requests(db)).toHaveLength(1);
    expect(requests(db)[0].done_at).toBeNull();

    const onSnapshotRequired = vi.fn();
    const restarted = worker(answering({ status: 'accepted' }), { onSnapshotRequired });
    await restarted.pollOnce();
    expect(onSnapshotRequired).toHaveBeenCalledTimes(1);
    expect(onSnapshotRequired).toHaveBeenCalledWith(
      expect.objectContaining({ aggregateId: 'order-1', eventId: 'a1' })
    );
    expect(requests(db)[0].done_at).not.toBeNull();

    // A third start finds nothing left to do.
    const third = vi.fn();
    await worker(answering({ status: 'accepted' }), { onSnapshotRequired: third }).pollOnce();
    expect(third).not.toHaveBeenCalled();
  });

  it('a failing hook leaves the request pending (delivery stays done) and the next start retries it', async () => {
    insert(db, 'a1', 'order-1');
    const failing = vi.fn().mockRejectedValue(new Error('cloud snapshot down'));
    await worker(answering({ status: 'accepted', snapshotRequired: true }), {
      onSnapshotRequired: failing,
    }).pollOnce();

    expect(failing).toHaveBeenCalledTimes(1);
    expect(db.prepare("SELECT processed_at FROM outbox WHERE id = 'a1'").get()).toMatchObject({
      processed_at: expect.any(String),
    });
    expect(requests(db)[0].done_at).toBeNull();

    const healed = vi.fn();
    await worker(answering({ status: 'accepted' }), { onSnapshotRequired: healed }).pollOnce();
    expect(healed).toHaveBeenCalledTimes(1);
    expect(requests(db)[0].done_at).not.toBeNull();
  });

  it('keeps retrying a failing hook on later polls of the same worker, once a minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      insert(db, 'a1', 'order-1');
      const flaky = vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue(undefined);
      const w = worker(answering({ status: 'accepted', snapshotRequired: true }), {
        onSnapshotRequired: flaky,
      });
      await w.pollOnce();
      await w.pollOnce(); // still inside the minute: not retried
      expect(flaky).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + 61_000);
      await w.pollOnce();
      expect(flaky).toHaveBeenCalledTimes(2);
      expect(requests(db)[0].done_at).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not mark the row delivered when the request cannot be stored (same transaction)', async () => {
    insert(db, 'a1', 'order-1');
    const w = worker(answering({ status: 'accepted', snapshotRequired: true }));
    db.exec('DROP TABLE outbox_snapshot_requests');
    await w.pollOnce();

    const r = db
      .prepare("SELECT processed_at, retry_count FROM outbox WHERE id = 'a1'")
      .get() as any;
    expect(r.processed_at).toBeNull();
    expect(r.retry_count).toBe(1);
  });

  it('stores the request of a permanent rejection too', async () => {
    insert(db, 'a1', 'order-1');
    const onSnapshotRequired = vi.fn();
    await worker(
      answering({ status: 'rejected', reason: 'item_cancelled', snapshotRequired: true }),
      { onSnapshotRequired }
    ).pollOnce();
    expect(onSnapshotRequired).toHaveBeenCalledTimes(1);
    expect(requests(db)[0]).toMatchObject({ order_id: 'order-1', outcome: 'rejected' });
  });

  it('stores no request while the event is held', async () => {
    insert(db, 'a1', 'order-1');
    await worker(
      answering({ status: 'rejected', reason: 'licence_blocked', snapshotRequired: true }),
      { onSnapshotRequired: vi.fn() }
    ).pollOnce();
    expect(requests(db)).toHaveLength(0);
  });
});
