import { describe, it, expect, beforeEach } from 'vitest';
import { clearSnapshots, readSnapshot, snapshotCount, writeSnapshot } from './snapshotCache';

/**
 * The store behind Phase 6 §39 — "show the last cached snapshot when offline,
 * clearly labelled". The screens rely on per-key isolation (a report for
 * location A must never be served for location B) and on the fetchedAt stamp
 * being the value the freshness bar renders.
 */

beforeEach(() => {
  clearSnapshots();
});

describe('snapshotCache', () => {
  it('returns null for a key that was never written', () => {
    expect(readSnapshot('missing')).toBeNull();
  });

  it('round-trips data with its fetch timestamp', () => {
    writeSnapshot('alerts', [{ id: 1 }], 1_700_000_000_000);
    expect(readSnapshot<Array<{ id: number }>>('alerts')).toEqual({
      data: [{ id: 1 }],
      fetchedAt: 1_700_000_000_000,
    });
  });

  it('keeps different query keys isolated from each other', () => {
    writeSnapshot('report:locA', 'a');
    writeSnapshot('report:locB', 'b');
    expect(readSnapshot<string>('report:locA')?.data).toBe('a');
    expect(readSnapshot<string>('report:locB')?.data).toBe('b');
    expect(snapshotCount()).toBe(2);
  });

  it('overwrites an existing key with the newer snapshot', () => {
    writeSnapshot('k', 'old', 1);
    writeSnapshot('k', 'new', 2);
    expect(readSnapshot<string>('k')).toEqual({ data: 'new', fetchedAt: 2 });
    expect(snapshotCount()).toBe(1);
  });

  it('defaults fetchedAt to now when not supplied', () => {
    const before = Date.now();
    writeSnapshot('k', 'v');
    const snapshot = readSnapshot<string>('k');
    expect(snapshot!.fetchedAt).toBeGreaterThanOrEqual(before);
  });

  it('clears everything on demand', () => {
    writeSnapshot('a', 1);
    writeSnapshot('b', 2);
    clearSnapshots();
    expect(snapshotCount()).toBe(0);
    expect(readSnapshot('a')).toBeNull();
  });
});
