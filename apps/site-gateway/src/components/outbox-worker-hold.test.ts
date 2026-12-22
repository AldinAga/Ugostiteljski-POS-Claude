import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { OutboxWorker } from './outbox-worker.js';
import { syncAck } from '../test-support/sync-ack.js';
import {
  getOutboxStatus,
  hasUnsyncedEvents,
  listHeldOutbox,
  listFailedOutbox,
  listStuckOutboxHeads,
  requeueFailedOutbox,
} from './outbox-status.js';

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
    return (answers[id] ?? (() => syncAck(init)))();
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
  });

  describe('payments (non-KDS): a licence 402 / 423 is a HOLD, never a dead letter', () => {
    const paymentHold: Array<[string, () => Response]> = [
      [
        '402 code subscription_expired',
        () =>
          http(402, {
            statusCode: 402,
            message: 'Licenca je istekla',
            code: 'subscription_expired',
          }),
      ],
      [
        '402 code licence_blocked',
        () => http(402, { statusCode: 402, message: 'x', code: 'licence_blocked' }),
      ],
      [
        '402 reason licence_blocked (#341 shape)',
        () => http(402, { code: 'other', reason: 'licence_blocked' }),
      ],
      [
        '402 code no_entitlement',
        () => http(402, { statusCode: 402, message: 'x', code: 'no_entitlement' }),
      ],
      ['423 with an envelope', () => http(423, { statusCode: 423, message: 'Locked' })],
      ['423 with a plain body', () => http(423, 'Locked')],
      ['423 with no body', () => http(423, '')],
    ];

    it.each(paymentHold)(
      '%s: five rounds keep it queued, then it is delivered',
      async (_n, make) => {
        insert(db, 'p1', 'order-1', PAYMENT, { orderId: 'order-1' });
        let licenceBack = false;
        const fetchMock = vi.fn(async (_url: string, init: any) =>
          licenceBack ? syncAck(init) : make()
        );
        const w = worker(fetchMock);
        for (let i = 0; i < 5; i++) {
          await w.pollOnce();
          makeDue(db, 'p1');
        }
        const r = row(db, 'p1');
        expect(fetchMock).toHaveBeenCalledTimes(5);
        expect(r.processed_at).toBeNull();
        expect(r.dead_lettered_at).toBeNull();
        expect(r.retry_count).toBe(0);
        expect(r.rejection_count).toBe(0);
        expect(r.unknown_answer_count).toBe(0);
        expect(r.last_error).toMatch(/^Held: /);
        expect(getOutboxStatus(db).held).toBe(1);
        expect(hasUnsyncedEvents(db)).toBe(true);

        licenceBack = true;
        await w.pollOnce();
        expect(row(db, 'p1').processed_at).not.toBeNull();
        expect(hasUnsyncedEvents(db)).toBe(false);
      }
    );

    it('a 402 with an unknown code still dead-letters a payment after 3 (unchanged)', async () => {
      insert(db, 'p1', 'order-1', PAYMENT, { orderId: 'order-1' });
      const fetchMock = cloud({
        p1: () => http(402, { statusCode: 402, message: 'x', code: 'something_else' }),
      });
      const w = worker(fetchMock);
      for (let i = 0; i < 3; i++) {
        await w.pollOnce();
        makeDue(db, 'p1');
      }
      const r = row(db, 'p1');
      expect(r.dead_lettered_at).not.toBeNull();
      expect(r.rejection_count).toBe(3);
      expect(r.last_error).not.toMatch(/^Held: /);
    });

    it('a held payment does not block another order, but blocks later rows of its own order', async () => {
      insert(db, 'p1', 'order-1', PAYMENT, { orderId: 'order-1' });
      insert(db, 'p1b', 'order-1', PAYMENT, { orderId: 'order-1' });
      insert(db, 'p2', 'order-2', PAYMENT, { orderId: 'order-2' });
      const fetchMock = cloud({
        p1: () => http(402, { statusCode: 402, message: 'x', code: 'subscription_expired' }),
      });
      await worker(fetchMock).pollOnce();

      expect(sentIds(fetchMock)).toEqual(['p1', 'p2']);
      expect(row(db, 'p2').processed_at).not.toBeNull();
      expect(row(db, 'p1b').processed_at).toBeNull();
      expect(row(db, 'p1b').last_attempt_at).toBeNull();
      // p1 is held (stays queued with the marker), not refused; p1b was never attempted.
      expect(row(db, 'p1').last_error).toMatch(/^Held: /);
      expect(row(db, 'p1').dead_lettered_at).toBeNull();
      expect(row(db, 'p1b').last_error).toBeNull();
    });

    it('lists the held payment for the admin page', async () => {
      insert(db, 'p1', 'order-1', PAYMENT, { orderId: 'order-1' });
      await worker(cloud({ p1: () => http(423, '') })).pollOnce();
      expect(listHeldOutbox(db).map((h) => h.id)).toEqual(['p1']);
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
      // Four processes in a row each meet the expired licence. Without the hold, the third 402
      // would dead-letter the row (rejection budget 3); with it, nothing is counted at all.
      const first = cloud({ a1: expired });
      for (let i = 0; i < 4; i++) {
        await worker(i === 0 ? first : cloud({ a1: expired })).pollOnce();
        const held = row(db, 'a1');
        expect(held).toMatchObject({ dead_lettered_at: null, rejection_count: 0, retry_count: 0 });
        expect(held.last_error).toMatch(/^Held: /);
        makeDue(db, 'a1');
      }
      expect(sentIds(first)).toEqual(['a1']);
      expect(row(db, 'a2').processed_at).toBeNull(); // the follower never left the queue
      db.prepare('UPDATE outbox SET next_attempt_at = ? WHERE id = ?').run(
        new Date(Date.now() + 60_000).toISOString(),
        'a1'
      );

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
      expect(row(db, 'a1').unknown_answer_count).toBe(2);
      expect(row(db, 'a1').rejection_count).toBe(0); // not a 4xx refusal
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

  describe('unknown 200 answers and 4xx refusals have separate budgets', () => {
    const envelope = () => http(400, { statusCode: 400, message: 'bad', error: 'Bad Request' });

    /** Polls `times` times, answering with `make`, the row due again every time. */
    async function poll(
      w: OutboxWorker,
      set: (m: () => Response) => void,
      make: () => Response,
      times: number
    ) {
      set(make);
      for (let i = 0; i < times; i++) {
        await w.pollOnce();
        if (row(db, 'a1').dead_lettered_at) return;
        makeDue(db, 'a1');
      }
    }

    function setup(extra: Record<string, unknown>) {
      insert(db, 'a1', 'order-1');
      let current: () => Response = () => ok200({ status: 'mystery' });
      const w = worker(
        vi.fn(async () => current()),
        extra
      );
      return { w, set: (m: () => Response) => (current = m) };
    }

    it('9 unknown answers, then 5 refusals: not quarantined on the combined count; the 10th unknown answer is', async () => {
      const { w, set } = setup({
        unknownStatusQuarantineAfter: 10,
        deadLetterAfterRejections: 100,
      });
      await poll(w, set, () => ok200({ status: 'mystery' }), 9);
      await poll(w, set, envelope, 5);
      let r = row(db, 'a1');
      expect(r.dead_lettered_at).toBeNull();
      expect(r).toMatchObject({ unknown_answer_count: 9, rejection_count: 5 });

      await poll(w, set, () => ok200({ status: 'mystery' }), 1);
      r = row(db, 'a1');
      expect(r.dead_lettered_at).not.toBeNull();
      expect(r.last_error).toMatch(/^Quarantine: .*after 10 answers/);
    });

    it('5 refusals, then 9 unknown answers: the refusals do not count toward quarantine', async () => {
      const { w, set } = setup({
        unknownStatusQuarantineAfter: 10,
        deadLetterAfterRejections: 100,
      });
      await poll(w, set, envelope, 5);
      await poll(w, set, () => ok200({ status: 'mystery' }), 9);
      expect(row(db, 'a1').dead_lettered_at).toBeNull();
      expect(row(db, 'a1')).toMatchObject({ unknown_answer_count: 9, rejection_count: 5 });
    });

    it('unknown answers do not use up the 4xx budget: dead-lettering still takes exactly deadLetterAfterRejections refusals', async () => {
      const { w, set } = setup({ unknownStatusQuarantineAfter: 10, deadLetterAfterRejections: 3 });
      await poll(w, set, () => ok200({ status: 'mystery' }), 2);
      await poll(w, set, envelope, 2);
      expect(row(db, 'a1').dead_lettered_at).toBeNull();
      expect(row(db, 'a1').rejection_count).toBe(2);
      await poll(w, set, envelope, 1);
      const r = row(db, 'a1');
      expect(r.dead_lettered_at).not.toBeNull();
      expect(r.last_error).toContain('400');
      expect(r.last_error).not.toMatch(/^Quarantine/);
    });

    it('a requeue gives both budgets back', async () => {
      const { w, set } = setup({ unknownStatusQuarantineAfter: 2, deadLetterAfterRejections: 100 });
      await poll(w, set, () => ok200({ status: 'mystery' }), 2);
      expect(row(db, 'a1').dead_lettered_at).not.toBeNull();
      expect(requeueFailedOutbox(db)).toBe(1);
      expect(row(db, 'a1')).toMatchObject({
        dead_lettered_at: null,
        unknown_answer_count: 0,
        rejection_count: 0,
      });
    });

    it('adds the column to an outbox table that lacks it, once, and keeps old rows', () => {
      insert(db, 'old', 'order-9');
      // The migrations do not know the column: only the worker adds it.
      expect(row(db, 'old')).not.toHaveProperty('unknown_answer_count');
      worker(vi.fn());
      worker(vi.fn());
      expect(row(db, 'old')).toMatchObject({ id: 'old', unknown_answer_count: 0 });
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

  describe('round 2, finding 1: held rows cannot starve a payment', () => {
    const heldError = 'Held: the cloud refused while the licence is not valid; will be sent again';

    it('more than one batch of due held rows does not keep a later payment from being sent', async () => {
      for (let i = 0; i < 45; i++) {
        insert(db, `h${i}`, `order-h${i}`);
        db.prepare('UPDATE outbox SET last_error = ?, next_attempt_at = ? WHERE id = ?').run(
          heldError,
          PAST,
          `h${i}`
        );
      }
      insert(db, 'pay', 'order-pay', PAYMENT, { orderId: 'order-pay' }); // larger rowid than all
      const expired = () =>
        http(402, { statusCode: 402, message: 'x', code: 'subscription_expired' });
      const answers: Record<string, () => Response> = {};
      for (let i = 0; i < 45; i++) answers[`h${i}`] = expired;
      const fetchMock = cloud(answers);
      await worker(fetchMock).pollOnce();

      expect(row(db, 'pay').processed_at).not.toBeNull();
      expect(sentIds(fetchMock)[0]).toBe('pay'); // before any held row, not after the 20th
    });

    it('fresh KDS rows that all get held in this poll do not stop the rows behind them', async () => {
      const expired = () =>
        http(402, { statusCode: 402, message: 'x', code: 'subscription_expired' });
      const answers: Record<string, () => Response> = {};
      for (let i = 0; i < 30; i++) {
        insert(db, `b${i}`, `order-b${i}`);
        answers[`b${i}`] = expired;
      }
      insert(db, 'pay', 'order-pay', PAYMENT, { orderId: 'order-pay' });
      const fetchMock = cloud(answers);
      await worker(fetchMock).pollOnce(); // one poll: 20 held, then the round after that goes on

      expect(row(db, 'pay').processed_at).not.toBeNull();
      expect(getOutboxStatus(db).held).toBe(30);
    });
  });

  describe('round 2, finding 6: an item void overtakes a held bump, and that is deliberate', () => {
    const expired = () =>
      http(402, { statusCode: 402, message: 'x', code: 'subscription_expired' });
    const VOID = 'order.item_voided.offline';

    it('the void and the payment behind a held bump are sent; the bump later ends as a permanent item_cancelled rejection, nothing is applied twice', async () => {
      insert(db, 'bump', 'order-1', BUMP, { orderId: 'order-1', orderItemId: 'i1' });
      insert(db, 'void-i1', 'order-1', VOID, { clientOrderId: 'order-1', clientItemId: 'i1' });
      insert(db, 'pay', 'order-1', PAYMENT, { orderId: 'order-1' });
      let licenceOk = false;
      const fetchMock = cloud({
        // KDS module licence is back, but the cloud already knows the item as voided.
        bump: () =>
          licenceOk ? ok200({ status: 'rejected', reason: 'item_cancelled' }) : expired(),
      });
      const w = worker(fetchMock);
      await w.pollOnce();

      // The void and the payment are not parked behind the held bump (a void waiting for it
      // would drag the payment behind it by plain FIFO).
      expect(sentIds(fetchMock)).toEqual(['bump', 'void-i1', 'pay']);
      expect(row(db, 'void-i1').processed_at).not.toBeNull();
      expect(row(db, 'pay').processed_at).not.toBeNull();
      expect(row(db, 'bump').processed_at).toBeNull();

      licenceOk = true;
      makeDue(db, 'bump');
      await w.pollOnce();
      const bump = row(db, 'bump');
      expect(bump.processed_at).toBeNull(); // never claimed as delivered
      expect(bump.dead_lettered_at).not.toBeNull();
      expect(bump.last_error).toBe('Rejected by the cloud: item_cancelled');
    });
  });

  describe('round 2, finding 8: a settle that fails half-way leaves no half state', () => {
    it('deadLetter is one transaction: a failing snapshot insert undoes the dead-letter and the assertion removal', async () => {
      insert(db, 'a1', 'order-1', BUMP, {
        orderId: 'order-1',
        orderItemId: 'i1',
        employeeAssertion: 'ASSERTION-XYZ',
      });
      const w = worker(
        cloud({
          a1: () => ok200({ status: 'rejected', reason: 'item_cancelled', snapshotRequired: true }),
        })
      );
      db.exec('DROP TABLE outbox_snapshot_requests'); // the INSERT inside deadLetter will throw
      await w.pollOnce();

      const r = row(db, 'a1');
      expect(r.dead_lettered_at).toBeNull();
      expect(r.processed_at).toBeNull();
      expect(r.payload).toContain('ASSERTION-XYZ'); // not cleared: the UPDATE was rolled back
      expect(r.retry_count).toBe(1); // only the ordinary failure record remains
    });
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
      // One ASCII byte first, so the 16384-byte limit falls in the middle of a 2-byte character.
      const body = 'a' + 'š'.repeat(20000);
      await worker(cloud({ a1: () => http(500, body) })).pollOnce();
      const r = row(db, 'a1');
      expect(r.retry_count).toBe(1);
      // Bounded: ~8.2 K characters kept, not the 20 001 of the whole body, and the cut
      // character became U+FFFD instead of breaking anything.
      expect(r.last_error.length).toBeLessThan(9000);
      expect(r.last_error.endsWith('�')).toBe(true);
    });
  });
});
