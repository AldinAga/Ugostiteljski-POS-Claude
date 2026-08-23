import { describe, it, expect, beforeEach } from 'vitest';
import {
  __setPreferenceStorage,
  clearPreferences,
  flushPreferences,
  getPreference,
  hydratePreferences,
  isPreferenceStoreDurable,
  setPreference,
} from './preferences';
import type { DurableStore } from './durableStore';

/**
 * Filter selections that must survive an app restart — the "location filters
 * reset on app restart" gap. Same cold-start simulation as snapshotCache:
 * fresh module state, same underlying storage.
 */

class FakeDisk implements DurableStore {
  readonly name = 'fake-disk';
  readonly durable = true;
  readonly files = new Map<string, string>();
  async read(key: string) {
    return this.files.get(key) ?? null;
  }
  async write(key: string, value: string) {
    this.files.set(key, value);
    return true;
  }
  async remove(key: string) {
    this.files.delete(key);
    return true;
  }
}

let disk: FakeDisk;

beforeEach(async () => {
  disk = new FakeDisk();
  __setPreferenceStorage(disk);
  await hydratePreferences();
});

describe('preferences', () => {
  it('returns the fallback when nothing is stored', () => {
    expect(getPreference('alerts.location', 'all')).toBe('all');
  });

  it('reads back what was set, synchronously', () => {
    setPreference('alerts.location', 'loc-7');
    expect(getPreference('alerts.location', 'all')).toBe('loc-7');
  });

  it('SURVIVES A COLD START: the chosen location filter is still selected', async () => {
    setPreference('alerts.location', 'loc-7');
    setPreference('reports.range', '30d');
    await flushPreferences();

    // --- simulate an app restart ------------------------------------------
    __setPreferenceStorage(disk);
    expect(getPreference('alerts.location', 'all')).toBe('all');

    const result = await hydratePreferences();

    expect(result).toEqual({ restored: 2, durable: true });
    expect(getPreference('alerts.location', 'all')).toBe('loc-7');
    expect(getPreference('reports.range', '7d')).toBe('30d');
  });

  it('falls back when the stored value is no longer a valid option', () => {
    // e.g. a report tab that was removed, or a location the owner lost access to.
    setPreference('reports.tab', 'by-supplier');
    expect(getPreference('reports.tab', 'daily', ['daily', 'by-item', 'by-employee'])).toBe(
      'daily'
    );
    expect(getPreference('reports.tab', 'daily')).toBe('by-supplier');
  });

  it('clears everything, and the clear survives a restart', async () => {
    setPreference('a', '1');
    await flushPreferences();
    clearPreferences();
    await flushPreferences();

    __setPreferenceStorage(disk);
    expect((await hydratePreferences()).restored).toBe(0);
    expect(getPreference('a', 'default')).toBe('default');
  });

  it('starts with defaults when the persisted blob is corrupt', async () => {
    disk.files.set('preferences.v1', '}{not json');
    __setPreferenceStorage(disk);

    expect((await hydratePreferences()).restored).toBe(0);
    expect(getPreference('alerts.location', 'all')).toBe('all');
  });

  it('ignores a blob from a different version and non-string values', async () => {
    disk.files.set('preferences.v1', JSON.stringify({ version: 2, values: { a: 'x' } }));
    __setPreferenceStorage(disk);
    expect((await hydratePreferences()).restored).toBe(0);

    disk.files.set('preferences.v1', JSON.stringify({ version: 1, values: { a: 'x', b: 5 } }));
    __setPreferenceStorage(disk);
    expect((await hydratePreferences()).restored).toBe(1);
    expect(getPreference('a', '')).toBe('x');
    expect(getPreference('b', 'fallback')).toBe('fallback');
  });

  it('hydratePreferences is idempotent', async () => {
    setPreference('a', '1');
    await flushPreferences();
    __setPreferenceStorage(disk);

    expect((await hydratePreferences()).restored).toBe(1);
    expect((await hydratePreferences()).restored).toBe(0);
  });

  it('reports whether the backing store is durable', () => {
    expect(isPreferenceStoreDurable()).toBe(true);
  });
});
