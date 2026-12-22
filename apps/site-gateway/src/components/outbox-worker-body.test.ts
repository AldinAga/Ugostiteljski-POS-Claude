import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { OutboxWorker } from './outbox-worker.js';

const KDS = 'kds.item.bumped.offline';
const URL = 'https://cloud.example/sync/events';

function makeLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;
}

function insert(
  db: Database.Database,
  id: string,
  aggregateId: string,
  eventType = KDS,
  payload: Record<string, unknown> = { orderId: aggregateId }
) {
  db.prepare(
    `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload)
     VALUES (?, 'order', ?, ?, ?)`
  ).run(id, aggregateId, eventType, JSON.stringify(payload));
}

function answer(body: unknown) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 200 });
}

function row(db: Database.Database, id: string) {
  return db.prepare('SELECT * FROM outbox WHERE id = ?').get(id) as any;
}

/** Answers per event id; every call is recorded so ordering/resending can be asserted. */
function cloud(answers: Record<string, () => Response>) {
  return vi.fn(async (_url: string, init: any) => {
    const id = JSON.parse(init.body).eventId as string;
    return (answers[id] ?? (() => answer({ status: 'accepted' })))();
  });
}

const sentIds = (fetchMock: ReturnType<typeof vi.fn>) =>
  fetchMock.mock.calls.map((c) => JSON.parse(c[1].body).eventId);

