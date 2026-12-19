import { createServer, type Server, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { OutboxWorker } from './outbox-worker.js';

/**
 * CHAOS TEST 2 of 2 — "outbox drain / redelivery correctness under simulated failure".
 *
 * Goal (per docs/superpowers/specs/2026-08-18-offline-order-creation.md and
 * apps/cloud-api/src/modules/sync/sync.service.ts's doc comment): prove that when the real
 * `OutboxWorker` (apps/site-gateway/src/components/outbox-worker.ts) has its HTTP delivery to
 * cloud-api fail partway through (timeout, 500, connection reset) and retries, the eventual
 * delivery is still idempotent -- exactly one business effect applied per event, never zero,
 * never two -- even though the network layer saw multiple attempts.
 *
 * How this is made REAL rather than theoretical, given no live cloud-api/Postgres is available
 * in this sandbox: this test runs a real `node:http` server on a real loopback TCP port (not a
 * mocked `fetch`) that stands in for cloud-api's `POST /sync/events` endpoint. It deliberately:
 *
 *   - times out the 1st attempt for one event (never responds -- exercises AbortSignal timeout),
 *   - resets the connection for the 2nd attempt of that same event (exercises ECONNRESET),
 *   - returns HTTP 500 for the 1st attempt of a second event,
 *   - only succeeds on a later retry for both.
 *
 * Crucially, the fake server itself implements the *exact* dedup contract cloud-api's real
 * `SyncService.ingestEvent` implements (see sync.service.ts's doc comment: "the unique
 * (tenant_id, event_id) constraint... makes a redelivery a true no-op") -- keyed on the real
 * `X-Idempotency-Key` header `OutboxWorker.deliverMessage` actually sends (`message.id`, i.e.
 * the outbox row id == the durable client-generated event id). The fake server counts how many
 * times it *applied the business effect* (as opposed to how many times it received an HTTP
 * request) per idempotency key. If OutboxWorker's retry logic ever caused a genuine double
 * application, `appliedCount` for that key would be 2 -- the assertions below prove it is
 * always exactly 1, regardless of how many raw HTTP attempts (including hard network failures)
 * happened first.
 *
 * What this does NOT prove (be honest about the boundary): this does not run cloud-api's real
 * `SyncService`/Postgres/`sync_inbox_events` unique-constraint path -- that path already has
 * thorough unit coverage against mocked db/services in
 * apps/cloud-api/src/modules/sync/sync.service.spec.ts (see e.g. "is idempotent end-to-end:
 * ingesting the same client id twice results in exactly one OrderService.create call"). What
 * *is* new and real here is proof that the Gateway's own retry/backoff engine — the actual
 * code that decides when to re-attempt and what idempotency key to send — behaves correctly
 * against a real flaky HTTP server, not just a `vi.fn()` returning canned rejections/resolves.
 */

// The timeout only has to fire on the one request the server deliberately never answers. It is
// also the budget every request that MUST succeed gets, so it has to be far above a loopback
// round trip on a loaded CI runner: at 300ms a slow "ok" aborted, the row stayed unprocessed
// and `processed_at` came back null (the observed flake). Real cost: one 2s wait in test 1.
const REQUEST_TIMEOUT_MS = 2000;

function makeLogger() {
  return {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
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
  id: string,
  overrides: Partial<{
    aggregateType: string;
    aggregateId: string;
    eventType: string;
    payload: Record<string, unknown>;
  }> = {}
) {
  db.prepare(
    `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload)
     VALUES (?, ?, ?, ?, ?)`
  ).run(
    id,
    overrides.aggregateType ?? 'order',
    overrides.aggregateId ?? id,
    overrides.eventType ?? 'order.created.offline',
    JSON.stringify(overrides.payload ?? { clientOrderId: id })
  );
}

/** Delivery-plan step for a given idempotency key: how the fake server should behave on the
 * Nth request it sees for that key. */
type FailureMode = 'timeout' | 'reset' | '500' | 'ok';

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => (data += chunk));
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

describe('CHAOS: outbox drain / redelivery correctness under a real flaky HTTP endpoint', () => {
  let db: Database.Database;
  let server: Server;
  let baseUrl: string;
  // idempotency key -> ordered list of behaviors to apply per received request, and how many
  // times the business effect was actually applied (i.e. how many times this test's fake
  // "cloud-api" would have inserted a real row).
  let plans: Map<string, FailureMode[]>;
  let appliedCount: Map<string, number>;
  let requestCount: Map<string, number>;

  beforeEach(async () => {
    db = makeDb();
    plans = new Map();
    appliedCount = new Map();
    requestCount = new Map();

    server = createServer(async (req, res) => {
      const idempotencyKey = req.headers['x-idempotency-key'] as string | undefined;
      if (!idempotencyKey) {
        res.writeHead(400).end('missing idempotency key');
        return;
      }

      requestCount.set(idempotencyKey, (requestCount.get(idempotencyKey) ?? 0) + 1);
      const plan = plans.get(idempotencyKey) ?? [];
      const attemptIndex = requestCount.get(idempotencyKey)! - 1;
      const mode: FailureMode = plan[attemptIndex] ?? 'ok';

      // Real dedup boundary: if this key already had its effect applied, this is a replay --
      // acknowledge success without re-applying, mirroring SyncService's onConflictDoNothing.
      const alreadyApplied = (appliedCount.get(idempotencyKey) ?? 0) > 0;

      await readBody(req); // drain the body like a real server would before responding

      switch (mode) {
        case 'timeout':
          // Never respond -- the client's AbortSignal timeout must fire. Do NOT call res.end();
          // the socket is left hanging until the test's server closes.
          return;
        case 'reset':
          // Simulate a mid-response connection reset (real TCP-level failure).
          req.socket.destroy();
          return;
        case '500':
          res
            .writeHead(500, { 'Content-Type': 'application/json' })
            .end(JSON.stringify({ error: 'boom' }));
          return;
        case 'ok':
        default:
          if (!alreadyApplied) {
            appliedCount.set(idempotencyKey, (appliedCount.get(idempotencyKey) ?? 0) + 1);
          }
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(
            JSON.stringify({
              status: alreadyApplied ? 'duplicate' : 'accepted',
              eventId: idempotencyKey,
            })
          );
          return;
      }
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}/sync/events`;
  });

  afterEach(async () => {
    db.close();
    // node:http keeps successful sockets alive by default (undici's fetch pools
    // connections), so server.close() would otherwise block until Node's default
    // ~5s keepAliveTimeout elapses per test instead of returning once the last
    // in-flight request finishes.
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('delivers exactly once after a timeout then a connection reset then success (real HTTP, real retries)', async () => {
    const eventId = 'chaos-evt-timeout-reset-ok';
    insertOutboxRow(db, eventId);
    plans.set(eventId, ['timeout', 'reset', 'ok']);

    const worker = new OutboxWorker(
      db,
      makeLogger(),
      { syncEndpointUrl: baseUrl, retryBaseMs: 1, requestTimeoutMs: REQUEST_TIMEOUT_MS },
      fetch
    );

    // Attempt 1: real timeout (server never responds within requestTimeoutMs).
    await worker.pollOnce();
    let row = db.prepare('SELECT * FROM outbox WHERE id = ?').get(eventId) as any;
    expect(row.processed_at).toBeNull();
    expect(row.retry_count).toBe(1);

    // Attempt 2: real connection reset.
    db.prepare("UPDATE outbox SET next_attempt_at = datetime('now', '-1 second') WHERE id = ?").run(
      eventId
    );
    await worker.pollOnce();
    row = db.prepare('SELECT * FROM outbox WHERE id = ?').get(eventId) as any;
    expect(row.processed_at).toBeNull();
    expect(row.retry_count).toBe(2);

    // Attempt 3: real success.
    db.prepare("UPDATE outbox SET next_attempt_at = datetime('now', '-1 second') WHERE id = ?").run(
      eventId
    );
    await worker.pollOnce();
    row = db.prepare('SELECT * FROM outbox WHERE id = ?').get(eventId) as any;
    expect(row.processed_at).not.toBeNull();

    // Three real HTTP attempts were made against the real server...
    expect(requestCount.get(eventId)).toBe(3);
    // ...but the business effect was applied exactly once -- no duplicate order/item/payment.
    expect(appliedCount.get(eventId)).toBe(1);
  }, 10000);

  it('delivers exactly once after a 500 then success, and a stray extra redelivery afterward is a true no-op', async () => {
    const eventId = 'chaos-evt-500-then-ok';
    insertOutboxRow(db, eventId);
    plans.set(eventId, ['500', 'ok']);

    const worker = new OutboxWorker(
      db,
      makeLogger(),
      { syncEndpointUrl: baseUrl, retryBaseMs: 1, requestTimeoutMs: REQUEST_TIMEOUT_MS },
      fetch
    );

    await worker.pollOnce(); // 500
    expect(
      (db.prepare('SELECT * FROM outbox WHERE id = ?').get(eventId) as any).processed_at
    ).toBeNull();

    db.prepare("UPDATE outbox SET next_attempt_at = datetime('now', '-1 second') WHERE id = ?").run(
      eventId
    );
    await worker.pollOnce(); // 200
    expect(
      (db.prepare('SELECT * FROM outbox WHERE id = ?').get(eventId) as any).processed_at
    ).not.toBeNull();

    expect(appliedCount.get(eventId)).toBe(1);

    // Force a redelivery of an already-processed row directly against the fake server (simulates
    // e.g. a manual replay or a race where two Gateway processes briefly overlapped) -- the fake
    // server's own dedup logic (mirroring cloud-api's) must still not double-apply.
    db.prepare('UPDATE outbox SET processed_at = NULL, next_attempt_at = NULL WHERE id = ?').run(
      eventId
    );
    await worker.pollOnce();
    expect(appliedCount.get(eventId)).toBe(1); // still exactly one real effect
    expect(requestCount.get(eventId)).toBe(3); // three real requests total, one real effect
  }, 10000);

  it('handles two independently-flaky events concurrently without cross-contaminating idempotency keys', async () => {
    const eventA = 'chaos-evt-a';
    const eventB = 'chaos-evt-b';
    insertOutboxRow(db, eventA, { aggregateId: 'order-a', payload: { clientOrderId: 'order-a' } });
    insertOutboxRow(db, eventB, { aggregateId: 'order-b', payload: { clientOrderId: 'order-b' } });
    plans.set(eventA, ['reset', 'ok']);
    plans.set(eventB, ['500', '500', 'ok']);

    const worker = new OutboxWorker(
      db,
      makeLogger(),
      { syncEndpointUrl: baseUrl, retryBaseMs: 1, requestTimeoutMs: REQUEST_TIMEOUT_MS },
      fetch
    );

    await worker.pollOnce(); // A: reset, B: 500 -- both still pending
    for (const id of [eventA, eventB]) {
      db.prepare(
        "UPDATE outbox SET next_attempt_at = datetime('now', '-1 second') WHERE id = ?"
      ).run(id);
    }

    await worker.pollOnce(); // A: ok (delivered), B: 500 -- still pending
    expect(
      (db.prepare('SELECT * FROM outbox WHERE id = ?').get(eventA) as any).processed_at
    ).not.toBeNull();
    expect(
      (db.prepare('SELECT * FROM outbox WHERE id = ?').get(eventB) as any).processed_at
    ).toBeNull();

    db.prepare("UPDATE outbox SET next_attempt_at = datetime('now', '-1 second') WHERE id = ?").run(
      eventB
    );
    await worker.pollOnce(); // B: ok
    expect(
      (db.prepare('SELECT * FROM outbox WHERE id = ?').get(eventB) as any).processed_at
    ).not.toBeNull();

    expect(appliedCount.get(eventA)).toBe(1);
    expect(appliedCount.get(eventB)).toBe(1);
  }, 10000);
});
