import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { OutboxWorker, WAKE_MIN_GAP_MS } from './outbox-worker.js';
import { ackAnswer } from '../test-support/sync-ack.js';

/**
 * T-041: after an outage each failed row waits out its own backoff (up to five minutes, with its
 * own jitter), so a queue drained one row every 15-30 s although the cloud was back. The first
 * delivery after a transport failure now clears those waits, once, and never twice within\n * WAKE_MIN_GAP_MS.\n */

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;
const URL = 'https://cloud.example/sync/events';
const past = () => new Date(Date.now() - 60_000).toISOString();
const future = () => new Date(Date.now() + 240_000).toISOString();

function insert(db: Database.Database, id: string, aggregateId = id) {
  db.prepare(
    `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload)
     VALUES (?, 'test_aggregate', ?, 'test.created', '{}')`
  ).run(id, aggregateId);
}
const row = (db: Database.Database, id: string) =>
  db.prepare('SELECT * FROM outbox WHERE id = ?').get(id) as any;
const sleepUntil = (db: Database.Database, id: string, at: string) =>
  db.prepare('UPDATE outbox SET next_attempt_at = ? WHERE id = ?').run(at, id);

describe('OutboxWorker wakes waiting rows when the cloud is back', () => {
  let db: Database.Database;
  let down: boolean;
  let status: number | null;
  let fetchFn: ReturnType<typeof vi.fn>;
  let clockMs: number;

  const worker = () =>
    new OutboxWorker(
      db,
      logger,
      { syncEndpointUrl: URL, retryBaseMs: 600_000, retryMaxMs: 600_000, random: () => 1 },
      fetchFn as any
    );

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    down = false;
    status = null;
    clockMs = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => clockMs);
    fetchFn = vi.fn(async (url: string, init: { body?: unknown }) => {
      if (down) throw new Error('ECONNREFUSED');
      if (status !== null) return new Response('upstream trouble', { status });
      return ackAnswer(url, init);
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  it('one delivery after an outage sends the rows that were backing off, in the same poll', async () => {
    for (const id of ['a', 'b', 'c']) insert(db, id);
    const w = worker();
    down = true;
    await w.pollOnce();
    expect(['a', 'b', 'c'].map((id) => row(db, id).processed_at)).toEqual([null, null, null]);
    expect(new Date(row(db, 'b').next_attempt_at).getTime()).toBeGreaterThan(Date.now() + 60_000);

    down = false;
    sleepUntil(db, 'a', past()); // only a's wait has run out; b and c are minutes away
    await w.pollOnce();

    expect(['a', 'b', 'c'].map((id) => row(db, id).processed_at !== null)).toEqual([
      true,
      true,
      true,
    ]);
  });

  it('keeps retry_count, so the stuck alarm and the next backoff still see the history', async () => {
    insert(db, 'a');
    insert(db, 'b');
    const w = worker();
    down = true;
    await w.pollOnce();
    down = false;
    sleepUntil(db, 'a', past());
    // b is not delivered in this test: it is woken but the cloud fails it once more.
    fetchFn.mockImplementation(async (url: string, init: { body?: unknown }) => {
      const id = JSON.parse(String(init.body)).eventId;
      if (id === 'b') throw new Error('ECONNREFUSED');
      return ackAnswer(url, init);
    });
    await w.pollOnce();
    expect(row(db, 'a').processed_at).not.toBeNull();
    expect(row(db, 'b').retry_count).toBe(2); // the failure before and the one after the wake
    expect(row(db, 'b').processed_at).toBeNull();
  });

  it('does not wake a row the cloud refused', async () => {
    insert(db, 'a');
    insert(db, 'b');
    const w = worker();
    down = true;
    await w.pollOnce();
    db.prepare('UPDATE outbox SET rejection_count = 1 WHERE id = ?').run('b');
    down = false;
    sleepUntil(db, 'a', past());
    await w.pollOnce();
    expect(row(db, 'a').processed_at).not.toBeNull();
    expect(row(db, 'b').processed_at).toBeNull();
    expect(row(db, 'b').next_attempt_at).not.toBeNull();
  });

  it('does not wake a row that is waiting out a licence hold', async () => {
    insert(db, 'a');
    insert(db, 'b');
    const w = worker();
    down = true;
    await w.pollOnce();
    db.prepare(`UPDATE outbox SET last_error = 'Held: licence expired' WHERE id = ?`).run('b');
    down = false;
    sleepUntil(db, 'a', past());
    await w.pollOnce();
    expect(row(db, 'a').processed_at).not.toBeNull();
    expect(row(db, 'b').processed_at).toBeNull();
  });

  it('does not wake a row the cloud answered with an unknown verdict', async () => {
    insert(db, 'a');
    insert(db, 'b');
    const w = worker();
    down = true;
    await w.pollOnce();
    db.prepare('UPDATE outbox SET unknown_answer_count = 1 WHERE id = ?').run('b');
    down = false;
    sleepUntil(db, 'a', past());
    await w.pollOnce();
    expect(row(db, 'b').processed_at).toBeNull();
  });

  it('wakes once per outage: a row the cloud fails with an HTTP status is not retried on every delivery', async () => {
    clockMs += WAKE_MIN_GAP_MS * 2; // keeps the minimum gap out of this one
    const w = worker();
    insert(db, 'first');
    await w.pollOnce(); // consumes the wake a fresh worker starts with
    expect(row(db, 'first').processed_at).not.toBeNull();

    insert(db, 'b');
    status = 503;
    await w.pollOnce();
    expect(row(db, 'b').retry_count).toBe(1);

    status = null;
    clockMs += WAKE_MIN_GAP_MS * 2; // the gap is no excuse here: only the flag keeps b asleep
    insert(db, 'c');
    await w.pollOnce(); // c is delivered; b is still inside its backoff and stays there
    expect(row(db, 'c').processed_at).not.toBeNull();
    expect(row(db, 'b').processed_at).toBeNull();
    expect(row(db, 'b').retry_count).toBe(1);
  });

  it('an outage that comes after a quiet period is also noticed (not only the first one)', async () => {
    const w = worker();
    insert(db, 'first');
    await w.pollOnce(); // consumes the wake a fresh worker starts with

    insert(db, 'a');
    insert(db, 'b');
    down = true;
    await w.pollOnce();
    expect(row(db, 'b').next_attempt_at).not.toBeNull();

    down = false;
    clockMs += WAKE_MIN_GAP_MS + 1_000; // a real second outage is minutes after the first
    sleepUntil(db, 'a', new Date(0).toISOString()); // the SQL clock is the real one, not the mocked one
    await w.pollOnce();
    expect(row(db, 'a').processed_at).not.toBeNull();
    expect(row(db, 'b').processed_at).not.toBeNull();
  });

  it('a new worker (a restart) wakes rows that were backing off before it', async () => {
    insert(db, 'a');
    insert(db, 'b');
    sleepUntil(db, 'b', future());
    const w = worker();
    await w.pollOnce(); // a is delivered, which wakes b, which the next round takes
    expect(row(db, 'a').processed_at).not.toBeNull();
    expect(row(db, 'b').processed_at).not.toBeNull();
  });

  it('a row that always fails on connectivity is woken at most once per minute, whatever gets through beside it', async () => {
    const w = worker();
    const attemptsOf = (id: string) =>
      fetchFn.mock.calls.filter(([, init]) => JSON.parse(String(init.body)).eventId === id).length;
    fetchFn.mockImplementation(async (url: string, init: { body?: unknown }) => {
      if (JSON.parse(String(init.body)).eventId === 'x') throw new Error('ETIMEDOUT');
      return ackAnswer(url, init);
    });
    insert(db, 'x', 'agg-x');
    insert(db, 'y0', 'agg-y0');
    await w.pollOnce(); // x fails; y0 gets through and uses the wake a fresh worker starts with
    expect(attemptsOf('x')).toBe(1);

    for (let i = 1; i <= 4; i += 1) {
      insert(db, `y${i}`, `agg-y${i}`);
      clockMs += 5_000; // all of this stays inside the 60 s gap
      await w.pollOnce();
      expect(row(db, `y${i}`).processed_at).not.toBeNull();
    }
    // x was cleared once by y0's wake and retried once; no later delivery cleared it again.
    expect(attemptsOf('x')).toBe(2);

    clockMs += WAKE_MIN_GAP_MS; // the gap has passed: the next delivery may wake it again
    insert(db, 'y5', 'agg-y5');
    await w.pollOnce();
    insert(db, 'y6', 'agg-y6');
    await w.pollOnce();
    expect(attemptsOf('x')).toBe(3);
  });
});
