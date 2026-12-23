import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { OutboxWorker } from './outbox-worker.js';
import { syncAck } from '../test-support/sync-ack.js';
import { OVERVIEW_SQL, getOutboxOverview, reasonCode, scrubReasonText } from './outbox-overview.js';

/**
 * The overview runs against a REAL SQLite file and rows written by the REAL OutboxWorker (its
 * own dead-lettering, licence hold, quarantine and retry bookkeeping), so the grouped reasons are
 * the strings the worker really stores, not strings this test made up.
 */

const NOW = Date.parse('2026-12-23T00:00:00.000Z');
const PAYMENT = 'order.payment_recorded.offline';
const CREATED = 'order.created.offline';
const BUMP = 'kds.item.bumped.offline';
const URL = 'https://cloud.example/sync/events';

// Secrets that live ONLY in payloads or ids. None of them may appear in any response.
const SECRET_CARD = 'PAYLOAD-SECRET-CARD-4111111111111111';
const SECRET_NAME = 'PAYLOAD-SECRET-GUEST-Petar-Petrovic';
const SECRET_EMAIL = 'payload.guest@example.test';
const ID_MARK = 'AGG-ID-MARK';
const PAYLOAD_SECRETS = [SECRET_CARD, SECRET_NAME, SECRET_EMAIL, ID_MARK];

function makeLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;
}

const ok200 = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const http = (status: number, body: unknown) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

function insert(db: Database.Database, id: string, aggregateId: string, type = BUMP) {
  db.prepare(
    `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload)
     VALUES (?, 'order', ?, ?, ?)`
  ).run(
    id,
    `${ID_MARK}-${aggregateId}`,
    type,
    JSON.stringify({
      orderItemId: 'item-1',
      card: SECRET_CARD,
      guest: SECRET_NAME,
      email: SECRET_EMAIL,
    })
  );
}

