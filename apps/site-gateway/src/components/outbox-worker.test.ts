import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { OutboxWorker } from './outbox-worker.js';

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
  }> = {}
) {
  const id = overrides.id ?? `evt-${Math.random().toString(36).slice(2)}`;
  db.prepare(
    `INSERT INTO outbox (id, aggregate_type, aggregate_id, event_type, payload)
     VALUES (?, ?, ?, ?, ?)`
  ).run(
    id,
    overrides.aggregateType ?? 'test_aggregate',
    overrides.aggregateId ?? 'agg-1',
    overrides.eventType ?? 'test.created',
    JSON.stringify(overrides.payload ?? { hello: 'world' })
  );
  return id;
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
    const id = insertOutboxRow(db);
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

  it('stops retrying (but still keeps the row) once retry_count reaches the configured max', async () => {
    const id = insertOutboxRow(db);
    const fetchMock = vi.fn().mockRejectedValue(new Error('down'));

    const worker = new OutboxWorker(
      db,
      logger,
      { syncEndpointUrl: 'https://cloud.example/sync/events', maxRetryCount: 2, retryBaseMs: 1 },
      fetchMock as any
    );

    await worker.pollOnce();
    db.prepare("UPDATE outbox SET next_attempt_at = datetime('now', '-1 second') WHERE id = ?").run(
      id
    );
    await worker.pollOnce();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    db.prepare("UPDATE outbox SET next_attempt_at = datetime('now', '-1 second') WHERE id = ?").run(
      id
    );
    await worker.pollOnce(); // retry_count is now 2 == maxRetryCount, excluded from the WHERE clause
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const row = getRow(db, id);
    expect(row).toBeDefined(); // never deleted
    expect(row.processed_at).toBeNull();
    expect(row.retry_count).toBe(2);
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
      const ids = [insertOutboxRow(db), insertOutboxRow(db), insertOutboxRow(db)];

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
      const idDuringOutage = insertOutboxRow(db);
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
});