describe('OutboxWorker body contract (KDS offline sync)', () => {
  let db: Database.Database;
  let logger: ReturnType<typeof makeLogger>;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    logger = makeLogger();
  });
  afterEach(() => db.close());

  const worker = (fetchMock: any, extra: Record<string, unknown> = {}) =>
    new OutboxWorker(db, logger, { syncEndpointUrl: URL, random: () => 0, ...extra }, fetchMock);

  it.each([
    [
      'rejected + licence_blocked (the contract form)',
      { status: 'rejected', reason: 'licence_blocked' },
    ],
    ['status licence', { status: 'licence' }],
  ])(
    'holds a licence answer (%s): stays queued, others proceed, same aggregate waits, resent later',
    async (_n, body) => {
      insert(db, 'a1', 'order-1');
      insert(db, 'a2', 'order-1'); // behind a1 on the same aggregate
      insert(db, 'b1', 'order-2'); // other aggregate
      let licenceOk = false;
      const fetchMock = cloud({
        a1: () => (licenceOk ? answer({ status: 'accepted' }) : answer(body)),
      });
      const w = worker(fetchMock, { licenceHoldMs: 60000 });

      await w.pollOnce();

      expect(sentIds(fetchMock)).toEqual(['a1', 'b1']); // a2 never sent while a1 is held
      const held = row(db, 'a1');
      expect(held.processed_at).toBeNull();
      expect(held.dead_lettered_at).toBeNull();
      expect(held.last_error).toContain('Held');
      expect(held.last_error).toContain('licence');
      expect(new Date(held.next_attempt_at).getTime()).toBeGreaterThan(Date.now());
      expect(row(db, 'a2').processed_at).toBeNull();
      expect(row(db, 'b1').processed_at).not.toBeNull();

      // Licence renewed and the hold window passed: a1 goes out again, then a2 behind it.
      licenceOk = true;
      db.prepare(
        "UPDATE outbox SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = 'a1'"
      ).run();
      await w.pollOnce();

      expect(sentIds(fetchMock).slice(2)).toEqual(['a1', 'a2']);
      expect(row(db, 'a1').processed_at).not.toBeNull();
      expect(row(db, 'a1').last_error).toBeNull();
      expect(row(db, 'a2').processed_at).not.toBeNull();
    }
  );

  it('keeps sending the unchanged event id as the idempotency key on every retry of a held row', async () => {
    insert(db, 'a1', 'order-1');
    const fetchMock = cloud({
      a1: () => answer({ status: 'rejected', reason: 'licence_blocked' }),
    });
    const w = worker(fetchMock);
    await w.pollOnce();
    db.prepare(
      "UPDATE outbox SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = 'a1'"
    ).run();
    await w.pollOnce();

    const keys = fetchMock.mock.calls.map((c) => (c[1] as any).headers['X-Idempotency-Key']);
    expect(keys).toEqual(['a1', 'a1']);
  });

  it('makes a rejected answer terminal with its reason; the row is kept, not resent, and does not block followers', async () => {
    insert(db, 'a1', 'order-1');
    insert(db, 'a2', 'order-1');
    const fetchMock = cloud({ a1: () => answer({ status: 'rejected', reason: 'item_cancelled' }) });
    const onSyncAnswer = vi.fn();
    const w = worker(fetchMock, { onSyncAnswer });

    await w.pollOnce();
    await w.pollOnce();

    const r = row(db, 'a1');
    expect(r).toBeDefined();
    expect(r.processed_at).toBeNull(); // not claimed as delivered
    expect(r.dead_lettered_at).not.toBeNull();
    expect(r.last_error).toContain('item_cancelled');
    expect(sentIds(fetchMock)).toEqual(['a1', 'a2']); // a1 sent once only
    expect(row(db, 'a2').processed_at).not.toBeNull();
    expect(onSyncAnswer).toHaveBeenCalledWith(
      expect.objectContaining({ eventId: 'a1', outcome: 'rejected', reason: 'item_cancelled' })
    );
  });

  it.each(['accepted', 'duplicate', 'already_applied', 'ignored'])(
    'counts %s as delivered (processed_at set, row kept)',
    async (status) => {
      insert(db, 'a1', 'order-1');
      const w = worker(cloud({ a1: () => answer({ status, eventId: 'a1' }) }));
      await w.pollOnce();
      expect(row(db, 'a1').processed_at).not.toBeNull();
      expect(row(db, 'a1').dead_lettered_at).toBeNull();
    }
  );

  it.each([
    ['unknown status', JSON.stringify({ status: 'mystery', reason: 'x' })],
    ['empty body', ''],
    ['non-JSON body', '<html>proxy</html>'],
    ['JSON without status', JSON.stringify({ ok: true })],
  ])(
    'treats a 200 with %s as a failure: row kept, undelivered, body in last_error',
    async (_n, text) => {
      insert(db, 'a1', 'order-1');
      const fetchMock = cloud({ a1: () => answer(text) });
      await worker(fetchMock).pollOnce();

      const r = row(db, 'a1');
      expect(r.processed_at).toBeNull();
      expect(r.dead_lettered_at).toBeNull();
      expect(r.retry_count).toBe(1);
      expect(r.last_error).toContain('without a recognised sync status');
      expect(r.last_error).toContain(text.slice(0, 20));
      expect(new Date(r.next_attempt_at).getTime()).toBeGreaterThan(Date.now());
    }
  );

  it('bounds the body kept in last_error', async () => {
    insert(db, 'a1', 'order-1');
    const long = JSON.stringify({ status: 'mystery', note: 'x'.repeat(5000) });
    await worker(cloud({ a1: () => answer(long) })).pollOnce();
    expect(row(db, 'a1').last_error.length).toBeLessThan(400);
  });

  it('calls the snapshot hook once per answer that asks for it, with the order id', async () => {
    insert(db, 'a1', 'order-1');
    insert(db, 'b1', 'order-2');
    const onSnapshotRequired = vi.fn();
    const fetchMock = cloud({
      a1: () => answer({ status: 'accepted', reason: 'superseded', snapshotRequired: true }),
      b1: () => answer({ status: 'accepted', snapshotRequired: false }),
    });
    const w = worker(fetchMock, { onSnapshotRequired });
    await w.pollOnce();
    await w.pollOnce();

    expect(onSnapshotRequired).toHaveBeenCalledTimes(1);
    expect(onSnapshotRequired).toHaveBeenCalledWith(
      expect.objectContaining({ aggregateId: 'order-1', eventId: 'a1' })
    );
  });

  it('does not ask for a snapshot while the event is held, and a throwing hook never undoes delivery', async () => {
    insert(db, 'a1', 'order-1');
    insert(db, 'b1', 'order-2');
    const onSnapshotRequired = vi.fn().mockRejectedValue(new Error('hook down'));
    const fetchMock = cloud({
      a1: () => answer({ status: 'rejected', reason: 'licence_blocked', snapshotRequired: true }),
      b1: () => answer({ status: 'accepted', snapshotRequired: true }),
    });
    await worker(fetchMock, { onSnapshotRequired }).pollOnce();

    expect(onSnapshotRequired).toHaveBeenCalledTimes(1); // b1 only
    expect(row(db, 'b1').processed_at).not.toBeNull();
    expect(logger.error).toHaveBeenCalled();
  });

  it("keeps today's behaviour for events outside the contract: empty or odd 200 bodies are delivered", async () => {
    insert(db, 'n1', 'order-1', 'order.created.offline');
    insert(db, 'n2', 'order-2', 'order.item_added.offline');
    insert(db, 'n3', 'order-3', 'order.sent_to_kitchen.offline');
    const fetchMock = cloud({
      n1: () => answer(''),
      n2: () => answer('not json'),
      n3: () => answer({ status: 'rejected', reason: 'whatever' }), // body is not read for them
    });
    await worker(fetchMock).pollOnce();

    for (const id of ['n1', 'n2', 'n3']) expect(row(db, id).processed_at).not.toBeNull();
  });

  it('applies the body contract to other event types when the caller opts them in', async () => {
    insert(db, 'x1', 'order-1', 'custom.event');
    const fetchMock = cloud({ x1: () => answer('') });
    await worker(fetchMock, { bodyContractEventTypes: ['custom.event'] }).pollOnce();
    expect(row(db, 'x1').processed_at).toBeNull();
  });
});
