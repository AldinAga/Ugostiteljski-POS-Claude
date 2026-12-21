/**
 * Teardown of everything an employee's session left cached on the device.
 *
 * WHY THIS EXISTS: owner-mobile runs on shared tablets. `clearSession()` in
 * stores/AuthContext.tsx used to forget only the token and the React state,
 * which was enough while the snapshot cache was a per-process Map. It is not
 * enough now that the cache is durable (see ./snapshotCache.ts): employee A's
 * notification feed (`notifications:all:all:all`) and revenue reports sat in a
 * file under documentDirectory, and `useResource` reads that file's contents
 * SYNCHRONOUSLY during render — so employee B saw A's data on the first frame
 * of Alerts and Reports, and kept seeing it indefinitely while offline, because
 * the offline branch deliberately falls back to the snapshot.
 *
 * Lives in utils/ rather than inside AuthContext so it is testable without a
 * React renderer (the vitest harness here has none) and so the "what counts as
 * session data" decision has one home.
 */

import { setLicenceLock } from '../licence/licenceLock';
import { clearSnapshots, flushSnapshots } from './snapshotCache';
import { clearSessionScopedPreferences, flushPreferences } from './preferences';

let epoch = 0;

/** Counts sign-outs; a request records it when sent so a late answer from an old session can be dropped. */
export function sessionEpoch(): number {
  return epoch;
}

/**
 * Forget the signed-out employee's cached data.
 *
 * Awaits the durable flush rather than firing and forgetting: the point is that
 * the persisted blob is gone from disk before the app is usable again, so a
 * cold start cannot rehydrate it. Snapshot writes are normally fire-and-forget
 * because they must never block a render — a sign-out is the one moment where
 * waiting for storage is the correct trade.
 *
 * Never throws: the underlying stores already swallow their own IO errors, and
 * a failed cache wipe must not abort a sign-out.
 *
 * NOT cleared: device-level UI preferences (severity/status chips, report tab,
 * date range). See isSessionScopedPreference() for the reasoning.
 */
export async function clearSessionData(): Promise<void> {
  epoch += 1;
  // The lock belongs to the signed-out tenant; the next account must not inherit its banner.
  setLicenceLock(null);
  clearSnapshots();
  clearSessionScopedPreferences();
  await Promise.all([flushSnapshots(), flushPreferences()]);
}
