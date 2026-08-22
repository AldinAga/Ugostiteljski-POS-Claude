/**
 * Last-known-good snapshot store backing Phase 6 §39 (offline owner mobile).
 *
 * KNOWN LIMITATION (deliberate): this is an in-memory, process-lifetime cache.
 * It survives tab switches, screen unmounts and re-mounts, and losing
 * connectivity mid-session — which is what §39's "prikazati poslednji kesirani
 * snapshot kada nema interneta" needs in practice — but it does NOT survive an
 * app restart. Durable caching would need AsyncStorage, which is not a
 * dependency of this app and cannot be installed in this offline environment;
 * expo-secure-store (the only storage dependency present) is the wrong tool,
 * as it is keychain-backed and Android caps entries at ~2 KB, far below the
 * size of a report or alert list. When AsyncStorage is added, swap the Map
 * below for it — the rest of the app talks only to this module's API.
 */

export interface Snapshot<T> {
  data: T;
  /** Epoch-ms at which this snapshot was successfully fetched. */
  fetchedAt: number;
}

const store = new Map<string, Snapshot<unknown>>();

export function readSnapshot<T>(key: string): Snapshot<T> | null {
  const hit = store.get(key);
  return hit ? (hit as Snapshot<T>) : null;
}

export function writeSnapshot<T>(key: string, data: T, fetchedAt: number = Date.now()): void {
  store.set(key, { data, fetchedAt });
}

export function clearSnapshots(): void {
  store.clear();
}

/** Test/diagnostic helper. */
export function snapshotCount(): number {
  return store.size;
}
