import { describe, expect, it } from 'vitest';
import { FakeCrashReportPruneStore } from './crash-report-prune.store.js';

/**
 * The prune/upsert race (PLAN.md R4 point 6): a row's `last_reported_at` is
 * advanced by a concurrent ingest upsert AFTER the prune job selected it as
 * a candidate (its last_reported_at was, at that moment, before the cutoff)
 * but BEFORE the delete actually removes it. That row must survive.
 *
 * FakeCrashReportPruneStore.deleteBatch() deliberately mirrors the real
 * PgCrashReportPruneStore's two-phase shape (select candidates, THEN
 * recheck each candidate's CURRENT state before deleting) so this test
 * exercises the same select-then-recheck contract the real SQL's repeated
 * `last_reported_at < cutoff` predicate is there to enforce.
 */
describe('FakeCrashReportPruneStore.deleteBatch — cutoff recheck', () => {
  const NOW = new Date('2026-09-03T00:00:00.000Z');
  const CUTOFF = new Date(NOW.getTime() - 90 * 24 * 60 * 60 * 1000); // 90 days back

  function old(daysBeforeCutoff: number): Date {
    return new Date(CUTOFF.getTime() - daysBeforeCutoff * 24 * 60 * 60 * 1000);
  }

  it('deletes a row that stays past the cutoff for the whole batch', async () => {
    const store = new FakeCrashReportPruneStore();
    store.seed([{ id: 'stale-1', lastReportedAt: old(1) }]);

    const deleted = await store.deleteBatch(CUTOFF, 1000);

    expect(deleted).toBe(1);
    expect(store.rows.has('stale-1')).toBe(false);
  });

  it('survives a row re-reported (last_reported_at advanced) between selection and delete', async () => {
    const store = new FakeCrashReportPruneStore();
    store.seed([
      { id: 'stale-1', lastReportedAt: old(1) },
      // The race target: qualifies as a candidate right now, but a
      // concurrent "upsert" advances it past the cutoff before the delete
      // step runs.
      { id: 'racing-1', lastReportedAt: old(2) },
    ]);

    store.onAfterSelect = (candidateIds) => {
      expect(candidateIds).toContain('racing-1');
      // Simulate the concurrent ingest upsert: a fresh report for the same
      // incident just arrived, advancing last_reported_at to "now".
      const row = store.rows.get('racing-1');
      if (row) row.lastReportedAt = NOW;
    };

    const deleted = await store.deleteBatch(CUTOFF, 1000);

    // Only the row that was never re-reported is actually removed.
    expect(deleted).toBe(1);
    expect(store.rows.has('stale-1')).toBe(false);
    // The racing row survives, and still carries the ADVANCED timestamp —
    // proving it was skipped by the recheck, not merely left untouched by
    // accident.
    expect(store.rows.has('racing-1')).toBe(true);
    expect(store.rows.get('racing-1')?.lastReportedAt).toEqual(NOW);
  });

  it('never selects a row that is not past the cutoff in the first place', async () => {
    const store = new FakeCrashReportPruneStore();
    store.seed([{ id: 'fresh-1', lastReportedAt: NOW }]);

    const deleted = await store.deleteBatch(CUTOFF, 1000);

    expect(deleted).toBe(0);
    expect(store.rows.has('fresh-1')).toBe(true);
  });

  it('caps a batch at `limit` and selects the oldest rows first', async () => {
    const store = new FakeCrashReportPruneStore();
    store.seed([
      { id: 'a', lastReportedAt: old(3) },
      { id: 'b', lastReportedAt: old(1) },
      { id: 'c', lastReportedAt: old(2) },
    ]);

    const deleted = await store.deleteBatch(CUTOFF, 2);

    expect(deleted).toBe(2);
    // Oldest two (a, c) go; the most-recently-stale of the three (b) stays
    // for the next batch.
    expect(store.rows.has('a')).toBe(false);
    expect(store.rows.has('c')).toBe(false);
    expect(store.rows.has('b')).toBe(true);
  });

  it('tryAcquireLock is exclusive until released', async () => {
    const store = new FakeCrashReportPruneStore();

    expect(await store.tryAcquireLock()).toBe(true);
    expect(await store.tryAcquireLock()).toBe(false);

    await store.releaseLock();

    expect(await store.tryAcquireLock()).toBe(true);
  });
});
