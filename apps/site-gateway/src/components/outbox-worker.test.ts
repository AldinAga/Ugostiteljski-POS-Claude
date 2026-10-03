import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { OutboxWorker } from './outbox-worker.js';
import {
  STUCK_AFTER_ATTEMPTS,
  STUCK_AFTER_MS,
  getOutboxStatus,
  listStuckOutboxHeads,
  requeueFailedOutbox,
  skipOutboxEvent,
} from './outbox-status.js';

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

function insertOutboxRow(
  db: Database.Database,
  overrides: Partial<{
    id: string;
    aggregateType: string;
    aggregateId: string;
    eventType: string;
    payload: Record<string, unknown>;
    /** Stored verbatim instead of JSON.stringify(payload) — for corrupt-row tests. */
    rawPayload: string;
    /** Defaults to the column default, datetime('now'). */
    createdAt: string;
  }> = {}
) {
  const id = overrides.id ?? `evt-${Math.random().toString(36).slice(2)}`;
  db.prepare(
    `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload, created_at)
     VALUES (?, ?, ?, ?, ?, COALESCE(?, datetime('now')))`
  ).run(
    id,
    overrides.aggregateType ?? 'test_aggregate',
    overrides.aggregateId ?? 'agg-1',
    overrides.eventType ?? 'test.created',
    overrides.rawPayload ?? JSON.stringify(overrides.payload ?? { hello: 'world' }),
    overrides.createdAt ?? null
  );
  return id;
}

