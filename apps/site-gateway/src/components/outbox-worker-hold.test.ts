import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { OutboxWorker } from './outbox-worker.js';
import { getOutboxStatus, listFailedOutbox, listStuckOutboxHeads } from './outbox-status.js';

const BUMP = 'kds.item.bumped.offline';
const STATUS = 'order.status_changed.offline';
const PAYMENT = 'order.payment_recorded.offline';
const URL = 'https://cloud.example/sync/events';
const PAST = '2000-01-01T00:00:00.000Z';

function makeLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;
}

function insert(
  db: Database.Database,
  id: string,
  aggregateId: string,
  eventType = BUMP,
  payload: Record<string, unknown> = { orderId: aggregateId, orderItemId: `item-of-${id}` }
) {
  db.prepare(
    `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload)
     VALUES (?, 'order', ?, ?, ?)`
  ).run(id, aggregateId, eventType, JSON.stringify(payload));
}

const ok200 = (body: unknown) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 200 });
const http = (status: number, body: unknown) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

function row(db: Database.Database, id: string) {
  return db.prepare('SELECT * FROM outbox WHERE id = ?').get(id) as any;
}

function cloud(answers: Record<string, () => Response>) {
  return vi.fn(async (_url: string, init: any) => {
    const id = JSON.parse(init.body).eventId as string;
    return (answers[id] ?? (() => ok200({ status: 'accepted' })))();
  });
}

const sentIds = (m: ReturnType<typeof vi.fn>) =>
  m.mock.calls.map((c) => JSON.parse(c[1].body).eventId);

const makeDue = (db: Database.Database, id: string) =>
  db.prepare('UPDATE outbox SET next_attempt_at = ? WHERE id = ?').run(PAST, id);

