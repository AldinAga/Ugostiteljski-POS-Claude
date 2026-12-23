/**
 * Last-known-good snapshot store backing Phase 6 §39 (offline owner mobile).
 *
 * DURABLE as of this revision. It was previously an in-memory Map that died
 * with the process, so "OFFLINE PODACI" could only ever show data fetched
 * earlier in the SAME session — which defeated most of the point on a cold
 * start with no connectivity.
 *
 * HOW: reads stay SYNCHRONOUS (an in-memory Map) so `useResource` and the
 * screens need no change; the Map is now a write-through cache over a durable
 * blob store (expo-file-system — see ./durableStore.ts for why not
 * AsyncStorage and why not expo-secure-store). `hydrateSnapshots()` loads the
 * persisted set back into the Map once at startup, BEFORE any screen mounts
 * (App.tsx awaits it behind the existing splash gate), so there is no window
 * where a screen sees an empty cache that is about to become non-empty.
 *
 * Writes are fire-and-forget and coalesced: a snapshot write must never block
 * a render or fail a screen. If persistence is unavailable the module silently
 * degrades to the old in-memory behaviour and `isSnapshotCacheDurable()`
 * reports false, so the UI can avoid implying a cold start will find data.
 */

import { createDurableStore, type DurableStore } from './durableStore';
import { isFullLicenceLock } from '../licence/licenceLock';

export interface Snapshot<T> {
  data: T;
  /** Epoch-ms at which this snapshot was successfully fetched. */
  fetchedAt: number;
}

/**
 * Single blob rather than a file per key: hydration is then one read, there is
 * no index to keep consistent with the directory, and a partially-written set
 * cannot leave orphans. Versioned so a future shape change discards cleanly
 * instead of throwing on someone's phone.
 */
const STORAGE_KEY = 'snapshots.v1';

/**
 * Najduža starost keširanog snimka koji se još prikazuje (7 dana). Stariji se
 * ne vraća iz readSnapshot, ne upisuje se na disk, a ekran dobija poruku da je
 * potrebna veza. Jedno mesto za sve resurse: izveštaji i upozorenja stariji od
 * nedelju dana vlasniku ne služe, a stari broj bez datuma zavarava.
 */
export const MAX_SNAPSHOT_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Koliko snimak sme biti "iz budućnosti" (sat uređaja se pomerio) pre nego što se smatra isteklim. */
export const CLOCK_SKEW_TOLERANCE_MS = 5 * 60 * 1000;

function expired(snapshot: Snapshot<unknown>, now: number): boolean {
  const age = now - snapshot.fetchedAt;
  // Negative age = clock went backwards; the real age is unknowable, so do not trust the entry.
  // NaN compares false both ways, so a non-finite fetchedAt must be rejected explicitly.
  return !Number.isFinite(age) || age > MAX_SNAPSHOT_AGE_MS || age < -CLOCK_SKEW_TOLERANCE_MS;
}

/**
 * Hard ceiling on the persisted blob. Snapshots are owner-facing report and
 * alert lists (tens of KB), so this is generous; it exists so a pathological
 * response can never grow the on-disk file without bound. Oldest snapshots are
 * dropped first — they are the least useful ones to show offline.
 */
const MAX_PERSISTED_BYTES = 1024 * 1024;

interface PersistedShape {
  version: 1;
  entries: Array<[string, Snapshot<unknown>]>;
}

const store = new Map<string, Snapshot<unknown>>();

let durable: DurableStore = createDurableStore();
let hydrated = false;
/** Set while a coalesced flush is already queued. */
let flushQueued = false;
let flushPromise: Promise<void> = Promise.resolve();
/**
 * Bumped whenever the backing store is swapped. A flush that was scheduled
 * against the previous store must NOT land on the new one — otherwise a
 * pending write from before the swap silently writes the wrong state.
 */
let generation = 0;

// --- Synchronous API (unchanged; the screens talk only to this) -------------

export function readSnapshot<T>(key: string, now: number = Date.now()): Snapshot<T> | null {
  // A full licence lock hides the cache; the entries stay on disk for when the server lifts the lock.
  if (isFullLicenceLock()) return null;
  const hit = store.get(key);
  return hit && !expired(hit, now) ? (hit as Snapshot<T>) : null;
}

/** True kad snimak postoji ali je prestar za prikaz (vidi MAX_SNAPSHOT_AGE_MS). */
export function isSnapshotExpired(key: string, now: number = Date.now()): boolean {
  const hit = store.get(key);
  return !!hit && expired(hit, now);
}