/** The JSON envelope cloud-api's ErrorFilter / ValidationPipe answers every error with. */
function cloudError(status: number, message = 'SYNC_EVENT_INVALID_ID') {
  return new Response(JSON.stringify({ statusCode: status, message, error: 'Bad Request' }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function getRow(db: Database.Database, id: string) {
  return db.prepare('SELECT * FROM outbox WHERE id = ?').get(id) as any;
}

describe('OutboxWorker', () => {
  let db: Database.Database;
  let logger: ReturnType<typeof makeLogger>;

  beforeEach(() => {
    db = makeDb();
    logger = makeLogger();
  });

  afterEach(() => {
    db.close();
  });

  it('delivers a pending row and marks it processed on a 200 response', async () => {
    const id = insertOutboxRow(db);
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ status: 'accepted' }), { status: 200 }));

    const worker = new OutboxWorker(
      db,
      logger,
      { syncEndpointUrl: 'https://cloud.example/sync/events' },
      fetchMock as any
    );
    await worker.pollOnce();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://cloud.example/sync/events');
    const body = JSON.parse(init.body);
    expect(body.eventId).toBe(id);

    const row = getRow(db, id);
    expect(row.processed_at).not.toBeNull();
    expect(row.retry_count).toBe(0);
  });

  it('never deletes a row — failed delivery keeps it in the table with retry metadata', async () => {
    const id = insertOutboxRow(db);
    const fetchMock = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'));

    const worker = new OutboxWorker(
      db,
      logger,
      { syncEndpointUrl: 'https://cloud.example/sync/events', retryBaseMs: 1000 },
      fetchMock as any
    );
    await worker.pollOnce();

    const row = getRow(db, id);
    expect(row).toBeDefined();
    expect(row.processed_at).toBeNull();
    expect(row.retry_count).toBe(1);
    expect(row.last_error).toContain('ECONNREFUSED');
    expect(row.next_attempt_at).not.toBeNull();
    // next_attempt_at must be in the future so the poll doesn't hot-loop against a dead endpoint
    expect(new Date(row.next_attempt_at).getTime()).toBeGreaterThan(Date.now());
  });

  it('does not re-deliver a row before its backoff window elapses', async () => {
    insertOutboxRow(db);
    const fetchMock = vi.fn().mockRejectedValue(new Error('timeout'));

    const worker = new OutboxWorker(
      db,
      logger,
      { syncEndpointUrl: 'https://cloud.example/sync/events', retryBaseMs: 60000 },
      fetchMock as any
    );
    await worker.pollOnce();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Second poll immediately after — next_attempt_at is ~60s out, so it must be skipped.
    await worker.pollOnce();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries again once the backoff window has elapsed', async () => {
    const id = insertOutboxRow(db);
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));

    const worker = new OutboxWorker(
      db,
      logger,
      { syncEndpointUrl: 'https://cloud.example/sync/events', retryBaseMs: 1 },
      fetchMock as any
    );
    await worker.pollOnce();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Force the backoff window to have already elapsed (avoids a real sleep in the test).
    db.prepare("UPDATE outbox SET next_attempt_at = datetime('now', '-1 second') WHERE id = ?").run(
      id
    );

    await worker.pollOnce();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getRow(db, id).processed_at).not.toBeNull();
  });

  it('never double-delivers a row that is already marked processed (race-safe conditional update)', async () => {
    const id = insertOutboxRow(db);
    // Simulate the row having already been delivered by a previous cycle.
    db.prepare("UPDATE outbox SET processed_at = datetime('now') WHERE id = ?").run(id);

    const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    const worker = new OutboxWorker(
      db,
      logger,
      { syncEndpointUrl: 'https://cloud.example/sync/events' },
      fetchMock as any
    );
    await worker.pollOnce();

    // Already-processed rows are excluded by the SELECT WHERE processed_at IS NULL clause.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('treats a non-2xx response as a delivery failure and retries', async () => {
    const id = insertOutboxRow(db);
    const fetchMock = vi.fn().mockResolvedValue(new Response('server error', { status: 500 }));

    const worker = new OutboxWorker(
      db,
      logger,
      { syncEndpointUrl: 'https://cloud.example/sync/events' },
      fetchMock as any
    );
    await worker.pollOnce();

    const row = getRow(db, id);
    expect(row.processed_at).toBeNull();
    expect(row.retry_count).toBe(1);
  });

  describe('WAN-outage resilience', () => {
    it('accumulates undelivered rows while the cloud endpoint is unreachable, then delivers them all (idempotently) once it recovers', async () => {
      // One aggregate each: this test is about accumulation, and per-aggregate ordering (see
      // below) would otherwise hold rows 2 and 3 back from even being attempted while row 1 fails.
      const ids = [
        insertOutboxRow(db, { aggregateId: 'agg-a' }),
        insertOutboxRow(db, { aggregateId: 'agg-b' }),
        insertOutboxRow(db, { aggregateId: 'agg-c' }),
      ];

      // Simulate a WAN outage: every request fails with a network error.
      const fetchMock = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
      const worker = new OutboxWorker(
        db,
        logger,
        { syncEndpointUrl: 'https://cloud.example/sync/events', retryBaseMs: 1 },
        fetchMock as any
      );

      await worker.pollOnce();

      // Nothing was lost or falsely marked delivered.
      for (const id of ids) {
        const row = getRow(db, id);
        expect(row).toBeDefined();
        expect(row.processed_at).toBeNull();
        expect(row.retry_count).toBe(1);
      }

      // A 4th write happens while still offline — it queues up too.
      const idDuringOutage = insertOutboxRow(db, { aggregateId: 'agg-d' });
      db.exec("UPDATE outbox SET next_attempt_at = datetime('now', '-1 second')");
      await worker.pollOnce();
      expect(getRow(db, idDuringOutage).retry_count).toBe(1);
      for (const id of ids) {
        expect(getRow(db, id).processed_at).toBeNull();
      }

      // WAN reconnects: the cloud endpoint now accepts everything.
      const delivered: string[] = [];
      fetchMock.mockImplementation(async (_url: string, init: any) => {
        const body = JSON.parse(init.body);
        delivered.push(body.eventId);
        return new Response(JSON.stringify({ status: 'accepted' }), { status: 200 });
      });

      db.exec("UPDATE outbox SET next_attempt_at = datetime('now', '-1 second')");
      await worker.pollOnce();

      const allIds = [...ids, idDuringOutage];
      expect(delivered.sort()).toEqual([...allIds].sort());
      for (const id of allIds) {
        expect(getRow(db, id).processed_at).not.toBeNull();
      }

      // A later poll re-runs cleanly and delivers nothing new (all rows excluded by
      // WHERE processed_at IS NULL) — confirms replay-safety, not just first-time success.
      const callsBeforeReplay = fetchMock.mock.calls.length;
      await worker.pollOnce();
      expect(fetchMock.mock.calls.length).toBe(callsBeforeReplay);
    });
  });

  /**
   * Failure classification. Only the delivery's own HTTP status (or its absence) decides
   * whether an event can ever succeed: a WAN outage of any length must never strand an
   * event, while a request the cloud refuses on its merits must stop and become visible.
   * Each test runs on a fake clock (Date only — promises and fetch stay real) and jumps it
   * to the row's own next_attempt_at, so the backoff the worker computed is what is obeyed.
   */
  describe('failure classification and dead-lettering', () => {
    const URL_ = 'https://cloud.example/sync/events';
    const T0 = new Date('2026-10-01T08:00:00.000Z').getTime();

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(T0);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    /** Moves the fake clock to just past the row's own scheduled retry time. */
    function advanceToNextAttempt(id: string) {
      const next = getRow(db, id).next_attempt_at;
      expect(next).not.toBeNull();
      vi.setSystemTime(new Date(next).getTime() + 1);
    }

    function statusResponse(status: number, body = `status ${status}`) {
      return new Response(body, { status });
    }
    it('keeps retrying a network failure far past the old 8-attempt budget and never marks it failed', async () => {
      const id = insertOutboxRow(db);
      const fetchMock = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
      const worker = new OutboxWorker(db, logger, { syncEndpointUrl: URL_ }, fetchMock as any);

      for (let attempt = 1; attempt <= 40; attempt++) {
        await worker.pollOnce();
        expect(fetchMock).toHaveBeenCalledTimes(attempt);
        advanceToNextAttempt(id);
      }

      const stranded = getRow(db, id);
      expect(stranded.retry_count).toBe(40);
      expect(stranded.dead_lettered_at).toBeNull();
      expect(stranded.processed_at).toBeNull();

      // The WAN comes back after hours: the very same row is delivered.
      fetchMock.mockResolvedValue(new Response('{}', { status: 200 }));
      await worker.pollOnce();
      expect(getRow(db, id).processed_at).not.toBeNull();
    });

    it.each([500, 502, 503, 504, 429, 408, 401, 403, 404])(
      'treats HTTP %s as retryable: still pending and never dead-lettered after 12 attempts',
      async (status) => {
        const id = insertOutboxRow(db);
        // In the cloud's own envelope: these are retryable even when the cloud says so.
        const fetchMock = vi.fn().mockImplementation(async () => cloudError(status));
        const worker = new OutboxWorker(
          db,
          logger,
          { syncEndpointUrl: URL_, deadLetterAfterRejections: 3 },
          fetchMock as any
        );

        for (let attempt = 1; attempt <= 12; attempt++) {
          await worker.pollOnce();
          advanceToNextAttempt(id);
        }

        expect(fetchMock).toHaveBeenCalledTimes(12);
        const row = getRow(db, id);
        expect(row.dead_lettered_at).toBeNull();
        expect(row.rejection_count).toBe(0);
        expect(row.last_error).toContain(String(status));
      }
    );

    it.each([
      [400, 'it says SYNC_EVENT_INVALID_ID'],
      [409, 'a state conflict, which strict per-aggregate order cannot resolve by waiting'],
      [413, 'payload too large'],
      [422, 'unprocessable'],
    ])(
      'dead-letters a cloud-refused HTTP %s (%s) after deadLetterAfterRejections attempts, with the reason, and stops sending it',
      async (status) => {
        const id = insertOutboxRow(db);
        const fetchMock = vi.fn().mockImplementation(async () => cloudError(status));
        const worker = new OutboxWorker(
          db,
          logger,
          { syncEndpointUrl: URL_, deadLetterAfterRejections: 3 },
          fetchMock as any
        );

        await worker.pollOnce();
        advanceToNextAttempt(id);
        await worker.pollOnce();
        advanceToNextAttempt(id);
        // Two rejections: a third chance remains (a one-off 4xx from a proxy is not a verdict).
        expect(getRow(db, id).dead_lettered_at).toBeNull();

        await worker.pollOnce();
        const row = getRow(db, id);
        expect(row.dead_lettered_at).not.toBeNull();
        expect(row.rejection_count).toBe(3);
        expect(row.last_error).toContain(String(status));
        expect(row.last_error).toContain('SYNC_EVENT_INVALID_ID');
        expect(row.processed_at).toBeNull(); // failed is not delivered — never faked
        expect(row).toBeDefined(); // and never deleted

        // A dead-lettered row is never sent again on its own, however much time passes.
        vi.setSystemTime(T0 + 30 * 24 * 3600 * 1000);
        await worker.pollOnce();
        expect(fetchMock).toHaveBeenCalledTimes(3);
      }
    );

    it.each([
      [400, '<html><body>Bad Request</body></html>'],
      [405, 'Method Not Allowed'],
      [413, ''],
      [421, '{"error":"misdirected"}'],
    ])(
      'does not dead-letter a %s that is not in the cloud error envelope (a proxy or wrong URL, not a verdict on the event)',
      async (status, body) => {
        const id = insertOutboxRow(db);
        const fetchMock = vi.fn().mockImplementation(async () => statusResponse(status, body));
        const worker = new OutboxWorker(
          db,
          logger,
          { syncEndpointUrl: URL_, deadLetterAfterRejections: 3 },
          fetchMock as any
        );

        for (let attempt = 1; attempt <= 8; attempt++) {
          await worker.pollOnce();
          advanceToNextAttempt(id);
        }

        const row = getRow(db, id);
        expect(fetchMock).toHaveBeenCalledTimes(8);
        expect(row.dead_lettered_at).toBeNull();
        expect(row.rejection_count).toBe(0);
        expect(row.last_error).toContain(String(status));
      }
    );

    it('does not let earlier network failures use up the rejection budget', async () => {
      const id = insertOutboxRow(db);
      const fetchMock = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
      const worker = new OutboxWorker(
        db,
        logger,
        { syncEndpointUrl: URL_, deadLetterAfterRejections: 3 },
        fetchMock as any
      );
      for (let attempt = 1; attempt <= 20; attempt++) {
        await worker.pollOnce();
        advanceToNextAttempt(id);
      }

      fetchMock.mockImplementation(async () => cloudError(400));
      await worker.pollOnce();

      const row = getRow(db, id);
      expect(row.retry_count).toBe(21);
      expect(row.rejection_count).toBe(1);
      expect(row.dead_lettered_at).toBeNull();
    });

    it('dead-letters a row whose local payload is not JSON without sending it (it can never succeed)', async () => {
      const id = insertOutboxRow(db, { rawPayload: '{not json' });
      const fetchMock = vi.fn();
      const worker = new OutboxWorker(db, logger, { syncEndpointUrl: URL_ }, fetchMock as any);

      await worker.pollOnce();

      expect(fetchMock).not.toHaveBeenCalled();
      const row = getRow(db, id);
      expect(row.dead_lettered_at).not.toBeNull();
      expect(row.last_error).toMatch(/payload/i);
    });

    it('caps the backoff at retryMaxMs, with jitter between half the cap and the cap', async () => {
      const id = insertOutboxRow(db);
      const fetchMock = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
      let r = 0;
      const worker = new OutboxWorker(
        db,
        logger,
        { syncEndpointUrl: URL_, retryBaseMs: 2000, retryMaxMs: 300_000, random: () => r },
        fetchMock as any
      );

      const delays: number[] = [];
      for (let attempt = 1; attempt <= 30; attempt++) {
        // Alternate the extremes of the jitter source.
        r = attempt % 2 === 0 ? 0 : 0.999999;
        const before = Date.now();
        await worker.pollOnce();
        delays.push(new Date(getRow(db, id).next_attempt_at).getTime() - before);
        advanceToNextAttempt(id);
      }

      // Exponential at first: 2s * 2^0 with full jitter weight (r ~ 1) is ~2s.
      expect(delays[0]).toBeGreaterThan(1900);
      expect(delays[0]).toBeLessThanOrEqual(2000);
      // Every delay respects the cap, and once capped never drops below half of it (equal
      // jitter), so a long outage settles at 2.5-5 min per row instead of a 2s hot loop.
      for (const d of delays) expect(d).toBeLessThanOrEqual(300_000);
      for (const d of delays.slice(10)) expect(d).toBeGreaterThanOrEqual(150_000);
      expect(Math.max(...delays.slice(10))).toBeGreaterThan(299_000);
    });

    it('requeueFailedOutbox puts a dead-lettered row back in line with a fresh rejection budget', async () => {
      const dead = insertOutboxRow(db, { aggregateId: 'agg-dead' });
      const fetchMock = vi.fn().mockImplementation(async () => cloudError(400));
      const worker = new OutboxWorker(
        db,
        logger,
        { syncEndpointUrl: URL_, deadLetterAfterRejections: 1 },
        fetchMock as any
      );
      await worker.pollOnce();
      expect(getRow(db, dead).dead_lettered_at).not.toBeNull();

      const delivered = insertOutboxRow(db, { aggregateId: 'agg-ok' });
      db.prepare("UPDATE outbox SET processed_at = datetime('now') WHERE id = ?").run(delivered);

      expect(requeueFailedOutbox(db)).toBe(1);
      const requeued = getRow(db, dead);
      expect(requeued.dead_lettered_at).toBeNull();
      expect(requeued.rejection_count).toBe(0);
      expect(requeued.next_attempt_at).toBeNull();
      // The reason stays visible until the next attempt overwrites it.
      expect(requeued.last_error).toContain('400');
      // A delivered row is never touched by a requeue.
      expect(getRow(db, delivered).processed_at).not.toBeNull();

      fetchMock.mockResolvedValue(new Response('{}', { status: 200 }));
      await worker.pollOnce();
      expect(getRow(db, dead).processed_at).not.toBeNull();
    });

    it('requeueFailedOutbox with ids requeues only those dead-lettered rows', async () => {
      const a = insertOutboxRow(db, { aggregateId: 'agg-a' });
      const b = insertOutboxRow(db, { aggregateId: 'agg-b' });
      const fetchMock = vi.fn().mockImplementation(async () => cloudError(422));
      const worker = new OutboxWorker(
        db,
        logger,
        { syncEndpointUrl: URL_, deadLetterAfterRejections: 1 },
        fetchMock as any
      );
      await worker.pollOnce();
      expect(getRow(db, a).dead_lettered_at).not.toBeNull();
      expect(getRow(db, b).dead_lettered_at).not.toBeNull();

      expect(requeueFailedOutbox(db, [b, 'no-such-id'])).toBe(1);
      expect(getRow(db, a).dead_lettered_at).not.toBeNull();
      expect(getRow(db, b).dead_lettered_at).toBeNull();
    });

    it('reports dead-lettered rows as failed and long-retrying ones as retrying', async () => {
      const dead = insertOutboxRow(db, { aggregateId: 'agg-dead' });
      const flaky = insertOutboxRow(db, { aggregateId: 'agg-flaky' });
      insertOutboxRow(db, { aggregateId: 'agg-fresh' });
      db.prepare(
        "UPDATE outbox SET dead_lettered_at = datetime('now'), rejection_count = 3 WHERE id = ?"
      ).run(dead);
      db.prepare('UPDATE outbox SET retry_count = 9 WHERE id = ?').run(flaky);

      const status = getOutboxStatus(db);
      expect(status.failed).toBe(1);
      expect(status.retrying).toBe(1);
      // A dead-lettered payment is still money the cloud does not have: it stays pending, so
      // the sync-lag alert keeps firing until someone resolves it.
      expect(status.pending).toBe(3);
    });
  });

  /**
   * Ordering. sync.service.ts documents that the cloud tolerates out-of-order arrival
   * (NotFound on a missing order is retried), but every overtake costs a failed round trip,
   * and with a 5-minute backoff cap an overtaken event can sit behind its dependents for
   * minutes. The worker therefore never sends an event while an older undelivered,
   * not-dead-lettered event of the same aggregate is waiting.
   */
  describe('per-aggregate ordering', () => {
    const URL_ = 'https://cloud.example/sync/events';

    function recordingFetch(failFor: Set<string>) {
      const sent: string[] = [];
      const fn = vi.fn().mockImplementation(async (_url: string, init: any) => {
        const { eventId } = JSON.parse(init.body);
        sent.push(eventId);
        return failFor.has(eventId)
          ? new Response('unavailable', { status: 503 })
          : new Response('{}', { status: 200 });
      });
      return { fn, sent };
    }

    it('holds later events of an aggregate behind an undelivered earlier one, but not other aggregates', async () => {
      // Insertion order is the only order: ids sort the other way round, and the clock stepped
      // back (an NTP correction) between the first and second write of order-x.
      const created = insertOutboxRow(db, {
        id: 'z-1-created',
        aggregateId: 'order-x',
        createdAt: '2026-10-01 08:00:05',
      });
      const itemAdded = insertOutboxRow(db, {
        id: 'a-2-item',
        aggregateId: 'order-x',
        createdAt: '2026-10-01 08:00:01',
      });
      const other = insertOutboxRow(db, {
        id: 'm-1-created',
        aggregateId: 'order-y',
        createdAt: '2026-10-01 08:00:03',
      });

      const failing = new Set([created]);
      const { fn, sent } = recordingFetch(failing);
      const worker = new OutboxWorker(db, logger, { syncEndpointUrl: URL_ }, fn as any);

      await worker.pollOnce();
      expect(sent).toEqual([created, other]);
      expect(getRow(db, itemAdded).processed_at).toBeNull();
      expect(getRow(db, itemAdded).last_attempt_at).toBeNull(); // never even attempted

      failing.clear();
      db.prepare(
        "UPDATE outbox SET next_attempt_at = datetime('now', '-1 second') WHERE id = ?"
      ).run(created);
      await worker.pollOnce();
      // The head lands, then its follower drains in the same poll.
      expect(sent).toEqual([created, other, created, itemAdded]);
      expect(getRow(db, itemAdded).processed_at).not.toBeNull();
    });

    it('attempts each row at most once per poll, even when draining released another aggregate', async () => {
      // B landing makes the poll go another round; A failed in round one and, with a zero
      // backoff, is already due again — it must still wait for the next poll, or one poll
      // could hammer a failing row as long as other rows keep landing.
      const a = insertOutboxRow(db, { id: 'a-1', aggregateId: 'order-a' });
      insertOutboxRow(db, { id: 'b-1', aggregateId: 'order-b' });
      insertOutboxRow(db, { id: 'b-2', aggregateId: 'order-b' });
      const { fn, sent } = recordingFetch(new Set([a]));
      const worker = new OutboxWorker(
        db,
        logger,
        { syncEndpointUrl: URL_, retryBaseMs: 0 },
        fn as any
      );

      await worker.pollOnce();

      expect(sent).toEqual(['a-1', 'b-1', 'b-2']);
      expect(getRow(db, a).retry_count).toBe(1);
    });

    it('does not let a dead-lettered event block the rest of its aggregate', async () => {
      const createdAt = '2026-10-01 08:00:00';
      const bad = insertOutboxRow(db, { id: 'x-1-bad', aggregateId: 'order-x', createdAt });
      const next = insertOutboxRow(db, { id: 'x-2-next', aggregateId: 'order-x', createdAt });
      const fn = vi
        .fn()
        .mockImplementation(async (_url: string, init: any) =>
          JSON.parse(init.body).eventId === bad
            ? cloudError(400)
            : new Response('{}', { status: 200 })
        );
      const worker = new OutboxWorker(
        db,
        logger,
        { syncEndpointUrl: URL_, deadLetterAfterRejections: 1 },
        fn as any
      );

      await worker.pollOnce();

      expect(getRow(db, bad).dead_lettered_at).not.toBeNull();
      expect(getRow(db, next).processed_at).not.toBeNull();
    });

    it('dead-letters a 409 head, so the event behind it — which could resolve the conflict — is sent', async () => {
      // e.g. an item reaching an order the cloud already closed, followed by the payment void
      // that would reopen it. With strict per-aggregate order the void can only ever be sent
      // once the 409 head stops blocking; retrying the 409 forever would deadlock the order.
      const conflicted = insertOutboxRow(db, { id: 'x-1-item', aggregateId: 'order-x' });
      const resolver = insertOutboxRow(db, { id: 'x-2-void', aggregateId: 'order-x' });
      const fn = vi
        .fn()
        .mockImplementation(async (_url: string, init: any) =>
          JSON.parse(init.body).eventId === conflicted
            ? cloudError(409, 'Račun je plaćen')
            : new Response('{}', { status: 200 })
        );
      const worker = new OutboxWorker(
        db,
        logger,
        { syncEndpointUrl: URL_, deadLetterAfterRejections: 1 },
        fn as any
      );

      await worker.pollOnce();

      expect(getRow(db, conflicted).dead_lettered_at).not.toBeNull();
      expect(getRow(db, conflicted).last_error).toContain('Račun je plaćen');
      expect(getRow(db, resolver).processed_at).not.toBeNull();
    });
  });

  /**
   * A head that is retried forever (a cloud 500 that never heals, a 404 whose prerequisite
   * was dead-lettered) holds its whole aggregate — payments included. The worker never drops
   * it on its own; it is surfaced as stuck, and an operator can skip it.
   */
  describe('stuck heads and the operator skip', () => {
    const URL_ = 'https://cloud.example/sync/events';

    it('reports a long-retrying head as stuck, with its reason and how many events wait behind it', () => {
      const head = insertOutboxRow(db, { id: 'x-1', aggregateId: 'order-x' });
      insertOutboxRow(db, { id: 'x-2', aggregateId: 'order-x' });
      insertOutboxRow(db, { id: 'x-3', aggregateId: 'order-x' });
      const young = insertOutboxRow(db, { id: 'y-1', aggregateId: 'order-y' });
      db.prepare(
        "UPDATE outbox SET retry_count = ?, last_error = 'Cloud sync endpoint returned 500: x' WHERE id = ?"
      ).run(STUCK_AFTER_ATTEMPTS, head);
      db.prepare('UPDATE outbox SET retry_count = ? WHERE id = ?').run(
        STUCK_AFTER_ATTEMPTS - 1,
        young
      );

      const stuck = listStuckOutboxHeads(db);

      expect(stuck.map((s) => s.id)).toEqual([head]);
      expect(stuck[0]).toMatchObject({
        aggregateId: 'order-x',
        retryCount: STUCK_AFTER_ATTEMPTS,
        blockedCount: 2,
      });
      expect(stuck[0].lastError).toContain('500');
      expect(getOutboxStatus(db).stuck).toBe(1);
    });

    it('also reports a head as stuck once it has been failing for longer than the age threshold', () => {
      const old = insertOutboxRow(db, {
        id: 'old',
        aggregateId: 'order-old',
        createdAt: new Date(Date.now() - STUCK_AFTER_MS - 60_000).toISOString(),
      });
      const neverTried = insertOutboxRow(db, {
        id: 'never-tried',
        aggregateId: 'order-new',
        createdAt: new Date(Date.now() - STUCK_AFTER_MS - 60_000).toISOString(),
      });
      db.prepare('UPDATE outbox SET retry_count = 1 WHERE id = ?').run(old);

      expect(listStuckOutboxHeads(db).map((s) => s.id)).toEqual([old]);
      expect(neverTried).toBeTruthy();
    });

    it('skipOutboxEvent dead-letters a stuck head so its tail flows, and it stays requeueable', async () => {
      const head = insertOutboxRow(db, { id: 'x-1', aggregateId: 'order-x' });
      const payment = insertOutboxRow(db, { id: 'x-2-payment', aggregateId: 'order-x' });
      const fn = vi
        .fn()
        .mockImplementation(async (_url: string, init: any) =>
          JSON.parse(init.body).eventId === head
            ? cloudError(500, 'Internal server error')
            : new Response('{}', { status: 200 })
        );
      const worker = new OutboxWorker(db, logger, { syncEndpointUrl: URL_ }, fn as any);

      await worker.pollOnce();
      expect(getRow(db, payment).last_attempt_at).toBeNull(); // held behind the 500 head

      expect(skipOutboxEvent(db, head)).toBe(true);
      await worker.pollOnce();

      expect(getRow(db, payment).processed_at).not.toBeNull();
      const skipped = getRow(db, head);
      expect(skipped.dead_lettered_at).not.toBeNull();
      expect(skipped.processed_at).toBeNull(); // skipped is not delivered — never faked
      expect(skipped.last_error).toMatch(/Preskočeno/);
      expect(skipped.last_error).toContain('500'); // the original reason is kept
      expect(getOutboxStatus(db).failed).toBe(1);
      expect(requeueFailedOutbox(db, [head])).toBe(1);
    });

    it('skipOutboxEvent refuses a delivered or already dead-lettered row', () => {
      const delivered = insertOutboxRow(db, { id: 'done' });
      db.prepare("UPDATE outbox SET processed_at = datetime('now') WHERE id = ?").run(delivered);

      expect(skipOutboxEvent(db, delivered)).toBe(false);
      expect(skipOutboxEvent(db, 'no-such-id')).toBe(false);
      expect(getRow(db, delivered).dead_lettered_at).toBeNull();
    });
  });

  /**
   * cloud-api's POST /sync/events is authenticated by the gateway's own device
   * credential (SyncDeviceAuthGuard) and derives the tenant events are applied under
   * from the authenticated device — so the credential must ride along on EVERY
   * delivery, including retries, or the gateway simply cannot sync.
   */
  describe('device-credential authentication', () => {
    const DEVICE_ID = 'device-gateway-1';
    const CREDENTIAL = 'a'.repeat(64);

    function credentialedWorker(db: Database.Database, fetchMock: any, overrides: any = {}) {
      return new OutboxWorker(
        db,
        logger,
        {
          syncEndpointUrl: 'https://cloud.example/sync/events',
          deviceId: DEVICE_ID,
          deviceCredential: CREDENTIAL,
          retryBaseMs: 1,
          ...overrides,
        },
        fetchMock
      );
    }

    it('sends the device credential headers on delivery', async () => {
      insertOutboxRow(db);
      const fetchMock = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));

      await credentialedWorker(db, fetchMock).pollOnce();

      const [, init] = fetchMock.mock.calls[0];
      expect(init.headers['X-Device-ID']).toBe(DEVICE_ID);
      expect(init.headers['X-Device-Credential']).toBe(CREDENTIAL);
    });

    it('re-sends the credential on every retry, not just the first attempt', async () => {
      const id = insertOutboxRow(db);
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response('unauthorized', { status: 401 }))
        .mockResolvedValueOnce(new Response('{}', { status: 200 }));

      const worker = credentialedWorker(db, fetchMock);
      await worker.pollOnce();
      db.prepare(
        "UPDATE outbox SET next_attempt_at = datetime('now', '-1 second') WHERE id = ?"
      ).run(id);
      await worker.pollOnce();

      expect(fetchMock).toHaveBeenCalledTimes(2);
      for (const [, init] of fetchMock.mock.calls) {
        expect(init.headers['X-Device-Credential']).toBe(CREDENTIAL);
      }
      expect(getRow(db, id).processed_at).not.toBeNull();
    });

    it('never puts the credential in the request body, the outbox row, or a log line', async () => {
      const id = insertOutboxRow(db);
      // 401 exercises the failure path, where last_error is persisted.
      const fetchMock = vi.fn().mockResolvedValue(new Response('unauthorized', { status: 401 }));

      await credentialedWorker(db, fetchMock).pollOnce();

      const [, init] = fetchMock.mock.calls[0];
      expect(init.body).not.toContain(CREDENTIAL);

      const row = getRow(db, id);
      expect(JSON.stringify(row)).not.toContain(CREDENTIAL);

      const allLogArgs = JSON.stringify(
        [
          ...logger.info.mock.calls,
          ...logger.warn.mock.calls,
          ...logger.error.mock.calls,
          ...logger.debug.mock.calls,
        ],
        (_k, v) => (v instanceof Error ? v.message : v)
      );
      expect(allLogArgs).not.toContain(CREDENTIAL);
    });

    it('treats a cloud 401 as a retryable failure and keeps the row (never marked delivered)', async () => {
      const id = insertOutboxRow(db);
      const fetchMock = vi.fn().mockResolvedValue(new Response('unauthorized', { status: 401 }));

      await credentialedWorker(db, fetchMock).pollOnce();

      const row = getRow(db, id);
      expect(row.processed_at).toBeNull();
      expect(row.retry_count).toBe(1);
      expect(row.last_error).toContain('401');
    });

    it('logs a loud error exactly once when the gateway is not paired, and omits the auth headers', async () => {
      insertOutboxRow(db);
      insertOutboxRow(db);
      const fetchMock = vi.fn().mockResolvedValue(new Response('unauthorized', { status: 401 }));

      const worker = new OutboxWorker(
        db,
        logger,
        { syncEndpointUrl: 'https://cloud.example/sync/events', retryBaseMs: 1 },
        fetchMock as any
      );
      await worker.pollOnce();

      const notPairedErrors = logger.error.mock.calls.filter((call: any[]) =>
        String(call[1] ?? '').includes('DEVICE_ID/DEVICE_CREDENTIAL')
      );
      expect(notPairedErrors).toHaveLength(1); // loud, but once per process — not once per row

      for (const [, init] of fetchMock.mock.calls) {
        expect(init.headers['X-Device-ID']).toBeUndefined();
        expect(init.headers['X-Device-Credential']).toBeUndefined();
      }
    });
  });

  /**
   * Review N3: a void event carries the employee's signed assertion -- a bearer statement valid
   * for hours. It must stay while the event is pending (the cloud verifies it), and must not stay
   * at rest once the row is settled, where anyone reading the gateway DB could lift it.
   */
  describe('employee assertion at rest', () => {
    const URL_ = 'https://cloud.example/sync/events';
    const voidPayload = {
      clientOrderId: 'o-1',
      clientPaymentId: 'p-1',
      employeeId: 'emp-1',
      employeeAssertion: 'BEARER-ASSERTION',
    };
    const storedPayload = (id: string) => JSON.parse(getRow(db, id).payload);

    it('keeps it while pending, sends it, and clears it once delivered', async () => {
      const id = insertOutboxRow(db, {
        eventType: 'order.payment_voided.offline',
        payload: voidPayload,
      });
      const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError('fetch failed'));
      const worker = new OutboxWorker(
        db,
        logger,
        { syncEndpointUrl: URL_, retryBaseMs: 0, retryMaxMs: 0 },
        fetchMock as any
      );

      await worker.pollOnce();
      expect(storedPayload(id).employeeAssertion).toBe('BEARER-ASSERTION');

      fetchMock.mockResolvedValue(new Response('{}', { status: 200 }));
      await worker.pollOnce();

      const sent = JSON.parse(fetchMock.mock.calls.at(-1)![1].body);
      expect(sent.payload.employeeAssertion).toBe('BEARER-ASSERTION');
      expect(getRow(db, id).processed_at).not.toBeNull();
      expect(storedPayload(id)).not.toHaveProperty('employeeAssertion');
      expect(storedPayload(id)).toMatchObject({ clientPaymentId: 'p-1', employeeId: 'emp-1' });
    });

    it('clears it when the cloud refusal dead-letters the event', async () => {
      const id = insertOutboxRow(db, {
        eventType: 'order.payment_voided.offline',
        payload: voidPayload,
      });
      const fetchMock = vi
        .fn()
        .mockImplementation(async () => cloudError(422, 'SYNC_VOID_REFUSED: employee_inactive'));
      const worker = new OutboxWorker(
        db,
        logger,
        { syncEndpointUrl: URL_, deadLetterAfterRejections: 1, retryBaseMs: 0, retryMaxMs: 0 },
        fetchMock as any
      );

      await worker.pollOnce();

      expect(getRow(db, id).dead_lettered_at).not.toBeNull();
      expect(storedPayload(id)).not.toHaveProperty('employeeAssertion');
      expect(storedPayload(id).clientPaymentId).toBe('p-1');
    });

    it('clears it when an operator skips a stuck event', () => {
      const id = insertOutboxRow(db, {
        eventType: 'order.payment_voided.offline',
        payload: voidPayload,
      });

      expect(skipOutboxEvent(db, id)).toBe(true);

      expect(storedPayload(id)).not.toHaveProperty('employeeAssertion');
    });

    it('leaves a non-JSON payload untouched (no crash on a corrupt row)', async () => {
      const id = insertOutboxRow(db, { rawPayload: 'not json at all' });
      const worker = new OutboxWorker(
        db,
        logger,
        { syncEndpointUrl: URL_ },
        vi.fn().mockResolvedValue(new Response('{}', { status: 200 })) as any
      );

      await worker.pollOnce();

      expect(getRow(db, id).payload).toBe('not json at all');
    });
  });
});