describe('outbox overview (real SQLite file, real OutboxWorker)', () => {
  let dir: string;
  let db: Database.Database;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'outbox-overview-'));
    db = new Database(join(dir, 'gateway.db'));
    db.pragma('foreign_keys = ON');
    runMigrations(db);
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Drives the worker until every state below exists. */
  async function seedThroughWorker() {
    insert(db, 'dead-1', 'o1'); // cloud says no for good -> dead-lettered
    insert(db, 'later-1', 'o1'); // same order, after the dead one: overtakes it, is delivered
    insert(db, 'fail-1', 'o2'); // cloud 500 with a token and an e-mail in the body -> retrying
    insert(db, 'follow-1', 'o2'); // waits behind fail-1 -> pending, blocked
    insert(db, 'held-1', 'o3'); // licence refusal -> held
    insert(db, 'quar-1', 'o5'); // unknown answer -> quarantined (dead-lettered)

    const answers: Record<string, () => Response> = {
      'dead-1': () => ok200({ status: 'rejected', reason: 'item_cancelled' }),
      'fail-1': () =>
        http(500, 'upstream boom Bearer abc.def.ghijklmnopqrstuvwxyz0123 for ops@example.test'),
      'held-1': () => http(402, { code: 'licence_blocked', reason: 'subscription_expired' }),
      'quar-1': () => ok200({ status: 'mystery' }),
    };
    const fetchMock = vi.fn(async (_url: string, init: any) => {
      const id = JSON.parse(init.body).eventId as string;
      return (answers[id] ?? (() => syncAck(init)))();
    });
    const w = new OutboxWorker(
      db,
      makeLogger(),
      {
        syncEndpointUrl: URL,
        random: () => 0,
        deadLetterAfterRejections: 1,
        unknownStatusQuarantineAfter: 1,
      },
      fetchMock as any
    );
    await w.pollOnce();
    await w.pollOnce();

    // Never sent by the worker: rows that simply wait. Dated deterministically.
    insert(db, 'pend-1', 'o4', PAYMENT);
    db.prepare("UPDATE outbox SET created_at = '2026-12-22 00:00:00'").run();
    db.prepare("UPDATE outbox SET created_at = '2026-12-20 00:00:00' WHERE id = 'pend-1'").run();
    // Processed rows: one inside the 24 h window, one far outside it.
    db.prepare(
      "UPDATE outbox SET processed_at = '2026-12-22T12:00:00.000Z' WHERE id = 'later-1'"
    ).run();
    insert(db, 'old-done', 'o9');
    db.prepare(
      "UPDATE outbox SET processed_at = '2026-12-01T12:00:00.000Z' WHERE id = 'old-done'"
    ).run();
  }

  it('counts each state once, groups the reasons the worker stored, and flags the blocked order', async () => {
    await seedThroughWorker();
    const o = getOutboxOverview(db, NOW);

    expect(o.counts).toEqual({
      pending: 2, // follow-1 (blocked behind fail-1) and pend-1
      held: 1,
      retrying: 1,
      deadLettered: 2, // dead-1 and quar-1
      processedLast24h: 1,
    });

    const codes = Object.fromEntries(o.byReason.map((r) => [r.code, r]));
    expect(codes['rejected:item_cancelled']).toMatchObject({ count: 1, deadLettered: 1 });
    expect(codes['quarantined']).toMatchObject({ count: 1, deadLettered: 1 });
    expect(codes['held_licence']).toMatchObject({ count: 1, deadLettered: 0 });
    expect(codes['http_500']).toMatchObject({ count: 1, deadLettered: 0 });
    expect(codes['rejected:item_cancelled']!.example).toMatchObject({
      eventType: BUMP,
      aggregateType: 'order',
      text: 'Rejected by the cloud: item_cancelled',
    });

    expect(o.oldestDeadLetteredAt).toMatch(/^2\d{3}-\d\d-\d\dT/);
    expect(o.oldestPendingCreatedAt).toBe('2026-12-20 00:00:00');
    expect(o.oldestPendingAgeSeconds).toBe(3 * 24 * 60 * 60);

    // fail-1 is a failing head with follow-1 behind it. dead-1 does NOT block later-1 (it
    // overtook it): that shows as a dead-lettered aggregate WITH later events, not as blocked.
    expect(o.blockedAggregates).toBe(1);
    expect(o.deadLetteredAggregates).toBe(2);
    expect(o.deadLetteredAggregatesWithLaterEvents).toBe(1);

    expect(o.byEventType).toEqual([
      { eventType: BUMP, total: 5, pending: 1, held: 1, retrying: 1, deadLettered: 2 },
      { eventType: PAYMENT, total: 1, pending: 1, held: 0, retrying: 0, deadLettered: 0 },
    ]);
  });

  it('never carries a payload, an aggregate id, a token or an e-mail, and bounds each example', async () => {
    await seedThroughWorker();
    const wire = JSON.stringify(getOutboxOverview(db, NOW));

    for (const secret of PAYLOAD_SECRETS) expect(wire).not.toContain(secret);
    expect(wire).not.toContain('"payload"');
    // The worker stored the cloud body; the overview redacts what is in it.
    expect(wire).not.toContain('ghijklmnopqrstuvwxyz0123');
    expect(wire).not.toContain('ops@example.test');
    const http500 = getOutboxOverview(db, NOW).byReason.find((r) => r.code === 'http_500')!;
    expect(http500.example.text).toContain('Bearer <redacted>');
    expect(http500.example.text.length).toBeLessThanOrEqual(200);
  });

  it('keeps a held row out of pending, and a dead-lettered row out of every other state', () => {
    insert(db, 'h', 'a');
    db.prepare("UPDATE outbox SET last_error = 'Held: licence' WHERE id = 'h'").run();
    insert(db, 'd', 'b');
    db.prepare(
      "UPDATE outbox SET last_error = 'Held: licence', dead_lettered_at = '2026-12-22T00:00:00.000Z', retry_count = 3 WHERE id = 'd'"
    ).run();

    expect(getOutboxOverview(db, NOW).counts).toMatchObject({
      pending: 0,
      held: 1,
      retrying: 0,
      deadLettered: 1,
    });
  });

  it('answers an empty outbox with zeros, nulls and empty lists', () => {
    expect(getOutboxOverview(db, NOW)).toMatchObject({
      counts: { pending: 0, held: 0, retrying: 0, deadLettered: 0, processedLast24h: 0 },
      oldestPendingCreatedAt: null,
      oldestPendingAgeSeconds: 0,
      oldestDeadLetteredAt: null,
      byReason: [],
      byEventType: [],
      blockedAggregates: 0,
      deadLetteredAggregates: 0,
      deadLetteredAggregatesWithLaterEvents: 0,
    });
  });

  it('gives a dead-lettered row with no recorded reason its own code instead of dropping it', () => {
    insert(db, 'x', 'a');
    db.prepare(
      "UPDATE outbox SET dead_lettered_at = '2026-12-22T00:00:00.000Z' WHERE id = 'x'"
    ).run();
    const o = getOutboxOverview(db, NOW);
    expect(o.byReason).toMatchObject([{ code: 'no_reason_recorded', count: 1, deadLettered: 1 }]);
  });

  describe('bounded work', () => {
    function seedMany(undelivered: number, processed: number) {
      const ins = db.prepare(
        `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload, processed_at,
                             retry_count, last_error, dead_lettered_at)
         VALUES (?, 'order', ?, ?, ?, ?, ?, ?, ?)`
      );
      const bigPayload = JSON.stringify({ card: SECRET_CARD, pad: 'x'.repeat(2000) });
      db.transaction(() => {
        for (let i = 0; i < processed; i++) {
          ins.run(
            `p${i}`,
            `agg-${i % 500}`,
            PAYMENT,
            bigPayload,
            '2026-12-22T20:00:00.000Z',
            0,
            null,
            null
          );
        }
        for (let i = 0; i < undelivered; i++) {
          // A unique reason per row: the worst case for grouping.
          ins.run(
            `u${i}`,
            `agg-u${i % 700}`,
            i % 2 ? PAYMENT : CREATED,
            bigPayload,
            null,
            i % 3,
            `Cloud sync endpoint returned 500: unique-failure-${i} ${'z'.repeat(300)}`,
            i % 5 === 0 ? '2026-12-22T01:00:00.000Z' : null
          );
        }
      })();
    }

    it('EXPLAIN QUERY PLAN: no overview query scans the outbox table without an index', () => {
      for (const [name, sql] of Object.entries(OVERVIEW_SQL)) {
        const plan = db
          .prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .all(...(sql.includes('?') ? ['2026-12-22T00:00:00.000Z'] : [])) as Array<{
          detail: string;
        }>;
        const details = plan.map((p) => p.detail);
        const fullScans = details.filter((d) =>
          /^SCAN (outbox|o|l|earlier|later|d)\b(?! USING)/.test(d)
        );
        expect(fullScans, `${name}: ${details.join(' | ')}`).toEqual([]);
        if (name !== 'blocked' && name !== 'deadAggregates') {
          expect(details.join(' | '), name).toMatch(/idx_outbox_processed/);
        }
      }
    });

    it('20k rows: a handful of reads, a bounded answer, and never a payload', () => {
      seedMany(4_000, 16_000);
      const t0 = performance.now();
      const o = getOutboxOverview(db, NOW);
      const ms = performance.now() - t0;

      // About 0.4 s here when idle, 2.6 s once under machine load. The generous budget only catches
      // a rewrite to O(n^2) (minutes at 20k); the EXPLAIN test above is the precise guard.
      expect(ms).toBeLessThan(15_000);
      expect(o.counts.processedLast24h).toBe(16_000);
      expect(o.counts.pending + o.counts.retrying + o.counts.deadLettered).toBe(4_000);
      // 4000 distinct failure texts collapse to one code; the list never grows with the backlog.
      expect(o.byReason).toHaveLength(1);
      expect(o.byReason[0]!.code).toBe('http_500');
      expect(o.byReason[0]!.example.text.length).toBeLessThanOrEqual(200);
      expect(o.reasonsTruncated).toBe(true); // 4000 distinct 80-char heads exceed the 200 group cap
      expect(JSON.stringify(o).length).toBeLessThan(5_000);
      expect(JSON.stringify(o)).not.toContain(SECRET_CARD);
    });
  });
});