export function writeSnapshot<T>(key: string, data: T, fetchedAt: number = Date.now()): void {
  store.set(key, { data, fetchedAt });
  schedulePersist();
}

/** Bumped on every wipe; lets an in-flight request detect it began before a sign-out. */
let wipeEpoch = 0;
export function snapshotWipeEpoch(): number {
  return wipeEpoch;
}

export function clearSnapshots(): void {
  wipeEpoch += 1;
  store.clear();
  schedulePersist();
}

/** Test/diagnostic helper. */
export function snapshotCount(): number {
  return store.size;
}

// --- Durability ------------------------------------------------------------

/** True when snapshots actually survive an app restart on this device. */
export function isSnapshotCacheDurable(): boolean {
  return durable.durable;
}

/** True once hydrateSnapshots() has completed (successfully or not). */
export function isSnapshotCacheHydrated(): boolean {
  return hydrated;
}

export interface HydrationResult {
  /** How many snapshots were restored from disk. */
  restored: number;
  /** False when this device has no durable store (see durableStore.ts). */
  durable: boolean;
}

/**
 * Load persisted snapshots into memory. Idempotent and safe to call before the
 * first render; never throws, never rejects.
 *
 * Anything already in memory WINS over the persisted copy: a snapshot written
 * during this session is by definition newer than one written in a previous
 * one, and hydration must not clobber it.
 */
export async function hydrateSnapshots(): Promise<HydrationResult> {
  if (hydrated) return { restored: 0, durable: durable.durable };
  let restored = 0;
  try {
    const raw = await durable.read(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as PersistedShape;
      if (parsed?.version === 1 && Array.isArray(parsed.entries)) {
        for (const entry of parsed.entries) {
          if (!Array.isArray(entry) || entry.length !== 2) continue;
          const [key, snapshot] = entry;
          if (typeof key !== 'string') continue;
          if (!snapshot || typeof snapshot.fetchedAt !== 'number') continue;
          if (store.has(key)) continue;
          store.set(key, snapshot);
          restored += 1;
        }
      }
    }
  } catch {
    // Corrupt or unreadable cache is not a startup failure — start empty.
  } finally {
    hydrated = true;
  }
  return { restored, durable: durable.durable };
}

/**
 * Resolves once every pending write has hit the durable store. Only needed by
 * tests and by an explicit "flush before background" hook — normal callers
 * deliberately do not await persistence.
 */
export async function flushSnapshots(): Promise<void> {
  await flushPromise;
}

function schedulePersist(): void {
  if (flushQueued) return;
  flushQueued = true;
  const scheduledFor = generation;
  // Coalesce the bursts a screen produces (several writeSnapshot calls as
  // multiple resources resolve) into a single serialize + write.
  flushPromise = flushPromise
    .then(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
    .then(async () => {
      if (scheduledFor !== generation) return;
      flushQueued = false;
      await persist();
    })
    .catch(() => {
      flushQueued = false;
    });
}

async function persist(): Promise<void> {
  if (store.size === 0) {
    await durable.remove(STORAGE_KEY);
    return;
  }
  // Newest first, so the size cap drops the least useful snapshots.
  const nowMs = Date.now();
  const entries = Array.from(store.entries())
    .filter(([, snapshot]) => !expired(snapshot, nowMs))
    .sort((a, b) => b[1].fetchedAt - a[1].fetchedAt);
  if (entries.length === 0) {
    await durable.remove(STORAGE_KEY);
    return;
  }
  let payload = serialize(entries);
  while (entries.length > 1 && payload.length > MAX_PERSISTED_BYTES) {
    entries.pop();
    payload = serialize(entries);
  }
  if (payload.length > MAX_PERSISTED_BYTES) {
    // A single snapshot exceeds the cap; persisting nothing is better than an
    // unbounded file. In-memory behaviour is unaffected.
    await durable.remove(STORAGE_KEY);
    return;
  }
  await durable.write(STORAGE_KEY, payload);
}

function serialize(entries: Array<[string, Snapshot<unknown>]>): string {
  const shape: PersistedShape = { version: 1, entries };
  return JSON.stringify(shape);
}

/**
 * TEST-ONLY: swap the backing store and reset hydration state.
 * Exported (rather than hidden behind a __DEV__ check) so the vitest suite can
 * simulate a cold start by re-hydrating a fresh module state from the same
 * store instance.
 */
export function __setSnapshotStorage(next: DurableStore): void {
  generation += 1;
  durable = next;
  hydrated = false;
  flushQueued = false;
  flushPromise = Promise.resolve();
  store.clear();
}
