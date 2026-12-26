import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { OutboxWorker } from './outbox-worker.js';
import { ackAnswer } from '../test-support/sync-ack.js';

/**
 * T-041: after an outage each failed row waits out its own backoff (up to five minutes, with its
 * own jitter), so a queue drained one row every 15-30 s although the cloud was back. The first
 * delivery after a transport failure now clears those waits, once.
 */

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
    fetchFn = vi.fn(async (url: string, init: { body?: unknown }) => {
      if (down) throw new Error('ECONNREFUSED');
      if (status !== null) return new Response('upstream trouble', { status });
      return ackAnswer(url, init);
    });
  });
  afterEach(() => db.close());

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
    const w = worker();
    insert(db, 'first');
    await w.pollOnce(); // consumes the wake a fresh worker starts with
    expect(row(db, 'first').processed_at).not.toBeNull();

    insert(db, 'b');
    status = 503;
    await w.pollOnce();
    expect(row(db, 'b').retry_count).toBe(1);

    status = null;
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
    sleepUntil(db, 'a', past());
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
});
