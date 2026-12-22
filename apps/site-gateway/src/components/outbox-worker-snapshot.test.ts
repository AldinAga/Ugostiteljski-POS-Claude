import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { OutboxWorker } from './outbox-worker.js';
import { hasUnsyncedEvents } from './outbox-status.js';

const BUMP = 'kds.item.bumped.offline';
const URL = 'https://cloud.example/sync/events';
const ASSERTION = 'ASSERTION-eyJhbGciOiJIUzI1NiJ9.SECRET';

function makeLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;
}

function insert(
  db: Database.Database,
  id: string,
  orderId: string,
  extra: Record<string, unknown> = {}
) {
  db.prepare(
    `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload)
     VALUES (?, 'order', ?, ?, ?)`
  ).run(id, orderId, BUMP, JSON.stringify({ orderId, orderItemId: `item-${id}`, ...extra }));
}

const answering = (body: unknown) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status: 200 }));

const requests = (db: Database.Database) =>
  db.prepare('SELECT * FROM outbox_snapshot_requests ORDER BY rowid').all() as any[];

const row = (db: Database.Database, id: string) =>
  db.prepare('SELECT * FROM outbox WHERE id = ?').get(id) as any;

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
    const w = worker(
      answering({ status: 'accepted', reason: 'superseded', snapshotRequired: true }),
      { onSnapshotRequired, tenantId: 'tenant-1' }
    );
    await w.pollOnce();
    await w.replaySnapshotRequests();

    expect(onSnapshotRequired).toHaveBeenCalledTimes(1);
    expect(onSnapshotRequired).toHaveBeenCalledWith(
      expect.objectContaining({ aggregateId: 'order-1', eventId: 'a1', snapshotRequired: true })
    );
    const [req] = requests(db);
    expect(req).toMatchObject({ event_id: 'a1', order_id: 'order-1', tenant_id: 'tenant-1' });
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
    await restarted.replaySnapshotRequests();
    expect(onSnapshotRequired).toHaveBeenCalledTimes(1);
    expect(onSnapshotRequired).toHaveBeenCalledWith(
      expect.objectContaining({ aggregateId: 'order-1', eventId: 'a1' })
    );
    expect(requests(db)[0].done_at).not.toBeNull();

    // A third start finds nothing left to do.
    const third = vi.fn();
    const w3 = worker(answering({ status: 'accepted' }), { onSnapshotRequired: third });
    await w3.pollOnce();
    await w3.replaySnapshotRequests();
    expect(third).not.toHaveBeenCalled();
  });

  it('a failing hook leaves the request pending with its error (delivery stays done) and the next start retries it', async () => {
    insert(db, 'a1', 'order-1');
    const failing = vi.fn().mockRejectedValue(new Error('cloud snapshot down'));
    const w = worker(answering({ status: 'accepted', snapshotRequired: true }), {
      onSnapshotRequired: failing,
    });
    await w.pollOnce();
    await w.replaySnapshotRequests();

    expect(failing).toHaveBeenCalledTimes(1);
    expect(row(db, 'a1').processed_at).toEqual(expect.any(String));
    expect(requests(db)[0]).toMatchObject({ done_at: null, attempts: 1 });
    expect(requests(db)[0].last_error).toContain('cloud snapshot down');

    const healed = vi.fn();
    const w2 = worker(answering({ status: 'accepted' }), { onSnapshotRequired: healed });
    await w2.pollOnce();
    await w2.replaySnapshotRequests();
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
      await w.replaySnapshotRequests(); // joins the pass pollOnce started
      await w.pollOnce();
      await new Promise((resolve) => setImmediate(resolve)); // still inside the minute: no pass
      expect(flaky).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + 61_000);
      await w.pollOnce();
      await w.replaySnapshotRequests();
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

    const r = row(db, 'a1');
    expect(r.processed_at).toBeNull();
    expect(r.retry_count).toBe(1);
  });

  it('stores the request of a permanent rejection too', async () => {
    insert(db, 'a1', 'order-1');
    const onSnapshotRequired = vi.fn();
    const w = worker(
      answering({ status: 'rejected', reason: 'item_cancelled', snapshotRequired: true }),
      { onSnapshotRequired }
    );
    await w.pollOnce();
    await w.replaySnapshotRequests();
    expect(onSnapshotRequired).toHaveBeenCalledTimes(1);
    expect(requests(db)[0]).toMatchObject({ order_id: 'order-1', outcome: 'rejected' });
  });

  it('stores no request while the event is held', async () => {
    insert(db, 'a1', 'order-1');
    const w = worker(
      answering({ status: 'rejected', reason: 'licence_blocked', snapshotRequired: true }),
      { onSnapshotRequired: vi.fn() }
    );
    await w.pollOnce();
    await w.replaySnapshotRequests();
    expect(requests(db)).toHaveLength(0);
  });

  describe('finding 2: snapshotRequired is kept with a retryable rejection', () => {
    it.each(['order_not_found', 'stale_base_revision'])(
      '%s: the row stays queued AND the request is stored and handed to the hook',
      async (reason) => {
        insert(db, 'a1', 'order-1');
        const onSnapshotRequired = vi.fn();
        const w = worker(answering({ status: 'rejected', reason, snapshotRequired: true }), {
          onSnapshotRequired,
        });
        await w.pollOnce();
        await w.replaySnapshotRequests();

        const r = row(db, 'a1');
        expect(r.processed_at).toBeNull();
        expect(r.dead_lettered_at).toBeNull();
        expect(r.retry_count).toBe(1);
        expect(requests(db)).toHaveLength(1);
        expect(requests(db)[0]).toMatchObject({ event_id: 'a1', order_id: 'order-1' });
        expect(onSnapshotRequired).toHaveBeenCalledTimes(1);
      }
    );

    it('the failure record and the request are one transaction: the "rejected for now" write is rolled back when the request cannot be stored', async () => {
      insert(db, 'a1', 'order-1');
      // Every value ever written to last_error, in order. The generic failure path overwrites
      // the final value either way, so only a log of the writes shows whether the first one
      // (the failure record) was rolled back with the request that could not be stored.
      db.exec(
        `CREATE TABLE last_error_log (msg TEXT);
         CREATE TRIGGER log_last_error AFTER UPDATE OF last_error ON outbox
         BEGIN INSERT INTO last_error_log VALUES (NEW.last_error); END`
      );
      const w = worker(
        answering({ status: 'rejected', reason: 'order_not_found', snapshotRequired: true })
      );
      db.exec('DROP TABLE outbox_snapshot_requests');
      await w.pollOnce();

      const written = (db.prepare('SELECT msg FROM last_error_log').all() as Array<{ msg: string }>)
        .map((r) => r.msg)
        .join('\n');
      expect(written).not.toContain('Cloud rejected the event for now');
      expect(written).toContain('outbox_snapshot_requests'); // the real cause is what got recorded
      const r = row(db, 'a1');
      expect(r.processed_at).toBeNull();
      expect(r.retry_count).toBe(1);
    });
  });

  describe('finding 4: no bearer secret is kept in a stored request', () => {
    it('strips employeeAssertion and token-like fields from the stored copy, delivered or rejected', async () => {
      insert(db, 'a1', 'order-1', {
        employeeAssertion: ASSERTION,
        nested: { accessToken: 'TOKEN-XYZ', keep: 'yes' },
      });
      insert(db, 'a2', 'order-2', { employeeAssertion: ASSERTION });
      const fetchMock = vi.fn(async (_u: string, init: any) => {
        const id = JSON.parse(init.body).eventId;
        return new Response(
          JSON.stringify(
            id === 'a1'
              ? { status: 'accepted', snapshotRequired: true }
              : { status: 'rejected', reason: 'item_cancelled', snapshotRequired: true }
          ),
          { status: 200 }
        );
      });
      const seen: unknown[] = [];
      const w = worker(fetchMock, {
        onSnapshotRequired: (ctx: any) => void seen.push(ctx.payload),
      });
      await w.pollOnce();
      await w.replaySnapshotRequests();

      expect(requests(db)).toHaveLength(2);
      for (const text of [JSON.stringify(requests(db)), JSON.stringify(seen)]) {
        expect(text).not.toContain(ASSERTION);
        expect(text).not.toContain('TOKEN-XYZ');
      }
      expect(JSON.parse(requests(db)[0].payload)).toEqual({
        orderId: 'order-1',
        orderItemId: 'item-a1',
        nested: { keep: 'yes' },
      });
      // And the outbox rows themselves no longer hold it either.
      expect(JSON.stringify(db.prepare('SELECT payload FROM outbox').all())).not.toContain(
        ASSERTION
      );
    });
  });

  describe('finding 5: the snapshot hook never holds up delivery', () => {
    it('a hook that never returns does not stop other rows from being delivered, and the poll returns', async () => {
      insert(db, 'a1', 'order-1');
      insert(db, 'b1', 'order-2');
      const hang = vi.fn(() => new Promise<void>(() => undefined));
      const fetchMock = vi.fn(async (_u: string, init: any) => {
        const id = JSON.parse(init.body).eventId;
        return new Response(
          JSON.stringify(
            id === 'a1' ? { status: 'accepted', snapshotRequired: true } : { status: 'accepted' }
          ),
          { status: 200 }
        );
      });
      const w = worker(fetchMock, { onSnapshotRequired: hang, snapshotHookTimeoutMs: 60_000 });
      await w.pollOnce(); // returns although the hook is still hanging
      expect(row(db, 'a1').processed_at).not.toBeNull();
      expect(row(db, 'b1').processed_at).not.toBeNull();
      expect(hang).toHaveBeenCalledTimes(1);

      // New rows keep flowing while the first pass is still waiting on the hook.
      insert(db, 'c1', 'order-3');
      await w.pollOnce();
      expect(row(db, 'c1').processed_at).not.toBeNull();
    });

    it('a hook that outlives the timeout marks the request failed and pending, not done', async () => {
      insert(db, 'a1', 'order-1');
      const hang = vi.fn(() => new Promise<void>(() => undefined));
      const w = worker(answering({ status: 'accepted', snapshotRequired: true }), {
        onSnapshotRequired: hang,
        snapshotHookTimeoutMs: 30,
      });
      await w.pollOnce();
      await w.replaySnapshotRequests();

      expect(requests(db)[0]).toMatchObject({ done_at: null, attempts: 1 });
      expect(requests(db)[0].last_error).toContain('timed out');
      expect(row(db, 'a1').processed_at).not.toBeNull();
    });

    it('runs at most snapshotReplayPerPass requests per pass, fewest failed attempts first', async () => {
      for (let i = 0; i < 5; i++) insert(db, `a${i}`, `order-${i}`);
      const called: string[] = [];
      const hook = vi.fn((ctx: any) => {
        called.push(ctx.eventId);
        if (ctx.eventId === 'a0') throw new Error('always fails');
      });
      const w = worker(answering({ status: 'accepted', snapshotRequired: true }), {
        onSnapshotRequired: hook,
        snapshotReplayPerPass: 2,
      });
      // No hook during delivery: store all five without running anything yet.
      const storing = worker(answering({ status: 'accepted', snapshotRequired: true }));
      await storing.pollOnce();
      expect(requests(db)).toHaveLength(5);

      await w.replaySnapshotRequests();
      expect(called).toEqual(['a0', 'a1']); // bounded to 2; a0 failed, a1 done
      called.length = 0;
      // The failing request has an attempt on it, so the next pass reaches the others first.
      await w.replaySnapshotRequests();
      expect(called).toEqual(['a2', 'a3']);
    });
  });

  describe('finding 7a: a requeued row gets a fresh request', () => {
    it('a done request becomes pending again when the same event is answered with snapshotRequired again', async () => {
      insert(db, 'a1', 'order-1');
      const onSnapshotRequired = vi.fn();
      const w = worker(
        answering({ status: 'rejected', reason: 'item_cancelled', snapshotRequired: true }),
        { onSnapshotRequired }
      );
      await w.pollOnce();
      await w.replaySnapshotRequests();
      expect(requests(db)[0].done_at).not.toBeNull();
      expect(onSnapshotRequired).toHaveBeenCalledTimes(1);

      // The operator requeues the dead-lettered row; the cloud asks for a snapshot again.
      db.prepare(
        'UPDATE outbox SET dead_lettered_at = NULL, rejection_count = 0, next_attempt_at = NULL WHERE id = ?'
      ).run('a1');
      const requeued = worker(
        answering({ status: 'rejected', reason: 'item_cancelled', snapshotRequired: true })
      ); // no hook: nothing runs until the replay below
      await requeued.pollOnce();
      expect(requests(db)).toHaveLength(1);
      expect(requests(db)[0]).toMatchObject({ done_at: null, attempts: 0 });
      await w.replaySnapshotRequests();
      expect(onSnapshotRequired).toHaveBeenCalledTimes(2);
      expect(requests(db)[0].done_at).not.toBeNull();
    });
  });

  describe('a request re-armed while its hook runs', () => {
    it('stays pending: done_at is set only for the request the run actually read', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        insert(db, 'a1', 'order-1');
        const asksAgain = () =>
          answering({ status: 'rejected', reason: 'item_cancelled', snapshotRequired: true });
        const storing = worker(asksAgain()); // no hook: only stores the request
        await storing.pollOnce();
        const first = requests(db)[0];
        expect(first.done_at).toBeNull();

        let calls = 0;
        const onSnapshotRequired = vi.fn(async () => {
          if (++calls > 1) return;
          // While the hook runs, the operator requeues the row and the cloud asks again.
          db.prepare(
            'UPDATE outbox SET dead_lettered_at = NULL, rejection_count = 0, next_attempt_at = NULL WHERE id = ?'
          ).run('a1');
          vi.setSystemTime(Date.now() + 5000);
          await storing.pollOnce();
        });
        const w = worker(vi.fn(), { onSnapshotRequired });
        await w.replaySnapshotRequests();

        const [rearmed] = requests(db);
        expect(rearmed.requested_at).not.toBe(first.requested_at); // really a new request
        expect(rearmed.done_at).toBeNull();
        expect(hasUnsyncedEvents(db)).toBe(true);

        await w.replaySnapshotRequests();
        expect(calls).toBe(2); // the new request ran on its own
        expect(requests(db)[0].done_at).not.toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it('a failure of the old run does not touch the re-armed request either', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        insert(db, 'a1', 'order-1');
        const asksAgain = () =>
          answering({ status: 'rejected', reason: 'item_cancelled', snapshotRequired: true });
        const storing = worker(asksAgain());
        await storing.pollOnce();

        const onSnapshotRequired = vi.fn(async () => {
          db.prepare(
            'UPDATE outbox SET dead_lettered_at = NULL, rejection_count = 0, next_attempt_at = NULL WHERE id = ?'
          ).run('a1');
          vi.setSystemTime(Date.now() + 5000);
          await storing.pollOnce();
          throw new Error('late failure of the old run');
        });
        await worker(vi.fn(), { onSnapshotRequired }).replaySnapshotRequests();

        expect(requests(db)[0]).toMatchObject({ done_at: null, attempts: 0, last_error: null });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('finding 7e: tenant column and hasUnsyncedEvents', () => {
    it('adds tenant_id (and the other later columns) to a table an earlier build created', () => {
      db.exec(
        `CREATE TABLE outbox_snapshot_requests (
           event_id TEXT PRIMARY KEY, order_id TEXT NOT NULL, event_type TEXT NOT NULL,
           aggregate_type TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL,
           reason TEXT, outcome TEXT NOT NULL, requested_at TEXT NOT NULL, done_at TEXT)`
      );
      db.prepare(
        `INSERT INTO outbox_snapshot_requests
           (event_id, order_id, event_type, aggregate_type, payload, status, outcome, requested_at)
         VALUES ('old', 'o', 't', 'order', '{}', 'accepted', 'delivered', 'x')`
      ).run();
      worker(vi.fn()); // constructing twice is idempotent too
      worker(vi.fn());
      const cols = (
        db.prepare('PRAGMA table_info(outbox_snapshot_requests)').all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(cols).toEqual(expect.arrayContaining(['tenant_id', 'attempts', 'last_error']));
      expect(requests(db)[0]).toMatchObject({ event_id: 'old', attempts: 0, tenant_id: null });
    });

    it('hasUnsyncedEvents is true while a snapshot request is undone, though every outbox row is delivered', async () => {
      insert(db, 'a1', 'order-1');
      await worker(answering({ status: 'accepted', snapshotRequired: true })).pollOnce();
      expect(
        db.prepare('SELECT COUNT(*) AS c FROM outbox WHERE processed_at IS NULL').get()
      ).toEqual({ c: 0 });
      expect(hasUnsyncedEvents(db)).toBe(true);

      db.prepare('UPDATE outbox_snapshot_requests SET done_at = ?').run('2026-12-22T00:00:00Z');
      expect(hasUnsyncedEvents(db)).toBe(false);
    });

    it('hasUnsyncedEvents works on a database the worker never opened (no table)', () => {
      expect(hasUnsyncedEvents(db)).toBe(false);
    });
  });
});
