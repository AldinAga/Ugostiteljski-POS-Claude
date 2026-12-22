import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { OutboxWorker } from './outbox-worker.js';
import { syncAck } from '../test-support/sync-ack.js';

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

/**
 * A 200 whose body delivers `received` and only then breaks, like a connection cut
 * mid-response. The error comes on the NEXT pull: erroring in start() would discard the
 * queued chunk and the reader would never see `received` at all.
 */
const cutAfter =
  (received: string, status = 200) =>
  () => {
    let sent = false;
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) return controller.error(new Error('terminated'));
          sent = true;
          controller.enqueue(new TextEncoder().encode(received));
        },
      }),
      { status }
    );
  };

function row(db: Database.Database, id: string) {
  return db.prepare('SELECT * FROM outbox WHERE id = ?').get(id) as any;
}

/** Answers per event id; every call is recorded so ordering/resending can be asserted. */
function cloud(answers: Record<string, () => Response>) {
  return vi.fn(async (_url: string, init: any) => {
    const id = JSON.parse(init.body).eventId as string;
    return (answers[id] ?? (() => syncAck(init)))();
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

  describe('finding 3: a network fault is never counted as the cloud refusing the event', () => {
    const cutBody = cutAfter('{"status":"acc');

    it.each([
      [
        'a captive portal 200 with HTML',
        () => answer('<html><body>Sign in to Wi-Fi</body></html>'),
      ],
      ['an empty body', () => answer('')],
      ['truncated JSON that ends cleanly', () => answer('{"status":"acc')],
      ['a connection cut in the middle of the body', cutBody],
      // What arrived parses as a complete JSON answer, but the stream still broke: the bytes of
      // a broken connection are never an answer, not an unknown status and not an acceptance.
      [
        'a connection cut right after a complete unknown-status object',
        cutAfter('{"status":"mystery"}'),
      ],
      [
        'a connection cut right after a complete accepted answer',
        cutAfter('{"status":"accepted"}'),
      ],
      ['a JSON object without a status', () => answer({ ok: true })],
    ])('%s: retried 15 times, never dead-lettered, no refusal counted', async (_n, make) => {
      insert(db, 'a1', 'order-1');
      const w = worker(cloud({ a1: make }), { unknownStatusQuarantineAfter: 10 });
      for (let i = 0; i < 15; i++) {
        await w.pollOnce();
        db.prepare(
          "UPDATE outbox SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = 'a1'"
        ).run();
      }
      const r = row(db, 'a1');
      expect(r.dead_lettered_at).toBeNull();
      expect(r.processed_at).toBeNull();
      expect(r.rejection_count).toBe(0);
      expect(r.retry_count).toBe(15);
    });

    it('a body longer than the 16 KB read bound, cut inside a multibyte character, is a fault: not delivered, no refusal, no throw', async () => {
      insert(db, 'a1', 'order-1');
      let prefix = '{"status":"accepted","note":"';
      // An odd number of bytes before the bound puts it inside a two-byte character.
      if ((16 * 1024 - Buffer.byteLength(prefix)) % 2 === 0) prefix += 'x';
      const big = prefix + 'š'.repeat(10_000) + '"}';
      expect(Buffer.byteLength(big)).toBeGreaterThan(16 * 1024 + 2);
      // As a whole this is a valid accepted answer; only the bound makes it unreadable.
      expect(JSON.parse(big).status).toBe('accepted');

      const w = worker(cloud({ a1: () => answer(big) }), { unknownStatusQuarantineAfter: 2 });
      for (let i = 0; i < 4; i++) {
        await w.pollOnce();
        db.prepare(
          "UPDATE outbox SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = 'a1'"
        ).run();
      }
      const r = row(db, 'a1');
      expect(r.processed_at).toBeNull();
      expect(r.dead_lettered_at).toBeNull();
      expect(r.rejection_count).toBe(0);
      expect(r.retry_count).toBe(4);
      expect(r.last_error).toContain('without a recognised sync status');
    });

    it('a well-formed JSON object with an unknown status still quarantines at the threshold', async () => {
      insert(db, 'a1', 'order-1');
      const w = worker(cloud({ a1: () => answer({ status: 'mystery' }) }), {
        unknownStatusQuarantineAfter: 10,
      });
      for (let i = 0; i < 10; i++) {
        await w.pollOnce();
        db.prepare(
          "UPDATE outbox SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = 'a1'"
        ).run();
      }
      const r = row(db, 'a1');
      expect(r.dead_lettered_at).not.toBeNull();
      expect(r.last_error).toMatch(/^Quarantine: /);
    });

    it('a cut body in the error path of a KDS event is retried too, not read as an empty envelope', async () => {
      insert(db, 'a1', 'order-1');
      // The whole refusal envelope arrived, then the connection broke: still a fault.
      const cut = cutAfter('{"statusCode":400,"message":"x","error":"Bad Request"}', 400);
      const w = worker(cloud({ a1: cut }));
      for (let i = 0; i < 5; i++) {
        await w.pollOnce();
        db.prepare(
          "UPDATE outbox SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = 'a1'"
        ).run();
      }
      expect(row(db, 'a1').dead_lettered_at).toBeNull();
      expect(row(db, 'a1').rejection_count).toBe(0);
    });
  });

  describe('finding 7d: the 16 KB read bound belongs to the KDS events only', () => {
    const bigEnvelope = () =>
      new Response(
        JSON.stringify({ statusCode: 400, message: 'x'.repeat(40_000), error: 'Bad Request' }),
        { status: 400 }
      );

    it('a non-KDS event still dead-letters on a 400 envelope larger than 16 KB', async () => {
      insert(db, 'p1', 'order-1', 'order.payment_recorded.offline');
      const w = worker(cloud({ p1: bigEnvelope }), { deadLetterAfterRejections: 3 });
      for (let i = 0; i < 3; i++) {
        await w.pollOnce();
        db.prepare(
          "UPDATE outbox SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = 'p1'"
        ).run();
      }
      expect(row(db, 'p1').dead_lettered_at).not.toBeNull();
      expect(row(db, 'p1').rejection_count).toBe(3);
    });
  });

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
    await w.replaySnapshotRequests();
    await w.pollOnce();
    await w.replaySnapshotRequests();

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
    const w = worker(fetchMock, { onSnapshotRequired });
    await w.pollOnce();
    await w.replaySnapshotRequests();

    expect(onSnapshotRequired).toHaveBeenCalledTimes(1); // b1 only
    expect(row(db, 'b1').processed_at).not.toBeNull();
    expect(logger.error).toHaveBeenCalled();
  });

  describe("events outside the body contract: delivered only on cloud-api's own ack", () => {
    const PAYMENT = 'order.payment_recorded.offline';

    it.each(['accepted', 'duplicate', 'rejected'] as const)(
      'the real success shape {status: %s, eventId} delivers a payment',
      async (status) => {
        insert(db, 'p1', 'order-1', PAYMENT);
        await worker(cloud({ p1: () => answer({ status, eventId: 'p1' }) })).pollOnce();
        expect(row(db, 'p1').processed_at).not.toBeNull();
        expect(row(db, 'p1').last_error).toBeNull();
      }
    );

    it.each([
      [
        'a captive portal 200 with HTML',
        () => answer('<html><body>Sign in to Wi-Fi</body></html>'),
      ],
      ['an empty 200', () => answer('')],
      ['a 204 without a body', () => new Response(null, { status: 204 })],
      ['plain text', () => answer('OK')],
      ['{} without a status', () => answer({})],
      [
        'a JSON error-shaped body',
        () => answer({ statusCode: 500, message: 'Internal server error' }),
      ],
      ['a status the cloud never sends', () => answer({ status: 'error', eventId: 'p1' })],
      ['an ack without the event id', () => answer({ status: 'accepted' })],
      ['an ack for another event', () => answer({ status: 'accepted', eventId: 'someone-else' })],
      ['a bare JSON string', () => answer('"accepted"')],
    ])(
      '%s: the payment stays undelivered and is retried, never counted as a refusal',
      async (_n, make) => {
        insert(db, 'p1', 'order-1', PAYMENT);
        const fetchMock = cloud({ p1: make });
        const w = worker(fetchMock, {
          unknownStatusQuarantineAfter: 3,
          deadLetterAfterRejections: 1,
        });
        for (let i = 0; i < 6; i++) {
          await w.pollOnce();
          db.prepare(
            "UPDATE outbox SET next_attempt_at = '2000-01-01T00:00:00.000Z' WHERE id = 'p1'"
          ).run();
        }
        const r = row(db, 'p1');
        expect(sentIds(fetchMock)).toHaveLength(6); // tried again every time
        expect(r.processed_at).toBeNull();
        expect(r.dead_lettered_at).toBeNull();
        expect(r.rejection_count).toBe(0);
        expect(r.retry_count).toBe(6);
        expect(r.last_error).toMatch(/^Unexpected 2xx answer \(not the cloud\?\)/);
      }
    );

    it('the row is delivered once the real cloud answers, and the excerpt in last_error is bounded', async () => {
      insert(db, 'p1', 'order-1', PAYMENT);
      let portal = true;
      const fetchMock = cloud({
        p1: () =>
          portal
            ? answer('<html>' + 'x'.repeat(5000))
            : answer({ status: 'accepted', eventId: 'p1' }),
      });
      const w = worker(fetchMock);
      await w.pollOnce();
      expect(row(db, 'p1').last_error.length).toBeLessThan(300);
      portal = false;
      db.prepare("UPDATE outbox SET next_attempt_at = '2000-01-01T00:00:00.000Z'").run();
      await w.pollOnce();
      expect(row(db, 'p1').processed_at).not.toBeNull();
      expect(row(db, 'p1').last_error).toBeNull();
    });

    it('a connection cut inside the 200 body of a payment is retried, not delivered', async () => {
      insert(db, 'p1', 'order-1', PAYMENT);
      const cut = cutAfter('{"status":"accepted","eventId":"p1"}');
      await worker(cloud({ p1: cut })).pollOnce();
      expect(row(db, 'p1').processed_at).toBeNull();
      expect(row(db, 'p1').retry_count).toBe(1);
    });
  });

  it('applies the body contract to other event types when the caller opts them in', async () => {
    insert(db, 'x1', 'order-1', 'custom.event');
    const fetchMock = cloud({ x1: () => answer('') });
    await worker(fetchMock, { bodyContractEventTypes: ['custom.event'] }).pollOnce();
    expect(row(db, 'x1').processed_at).toBeNull();
  });
});
