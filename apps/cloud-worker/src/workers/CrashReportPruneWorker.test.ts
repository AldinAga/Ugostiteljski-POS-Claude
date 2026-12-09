import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CrashReportPruneWorker } from './CrashReportPruneWorker.js';
import { FakeCrashReportPruneStore } from '../retention/crash-report-prune.store.js';
import type { JobMetadata } from '../types/jobs.js';

const silentLogger = pino({ level: 'silent' });

function metadata(): JobMetadata {
  return {
    job_id: 'job-1',
    attempt: 1,
    max_attempts: 3,
    backoff: { type: 'exponential', delay: 1000 },
    correlation_id: 'corr-1',
    created_at: new Date().toISOString(),
  };
}

const NOW = new Date('2026-09-03T00:00:00.000Z');
const RETENTION_DAYS = 90;
const CUTOFF = new Date(NOW.getTime() - RETENTION_DAYS * 24 * 60 * 60 * 1000);

function old(daysBeforeCutoff: number): Date {
  return new Date(CUTOFF.getTime() - daysBeforeCutoff * 24 * 60 * 60 * 1000);
}

describe('CrashReportPruneWorker', () => {
  // The worker computes its cutoff from Date.now(). NOW and CUTOFF above are
  // fixed dates, so without pinning the clock the 'fresh' row aged past the
  // 90-day window as the calendar moved on and was pruned (the suite went red
  // ~2026-12-02 with no code change).
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('deletes every row past the cutoff, looping across batches until a short batch', async () => {
    const store = new FakeCrashReportPruneStore();
    // 3 rows past the cutoff, batch size 2 -> two deleteBatch calls
    // (2 deleted, then 1 deleted < batchSize -> stop).
    store.seed([
      { id: 'a', lastReportedAt: old(3) },
      { id: 'b', lastReportedAt: old(2) },
      { id: 'c', lastReportedAt: old(1) },
      { id: 'fresh', lastReportedAt: NOW }, // not past cutoff, must survive
    ]);

    const worker = new CrashReportPruneWorker({
      store,
      logger: silentLogger,
      retentionDays: RETENTION_DAYS,
      batchSize: 2,
    });

    const result = await worker.process({}, metadata());

    expect(result.cutoff).toBe(CUTOFF.toISOString());
    expect(result.deleted).toBe(3);
    expect(result.skipped).toBe(false);
    expect(store.rows.size).toBe(1);
    expect(store.rows.has('fresh')).toBe(true);
  });

  it('does not delete a row re-reported mid-run (prune/upsert race), end to end through the worker', async () => {
    const store = new FakeCrashReportPruneStore();
    store.seed([
      { id: 'stale-1', lastReportedAt: old(5) },
      { id: 'racing-1', lastReportedAt: old(1) },
    ]);
    store.onAfterSelect = () => {
      // Concurrent ingest upsert lands mid-batch, advancing the row's
      // receipt clock past the cutoff before the delete step runs.
      const row = store.rows.get('racing-1');
      if (row) row.lastReportedAt = NOW;
    };

    const worker = new CrashReportPruneWorker({
      store,
      logger: silentLogger,
      retentionDays: RETENTION_DAYS,
      batchSize: 1000,
    });

    const result = await worker.process({}, metadata());

    expect(result.deleted).toBe(1);
    expect(store.rows.has('stale-1')).toBe(false);
    expect(store.rows.has('racing-1')).toBe(true);
  });

  it('skips the run without deleting anything when the advisory lock is already held', async () => {
    const store = new FakeCrashReportPruneStore();
    store.seed([{ id: 'stale-1', lastReportedAt: old(5) }]);
    await store.tryAcquireLock(); // simulate another worker instance holding it

    const worker = new CrashReportPruneWorker({
      store,
      logger: silentLogger,
      retentionDays: RETENTION_DAYS,
    });

    const result = await worker.process({}, metadata());

    expect(result.skipped).toBe(true);
    expect(result.deleted).toBe(0);
    expect(store.rows.has('stale-1')).toBe(true);
  });

  it('always releases the lock and closes the store, even when deleteBatch throws', async () => {
    const store = new FakeCrashReportPruneStore();
    store.seed([{ id: 'stale-1', lastReportedAt: old(5) }]);
    const originalDeleteBatch = store.deleteBatch.bind(store);
    let calls = 0;
    store.deleteBatch = async (cutoff, limit) => {
      calls++;
      if (calls === 1) throw new Error('boom');
      return originalDeleteBatch(cutoff, limit);
    };

    const worker = new CrashReportPruneWorker({
      store,
      logger: silentLogger,
      retentionDays: RETENTION_DAYS,
    });

    await expect(worker.process({}, metadata())).rejects.toThrow('boom');

    // Lock released -> a subsequent run can acquire it again.
    expect(await store.tryAcquireLock()).toBe(true);
    expect(store.closeCalls).toBe(1);
  });

  it('throws (for BullMQ to retry) instead of silently no-op-ing when no store is configured', async () => {
    const worker = new CrashReportPruneWorker({ store: null, logger: silentLogger });

    await expect(worker.process({}, metadata())).rejects.toThrow(/DATABASE_URL/);
  });
});