describe('reasonCode and scrubReasonText', () => {
  it.each([
    [
      'Held: the cloud refused while the licence is not valid (x); will be sent again',
      'held_licence',
    ],
    ['Quarantine: Unknown status from the cloud after 10 answers: {}', 'quarantined'],
    ['Rejected by the cloud: item_cancelled', 'rejected:item_cancelled'],
    ['Rejected by the cloud: Some Free Text 123', 'rejected:some_free_text_123'],
    [
      'Cloud rejected the event for now (order_not_found); will be sent again',
      'rejected_retryable:order_not_found',
    ],
    ['Cloud sync endpoint returned 503: down', 'http_503'],
    ['Unexpected 2xx answer (not the cloud?): <html>', 'unexpected_2xx'],
    ['Preskoceno rucno; poslednja greska: x', 'skipped_by_operator'],
    ['fetch failed', 'other'],
    [null, 'no_reason_recorded'],
  ])('%s -> %s', (text, code) => {
    expect(reasonCode(text as string | null)).toBe(code);
  });

  it('redacts tokens, e-mails, uuids, long digit runs and key=value secrets', () => {
    const out = scrubReasonText(
      'bad Bearer abc123 jwt eyJhbGciOi.eyJzdWIi.sig mail a.b@c.example id 123e4567-e89b-12d3-a456-426614174000 card 4111111111111111 password=hunter2 opaque AbCdEfGhIjKlMnOpQrStUvWxYz'
    );
    for (const leak of [
      'abc123',
      'eyJhbGciOi',
      'a.b@c.example',
      '123e4567',
      '4111111111111111',
      'hunter2',
      'AbCdEfGh',
    ]) {
      expect(out).not.toContain(leak);
    }
    expect(scrubReasonText('ab '.repeat(200))).toHaveLength(200);
  });
});
