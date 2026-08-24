/**
 * Durable UI preferences (filter selections).
 *
 * Fixes the "location filters reset on app restart" gap: the Alerts, Reports
 * and Inventory screens held their filter state in plain `useState`, so an
 * owner who only ever looks at one of their five locations re-picked it on
 * every cold start.
 *
 * Same design as ./snapshotCache.ts and for the same reason — SYNCHRONOUS
 * reads from an in-memory map so a screen can pick its initial `useState`
 * value on the very first render without a flash of the wrong filter, backed
 * by a write-through durable blob. `hydratePreferences()` runs once at startup
 * behind the splash gate, before any screen mounts.
 *
 * Deliberately NOT the place for anything sensitive: this is plain
 * app-private storage (see durableStore.ts), fine for "which location was I
 * looking at", wrong for credentials — those stay in expo-secure-store.
 */

import { createDurableStore, type DurableStore } from './durableStore';

const STORAGE_KEY = 'preferences.v1';

interface PersistedShape {
  version: 1;
  values: Record<string, string>;
}

const values = new Map<string, string>();

let durable: DurableStore = createDurableStore();
let hydrated = false;
let flushQueued = false;
let flushPromise: Promise<void> = Promise.resolve();
/** See snapshotCache.ts: a flush scheduled against a swapped-out store is dropped. */
let generation = 0;

/**
 * Read a stored preference, or `fallback` when nothing is stored.
 *
 * `allowed` guards against a stale value from a previous app version (a
 * removed report tab, a location the owner no longer has access to) becoming
 * an unselectable filter. A value not in `allowed` is treated as absent.
 */
export function getPreference(key: string, fallback: string, allowed?: readonly string[]): string {
  const stored = values.get(key);
  if (stored === undefined) return fallback;
  if (allowed && !allowed.includes(stored)) return fallback;
  return stored;
}

export function setPreference(key: string, value: string): void {
  if (values.get(key) === value) return;
  values.set(key, value);
  schedulePersist();
}

export function clearPreferences(): void {
  values.clear();
  schedulePersist();
}

/**
 * Suffix convention marking a preference whose VALUE is a tenant-scoped entity
 * id rather than a device-level UI choice.
 *
 * The distinction matters at sign-out on a shared tablet:
 *  - `alerts.severity`, `alerts.status`, `reports.tab`, `reports.range` are
 *    shapes of the UI ("show critical only", "last 30 days"). They carry no
 *    information about WHOSE session set them, and keeping them is the correct
 *    behaviour for a tablet that lives on one counter — the next person finds
 *    the device configured the way that counter uses it.
 *  - `alerts.location`, `reports.location`, `inventory.warehouse` hold ids of
 *    the previous employee's business. Those leak (they say which site the
 *    previous user was watching), and worse they are NOT validated: those three
 *    call sites pass no `allowed` list, so a stale id from employee A is fed
 *    straight into employee B's queries. They must not survive a sign-out.
 *
 * Matching on suffix rather than an explicit key list so a filter added later
 * that follows the same naming is covered by default — the safe direction.
 */
const SESSION_SCOPED_SUFFIXES = ['.location', '.warehouse'] as const;

export function isSessionScopedPreference(key: string): boolean {
  return SESSION_SCOPED_SUFFIXES.some((suffix) => key.endsWith(suffix));
}

/** Drop only the preferences tied to the signed-out employee's tenant. */
export function clearSessionScopedPreferences(): void {
  let changed = false;
  for (const key of Array.from(values.keys())) {
    if (!isSessionScopedPreference(key)) continue;
    values.delete(key);
    changed = true;
  }
  if (changed) schedulePersist();
}

export function isPreferenceStoreDurable(): boolean {
  return durable.durable;
}

export function isPreferenceStoreHydrated(): boolean {
  return hydrated;
}

/** Never throws; a corrupt or unreadable file just means "no preferences". */
export async function hydratePreferences(): Promise<{ restored: number; durable: boolean }> {
  if (hydrated) return { restored: 0, durable: durable.durable };
  let restored = 0;
  try {
    const raw = await durable.read(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as PersistedShape;
      if (parsed?.version === 1 && parsed.values && typeof parsed.values === 'object') {
        for (const [key, value] of Object.entries(parsed.values)) {
          if (typeof value !== 'string') continue;
          if (values.has(key)) continue;
          values.set(key, value);
          restored += 1;
        }
      }
    }
  } catch {
    // Start with defaults.
  } finally {
    hydrated = true;
  }
  return { restored, durable: durable.durable };
}

export async function flushPreferences(): Promise<void> {
  await flushPromise;
}

function schedulePersist(): void {
  if (flushQueued) return;
  flushQueued = true;
  const scheduledFor = generation;
  flushPromise = flushPromise
    .then(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
    .then(async () => {
      if (scheduledFor !== generation) return;
      flushQueued = false;
      if (values.size === 0) {
        await durable.remove(STORAGE_KEY);
        return;
      }
      const shape: PersistedShape = { version: 1, values: Object.fromEntries(values) };
      await durable.write(STORAGE_KEY, JSON.stringify(shape));
    })
    .catch(() => {
      flushQueued = false;
    });
}

/** TEST-ONLY: swap the backing store and reset hydration state. */
export function __setPreferenceStorage(next: DurableStore): void {
  generation += 1;
  durable = next;
  hydrated = false;
  flushQueued = false;
  flushPromise = Promise.resolve();
  values.clear();
}
