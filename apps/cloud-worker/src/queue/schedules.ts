/**
 * Recurring jobs through BullMQ Job Schedulers.
 *
 * BullMQ 6 removed the old `queue.add(name, data, { repeat })` form, and a worker that meets a
 * legacy repeat entry in Redis fails on it. Schedulers (`upsertJobScheduler`) exist in BullMQ 5
 * too, so this module can ship first and the major bump follows on a Redis that holds only
 * schedulers.
 *
 * Legacy repeats and schedulers live in the SAME sorted set (`<prefix>:<queue>:repeat`), and a
 * legacy key is either the old `name:id:endDate:tz:pattern` string or an md5 hash of it, so the
 * shape of the key cannot tell them apart. What can: only a scheduler has an iteration count
 * (`ic`) in its metadata hash, which `getJobSchedulers()` returns as `iterationCount`. Anything
 * in the repeat set without one is legacy.
 */

import type { Queue } from 'bullmq';

/**
 * The part of a BullMQ Queue this module uses. Typed from the real class (any payload type) so
 * every queue in the registry fits, and a test passes a small double through a cast.
 */
type AnyQueue = Queue<any, any, string>; // eslint-disable-line @typescript-eslint/no-explicit-any
export type ScheduleQueue = Pick<
  AnyQueue,
  | 'getRepeatableJobs'
  | 'getJobSchedulers'
  | 'removeRepeatableByKey'
  | 'removeJobScheduler'
  | 'getDelayed'
  | 'upsertJobScheduler'
>;

/** What the stale-repeat guard needs from a Queue. */
export type StaleRepeatQueue = Pick<
  AnyQueue,
  'removeJobScheduler' | 'removeRepeatableByKey' | 'getDelayed'
>;

/**
 * The two legacy key forms BullMQ 5 writes: the md5 hash, or name:id:endDate:tz:pattern. A
 * heuristic on the key shape only: BullMQ itself also probes the scheduler metadata for keys with
 * four or more colons (worker.js), which this does not. It is safe because every caller checks the
 * ids this process registers first, so one of our own ids never reaches it.
 */
function looksLegacy(key: string): boolean {
  return /^[0-9a-f]{32}$/.test(key) || key.split(':').length >= 5;
}

interface RepeatJobLike {
  repeatJobKey?: string;
  opts?: { repeat?: unknown };
}

/**
 * BullMQ's "... because it is locked by another worker" error, matched on its text because it has
 * no error class or code to test. The phrase is deliberately the whole clause: a bare "locked" would
 * also swallow "blocked" or "unlocked" from an unrelated failure. If a BullMQ release rewords it,
 * the sweep starts throwing for an orphan another worker holds: loud, not silent. The test pins the
 * wording of the installed version.
 */
export function isLockedError(error: unknown): boolean {
  return /is locked by another worker/i.test(
    error instanceof Error ? error.message : String(error)
  );
}

/**
 * Remove one stale chain by its repeat key: its repeat-set entry, and the scheduler record BullMQ
 * makes out of an md5 key once a worker has picked it up. Measured on BullMQ 5.81.3: for an md5 key
 * this also removes the chain's delayed job, in either call order; for a name:id:endDate:tz:pattern
 * key it removes only the entry and leaves the delayed job behind, in either order. The caller
 * therefore removes the delayed job itself afterwards (see removeStaleDelayed).
 */
async function removeChain(queue: StaleRepeatQueue, key: string): Promise<void> {
  await queue.removeRepeatableByKey(key);
  await queue.removeJobScheduler(key);
}

/**
 * Remove the delayed jobs of stale chains. A delayed job is stale when it has repeat options and
 * either no key (an orphan: its repeat-set entry is gone, and when it comes due BullMQ creates the
 * next job with an empty key), or a legacy-looking key we do not register.
 *
 * A keyed one has its chain removed FIRST and the job second. Job.remove() on the delayed job of a
 * live md5 chain throws ("belongs to a job scheduler"), because the key is still in the repeat set;
 * once the entry is gone it is a plain job, and for a concat-form chain it is the only way to remove
 * the job that removeChain leaves behind (nothing else deletes it). For a concat key Job.remove()
 * passes even before the chain is removed: BullMQ's isJobSchedulerJob compares the job id
 * repeat:<md5 of the key>:<ms> with repeat:<the key itself>:<ms>, which never match. Removing a job
 * that removeChain already deleted is a no-op.
 * Best effort: another worker may hold the job at this instant ("locked"); it is then dropped by the
 * guard when it comes due, since its key is not registered.
 */