describe('OutboxWorker KDS licence hold, lanes and quarantine', () => {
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

  describe('finding 1: HTTP 402 / 423 and licence reasons in a 200 are HOLD, never a rejection', () => {
    const holdCases: Array<[string, () => Response]> = [
      [
        '402 old shape subscription_expired',
        () =>
          http(402, {
            statusCode: 402,
            message: 'Licenca je istekla',
            code: 'subscription_expired',
          }),
      ],
      [
        '402 old shape no_entitlement',
        () => http(402, { statusCode: 402, message: 'Nema licence', code: 'no_entitlement' }),
      ],
      [
        '402 old shape licence_blocked',
        () => http(402, { statusCode: 402, message: 'x', code: 'licence_blocked' }),
      ],
      [
        '402 new shape (#341) code + reason',
        () => http(402, { code: 'licence_blocked', reason: 'subscription_expired' }),
      ],
      ['423 with an envelope', () => http(423, { statusCode: 423, message: 'Locked' })],
      ['423 with an empty body', () => http(423, '')],
      [
        '200 reason subscription_expired',
        () => ok200({ status: 'rejected', reason: 'subscription_expired' }),
      ],
      ['200 reason no_entitlement', () => ok200({ status: 'rejected', reason: 'no_entitlement' })],
      [
        '200 reason licence_blocked',
        () => ok200({ status: 'rejected', reason: 'licence_blocked' }),
      ],
    ];

    it.each(holdCases)('%s: three rounds leave the row queued and uncounted', async (_n, make) => {
      insert(db, 'a1', 'order-1');
      const fetchMock = cloud({ a1: make });
      const w = worker(fetchMock);
      for (let i = 0; i < 3; i++) {
        await w.pollOnce();
        makeDue(db, 'a1');
      }
      const r = row(db, 'a1');
      expect(sentIds(fetchMock)).toEqual(['a1', 'a1', 'a1']);
      expect(r.processed_at).toBeNull();
      expect(r.dead_lettered_at).toBeNull();
      expect(r.rejection_count).toBe(0);
      expect(r.retry_count).toBe(0);
      expect(r.last_error).toMatch(/^Held: /);
    });

    it("a 402 with some other code keeps today's rejection path (dead letter after 3)", async () => {
      insert(db, 'a1', 'order-1');
      const fetchMock = cloud({
        a1: () => http(402, { statusCode: 402, message: 'Payment required', code: 'other' }),
      });
      const w = worker(fetchMock);
      for (let i = 0; i < 3; i++) {
        await w.pollOnce();
        makeDue(db, 'a1');
      }
      expect(row(db, 'a1').dead_lettered_at).not.toBeNull();
    });

    it("a non-KDS event keeps today's behaviour on a 402 licence envelope", async () => {
      insert(db, 'p1', 'order-1', PAYMENT, { orderId: 'order-1' });
      const fetchMock = cloud({
        p1: () =>
          http(402, {
            statusCode: 402,
            message: 'Licenca je istekla',
            code: 'subscription_expired',
          }),
      });
      const w = worker(fetchMock);
      for (let i = 0; i < 3; i++) {
        await w.pollOnce();
        makeDue(db, 'p1');
      }
      expect(row(db, 'p1').dead_lettered_at).not.toBeNull();
    });
  });

  describe('finding 2: the KDS lane is separate from payments of the same order', () => {
    const expired = () =>
      http(402, { statusCode: 402, message: 'x', code: 'subscription_expired' });

    it('a held bump does not block a payment of the same order', async () => {
      insert(db, 'bump', 'order-1');
      insert(db, 'pay', 'order-1', PAYMENT, { orderId: 'order-1' });
      const fetchMock = cloud({ bump: expired });
      await worker(fetchMock).pollOnce();

      expect(sentIds(fetchMock)).toEqual(['bump', 'pay']);
      expect(row(db, 'pay').processed_at).not.toBeNull();
      expect(row(db, 'bump').processed_at).toBeNull();
    });

    it('two bumps of the same item: the second waits for the first', async () => {
      insert(db, 'b1', 'order-1', BUMP, { orderId: 'order-1', orderItemId: 'i1' });
      insert(db, 'b2', 'order-1', BUMP, { orderId: 'order-1', orderItemId: 'i1' });
      const fetchMock = cloud({ b1: expired });
      await worker(fetchMock).pollOnce();
      expect(sentIds(fetchMock)).toEqual(['b1']);
    });

    it('a bump of a different item of the same order is not blocked by a held item', async () => {
      insert(db, 'b1', 'order-1', BUMP, { orderId: 'order-1', orderItemId: 'i1' });
      insert(db, 'b2', 'order-1', BUMP, { orderId: 'order-1', orderItemId: 'i2' });
      const fetchMock = cloud({ b1: expired });
      await worker(fetchMock).pollOnce();
      expect(sentIds(fetchMock)).toEqual(['b1', 'b2']);
      expect(row(db, 'b2').processed_at).not.toBeNull();
    });

    it('an order-level status change orders against every bump of the order', async () => {
      insert(db, 'b1', 'order-1', BUMP, { orderId: 'order-1', orderItemId: 'i1' });
      insert(db, 's1', 'order-1', STATUS, { orderId: 'order-1', toStatus: 'ready' });
      insert(db, 'b2', 'order-1', BUMP, { orderId: 'order-1', orderItemId: 'i2' });
      const fetchMock = cloud({ b1: expired });
      await worker(fetchMock).pollOnce();
      expect(sentIds(fetchMock)).toEqual(['b1']);
    });

    it('a bump still waits for an earlier non-KDS row of its order (the order must land first)', async () => {
      insert(db, 'c1', 'order-1', 'order.item_added.offline', {
        orderId: 'order-1',
        orderItemId: 'another-item',
      });
      insert(db, 'b1', 'order-1');
      const fetchMock = cloud({ c1: () => http(500, 'boom') });
      await worker(fetchMock).pollOnce();
      expect(sentIds(fetchMock)).toEqual(['c1']);
    });

    it('a bump with an unreadable payload dead-letters without breaking the send query, and a payment of the order still goes', async () => {
      insert(db, 'bad', 'order-1', BUMP, {});
      db.prepare("UPDATE outbox SET payload = 'not json' WHERE id = 'bad'").run();
      insert(db, 'pay', 'order-1', PAYMENT, { orderId: 'order-1' });
      const fetchMock = cloud({});
      await worker(fetchMock).pollOnce();
      expect(row(db, 'pay').processed_at).not.toBeNull();
      expect(row(db, 'bad').dead_lettered_at).not.toBeNull();
    });
  });

  describe('finding 3: a hold is not a failure', () => {
    const expired = () =>
      http(402, { statusCode: 402, message: 'x', code: 'subscription_expired' });

    it('reports held rows separately: not stuck, not retrying, and no stuck head even when old', async () => {
      insert(db, 'a1', 'order-1');
      db.prepare(
        "UPDATE outbox SET created_at = '2020-01-01 00:00:00', retry_count = 9 WHERE id = 'a1'"
      ).run();
      const w = worker(cloud({ a1: expired }));
      for (let i = 0; i < 4; i++) {
        await w.pollOnce();
        makeDue(db, 'a1');
      }
      const s = getOutboxStatus(db);
      expect(s.held).toBe(1);
      expect(s.stuck).toBe(0);
      expect(s.retrying).toBe(0);
      expect(listStuckOutboxHeads(db)).toEqual([]);
      expect(row(db, 'a1').retry_count).toBe(9); // untouched by four holds
    });

    it('is attempted again within licenceHoldMs after a hold, with no inflated backoff', async () => {
      insert(db, 'a1', 'order-1');
      db.prepare('UPDATE outbox SET retry_count = 8 WHERE id = ?').run('a1');
      let licenceOk = false;
      const fetchMock = cloud({
        a1: () => (licenceOk ? ok200({ status: 'accepted' }) : expired()),
      });
      const w = worker(fetchMock, { licenceHoldMs: 60000, retryBaseMs: 2000, retryMaxMs: 300000 });
      await w.pollOnce();
      const wait = new Date(row(db, 'a1').next_attempt_at).getTime() - Date.now();
      expect(wait).toBeLessThanOrEqual(60000);
      expect(wait).toBeGreaterThan(25000);
      licenceOk = true;
      makeDue(db, 'a1');
      await w.pollOnce();
      expect(row(db, 'a1').processed_at).not.toBeNull();
    });

    it('a restart in the middle of a hold continues: the new worker honours the stored wait, then sends', async () => {
      insert(db, 'a1', 'order-1');
      insert(db, 'a2', 'order-1', BUMP, { orderId: 'order-1', orderItemId: 'item-of-a1' });
      const first = cloud({ a1: expired });
      await worker(first).pollOnce();
      expect(sentIds(first)).toEqual(['a1']);

      const second = cloud({});
      const w2 = worker(second);
      await w2.pollOnce(); // wait not over: nothing is sent
      expect(sentIds(second)).toEqual([]);
      makeDue(db, 'a1');
      await w2.pollOnce();
      expect(sentIds(second)).toEqual(['a1', 'a2']);
      expect(row(db, 'a1').last_error).toBeNull();
    });
  });

  describe('finding 4: unknown status is quarantined after N answers', () => {
    it('retries with backoff, then quarantines only that row; its follower moves on; admin sees it', async () => {
      insert(db, 'a1', 'order-1', BUMP, { orderId: 'order-1', orderItemId: 'i1' });
      insert(db, 'a2', 'order-1', BUMP, { orderId: 'order-1', orderItemId: 'i1' });
      const fetchMock = cloud({ a1: () => ok200({ status: 'mystery' }) });
      const w = worker(fetchMock, { unknownStatusQuarantineAfter: 3 });

      await w.pollOnce();
      makeDue(db, 'a1');
      await w.pollOnce();
      expect(row(db, 'a1').dead_lettered_at).toBeNull();
      expect(row(db, 'a1').rejection_count).toBe(2);
      expect(sentIds(fetchMock)).toEqual(['a1', 'a1']);

      makeDue(db, 'a1');
      await w.pollOnce();
      const r = row(db, 'a1');
      expect(r.dead_lettered_at).not.toBeNull();
      expect(r.processed_at).toBeNull();
      expect(r.last_error).toContain('Quarantine: Unknown status from the cloud');
      expect(row(db, 'a2').processed_at).not.toBeNull(); // follower of the lane was released
      expect(getOutboxStatus(db)).toMatchObject({ quarantined: 1, failed: 1 });
      expect(listFailedOutbox(db)[0]).toMatchObject({ id: 'a1', quarantined: true });
    });
  });

  describe('finding 5: rejected reasons', () => {
    it.each(['order_not_found', 'stale_base_revision'])(
      '%s is retried like a 404: never lost, no refusal counted, ordinary backoff',
      async (reason) => {
        insert(db, 'a1', 'order-1');
        const w = worker(cloud({ a1: () => ok200({ status: 'rejected', reason }) }));
        for (let i = 0; i < 5; i++) {
          await w.pollOnce();
          makeDue(db, 'a1');
        }
        const r = row(db, 'a1');
        expect(r.dead_lettered_at).toBeNull();
        expect(r.rejection_count).toBe(0);
        expect(r.retry_count).toBe(5);
        expect(r.last_error).toContain(reason);
      }
    );

    it('rejected without a reason is quarantined with an alarm, not a silent dead letter', async () => {
      insert(db, 'a1', 'order-1');
      await worker(cloud({ a1: () => ok200({ status: 'rejected' }) })).pollOnce();
      const r = row(db, 'a1');
      expect(r.dead_lettered_at).not.toBeNull();
      expect(r.last_error).toMatch(/^Quarantine: .*without saying why/);
      expect(getOutboxStatus(db).quarantined).toBe(1);
    });

    it.each(['order_closed', 'item_cancelled', 'not_found'])(
      'rejected with the explicit reason %s stays permanent with its reason',
      async (reason) => {
        insert(db, 'a1', 'order-1');
        await worker(cloud({ a1: () => ok200({ status: 'rejected', reason }) })).pollOnce();
        const r = row(db, 'a1');
        expect(r.dead_lettered_at).not.toBeNull();
        expect(r.last_error).toBe(`Rejected by the cloud: ${reason}`);
        expect(getOutboxStatus(db).quarantined).toBe(0);
      }
    );
  });

  describe('finding 8: the response body is read with a limit', () => {
    it('stops pulling a huge body after 16 KB and still records a bounded error', async () => {
      insert(db, 'a1', 'order-1');
      let pulled = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 8192;
          controller.enqueue(new Uint8Array(8192).fill(120));
          if (pulled > 8192 * 400) controller.close();
        },
      });
      const fetchMock = vi.fn(async () => new Response(stream, { status: 200 }));
      await worker(fetchMock).pollOnce();

      expect(pulled).toBeLessThanOrEqual(8192 * 4);
      const r = row(db, 'a1');
      expect(r.processed_at).toBeNull();
      expect(r.last_error.length).toBeLessThan(400);
    });

    it('a body split in the middle of a multibyte character does not throw', async () => {
      insert(db, 'a1', 'order-1');
      const body = 'š'.repeat(20000); // 2 bytes each, cut at an odd byte count is possible
      await worker(cloud({ a1: () => http(500, body) })).pollOnce();
      expect(row(db, 'a1').retry_count).toBe(1);
    });
  });
});
