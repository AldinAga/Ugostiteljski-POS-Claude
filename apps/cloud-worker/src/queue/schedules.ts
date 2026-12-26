/**
 * Recurring jobs through BullMQ Job Schedulers.
 *
 * BullMQ 6 removed the old `queue.add(name, data, { repeat })` form and the calls that read and
 * removed legacy repeat entries (`getRepeatableJobs`, `removeRepeatableByKey`). Redis was cleaned of
 * legacy entries by the BullMQ 5 release that preceded this one (removeLegacyRepeatables, then in
 * this file), so what is left to guard against is smaller: BullMQ 5 turned a legacy md5 repeat key
 * into a job scheduler named by the hash as soon as a worker picked it up, so an md5-named scheduler
 * that this process does not register is a converted legacy chain and still has to go.
 */

import type { Queue } from 'bullmq';

/**
 * The part of a BullMQ Queue this module uses. Typed from the real class (any payload type) so
 * every queue in the registry fits, and a test passes a small double through a cast.
 */
type AnyQueue = Queue<any, any, string>; // eslint-disable-line @typescript-eslint/no-explicit-any
export type ScheduleQueue = Pick<
  AnyQueue,
  'getJobSchedulers' | 'removeJobScheduler' | 'getDelayed' | 'upsertJobScheduler'
>;

/** What the stale-chain guard needs from a Queue. */
export type StaleRepeatQueue = Pick<AnyQueue, 'removeJobScheduler' | 'getDelayed'>;

/**
 * The key shapes BullMQ 5 wrote for a legacy repeat: the md5 hash, or name:id:endDate:tz:pattern.
 * A heuristic on the key shape only: BullMQ itself also probes the scheduler metadata for keys with
 * four or more colons, which this does not. It is safe because every caller checks the ids this
 * process registers first, so one of our own ids never reaches it.
 */
function looksLegacy(key: string): boolean {
  return /^[0-9a-f]{32}$/.test(key) || key.split(':').length >= 5;
}

interface RepeatJobLike {
  repeatJobKey?: string;
}

/**
 * BullMQ's "... because it is locked by another worker" error, matched on its text because it has
 * no error class or code to test. The phrase is deliberately the whole clause: a bare "locked" would
 * also swallow "blocked" or "unlocked" from an unrelated failure. If a BullMQ release rewords it,
 * the sweep starts throwing for a job another worker holds: loud, not silent. The test pins the
 * wording of the installed version.
 */
export function isLockedError(error: unknown): boolean {
  return /is locked by another worker/i.test(
    error instanceof Error ? error.message : String(error)
  );
}

/** Remove one stale chain: its scheduler record, which also drops its next delayed job. */
async function removeChain(queue: StaleRepeatQueue, key: string): Promise<void> {
  await queue.removeJobScheduler(key);
}

/**
 * Remove the delayed jobs of stale chains. A delayed job is stale when its repeat key is a
 * legacy-looking one this process does not register.
 *
 * The chain is removed FIRST and the job second: Job.remove() on the delayed job of a live
 * scheduler throws ("belongs to a job scheduler"), and is a plain job once the scheduler is gone.
 * Best effort: another worker may hold the job at this instant ("locked"); it is then dropped by the
 * guard when it comes due, since its key is not registered.
 */
async function removeStaleDelayed(
  queue: StaleRepeatQueue,
  knownIds: ReadonlySet<string>
): Promise<void> {
  for (const delayed of await queue.getDelayed()) {
    const key = delayed.repeatJobKey;
    if (!key || knownIds.has(key) || !looksLegacy(key)) continue;
    await removeChain(queue, key);
    try {
      await delayed.remove();
    } catch (error) {
      if (!isLockedError(error)) throw error;
    }
  }
}

/**
 * Stop a stale chain the moment a worker picks one of its jobs up. Returns true when the job
 * belongs to a repeat key this process does not register and must NOT be run.
 *
 * Cleaning at start is not enough: an old container still draining during a rolling deploy can pick
 * up a delayed job of a chain that start-up just removed. Only the ids in `knownIds` (the ones
 * registerSchedule creates) may run. A legacy-looking key outside them is removed, together with the
 * next job that pick-up just scheduled. A job with no repeat key, or a free-form key, passes.
 */
export async function dropIfStaleRepeat(
  queue: StaleRepeatQueue,
  job: RepeatJobLike,
  knownIds: ReadonlySet<string>
): Promise<boolean> {
  const key = job.repeatJobKey;
  if (!key || knownIds.has(key)) return false;
  // A free-form name is a scheduler from a newer or older deploy sharing this queue during a
  // rolling deploy or rollback. It is a real job: run it, never delete its schedule.
  if (!looksLegacy(key)) return false;
  await removeChain(queue, key);
  await removeStaleDelayed(queue, knownIds);
  return true;
}

export interface ScheduleSpec {
  /** Stable id of the scheduler. */
  id: string;
  /** Cron pattern. Must be a literal in code, never user input (see docs/security/audit-exceptions.md). */
  pattern: string;
  /** Name of the jobs the scheduler creates; the worker routes on it. */
  name: string;
  data: unknown;
  opts?: { removeOnComplete?: boolean; removeOnFail?: number };
}

/**
 * Remove stale chains: an md5-named scheduler that is not `knownId` is a legacy repeat BullMQ 5
 * converted when a worker picked it up. Any other scheduler on the queue (parent-feed has two, and
 * an id may hold colons) is known and left alone. Also removes the delayed jobs the stale chains
 * left behind.
 */
async function removeStaleChains(queue: ScheduleQueue, knownId: string): Promise<void> {
  const known = new Set([knownId]);
  const stale: string[] = [];
  for (const scheduler of await queue.getJobSchedulers()) {
    if (scheduler.key === knownId) continue;
    if (/^[0-9a-f]{32}$/.test(scheduler.key)) stale.push(scheduler.key);
    else known.add(scheduler.key);
  }
  for (const key of stale) await removeChain(queue, key);
  await removeStaleDelayed(queue, known);
}

/**
 * Register one recurring job: clear stale chains, then upsert the scheduler. Upserting with an
 * existing id updates that scheduler, so calling this on every start is safe.
 */
export async function registerSchedule(queue: ScheduleQueue, spec: ScheduleSpec): Promise<void> {
  await removeStaleChains(queue, spec.id);
  await queue.upsertJobScheduler(
    spec.id,
    { pattern: spec.pattern },
    { name: spec.name, data: spec.data, opts: spec.opts }
  );
}