async function removeStaleDelayed(
  queue: StaleRepeatQueue,
  knownIds: ReadonlySet<string>
): Promise<void> {
  for (const delayed of await queue.getDelayed()) {
    const key = delayed.repeatJobKey;
    const stale = key ? !knownIds.has(key) && looksLegacy(key) : Boolean(delayed.opts?.repeat);
    if (!stale) continue;
    if (key) await removeChain(queue, key);
    try {
      await delayed.remove();
    } catch (error) {
      if (!isLockedError(error)) throw error;
    }
  }
}

/**
 * Stop a stale repeat chain the moment a worker picks one of its jobs up. Returns true when the
 * job belongs to a repeat key this process does not register and must NOT be run.
 *
 * Cleaning at start is not enough. BullMQ 5 re-schedules a legacy repeat job as soon as a worker
 * takes it, before the processor runs, and for a legacy key without colons (the md5 form) it even
 * turns the entry into a job scheduler named by the hash. So one pick-up after the start-up
 * cleanup (an old container still draining during a rolling deploy) re-creates the key and the
 * next delayed job, and the chain keeps itself alive next to our scheduler: every tick runs
 * twice. By the time the processor runs the stale entry can look exactly like a scheduler, so the
 * only reliable test is the id: only the ids in `knownIds` (the ones registerSchedule creates)
 * may run. Anything else is removed both ways (as a scheduler and as a legacy key), which also
 * removes the next job that pick-up just scheduled. A job with no repeat key passes untouched.
 */
export async function dropIfStaleRepeat(
  queue: StaleRepeatQueue,
  job: RepeatJobLike,
  knownIds: ReadonlySet<string>
): Promise<boolean> {
  const key = job.repeatJobKey;
  if (key) {
    if (knownIds.has(key)) return false;
    // A free-form name is a scheduler from a newer or older deploy sharing this queue during a
    // rolling deploy or rollback. It is a real job: run it, never delete its schedule.
    if (!looksLegacy(key)) return false;
    await removeChain(queue, key);
  } else if (!job.opts?.repeat) {
    return false;
  }
  // No key but repeat options is an orphan: the previous pick-up lost its repeat-set entry.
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
 * Remove legacy repeatable jobs from a queue. Returns how many were removed.
 *
 * Idempotent: once nothing legacy is left it only reads. A failed removal propagates, so a start
 * that could not clean up stops instead of leaving a repeat that BullMQ 6 cannot read.
 */
export async function removeLegacyRepeatables(queue: ScheduleQueue): Promise<number> {
  const schedulerIds = new Set(
    (await queue.getJobSchedulers())
      .filter((scheduler) => scheduler?.iterationCount !== undefined)
      .map((scheduler) => scheduler.key)
  );
  const legacy = (await queue.getRepeatableJobs()).filter((job) => !schedulerIds.has(job.key));
  for (const job of legacy) {
    await queue.removeRepeatableByKey(job.key);
  }
  return legacy.length;
}

/**
 * Remove legacy chains that removeLegacyRepeatables() keeps on purpose: an md5 legacy key that a
 * worker already picked up is a job scheduler with an iteration count by then, so the "no iteration
 * count means legacy" test cannot see it (staging crash-report-prune: its own scheduler plus an md5
 * key from the old repeat form). BullMQ converts only the md5 form (a key without colons), so an
 * md5-shaped scheduler id that is not `knownId` is a converted legacy chain. Any other scheduler
 * on the queue (parent-feed has two, and an id may hold colons) is known and left alone. Also
 * removes the delayed jobs the stale chains left behind, which removeLegacyRepeatables() does not
 * touch.
 */
async function removeStaleChains(queue: ScheduleQueue, knownId: string): Promise<void> {
  const known = new Set([knownId]);
  const stale: string[] = [];
  for (const scheduler of await queue.getJobSchedulers()) {
    if (scheduler?.iterationCount === undefined || scheduler.key === knownId) continue;
    if (/^[0-9a-f]{32}$/.test(scheduler.key)) stale.push(scheduler.key);
    else known.add(scheduler.key);
  }
  for (const key of stale) await removeChain(queue, key);
  await removeStaleDelayed(queue, known);
}

/**
 * Register one recurring job: clear legacy repeats, then upsert the scheduler. Upserting with an
 * existing id updates that scheduler, so calling this on every start is safe.
 */
export async function registerSchedule(queue: ScheduleQueue, spec: ScheduleSpec): Promise<void> {
  await removeLegacyRepeatables(queue);
  await removeStaleChains(queue, spec.id);
  await queue.upsertJobScheduler(
    spec.id,
    { pattern: spec.pattern },
    { name: spec.name, data: spec.data, opts: spec.opts }
  );
}
