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
  'getRepeatableJobs' | 'getJobSchedulers' | 'removeRepeatableByKey' | 'upsertJobScheduler'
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
 * Remove the delayed jobs of stale chains. removeRepeatableByKey cannot reach a delayed job whose
 * repeat-set entry is already gone (an orphan), and when such an orphan comes due BullMQ creates
 * the next job with an empty repeat key. A delayed job is stale when it has repeat options and
 * either no key, or a legacy-looking key we do not register.
 */
async function removeStaleDelayed(
  queue: StaleRepeatQueue,
  knownIds: ReadonlySet<string>
): Promise<void> {
  for (const delayed of await queue.getDelayed()) {
    const key = delayed.repeatJobKey;
    if (key) {
      // The delayed job of a live legacy md5 chain is recognised by BullMQ as a scheduler job, and
      // Job.remove() throws on those. Removing the chain by its key removes that job with it.
      if (!knownIds.has(key) && looksLegacy(key)) {
        await queue.removeJobScheduler(key);
        await queue.removeRepeatableByKey(key);
      }
    } else if (delayed.opts?.repeat) {
      // An orphan has no repeat-set entry, so it can only be removed as a job. Best effort: another
      // worker may hold it at this instant, and it is then removed on a later pick-up.
      try {
        await delayed.remove();
      } catch (error) {
        if (!/locked/i.test(error instanceof Error ? error.message : String(error))) throw error;
      }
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
    await queue.removeJobScheduler(key);
    await queue.removeRepeatableByKey(key);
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
 * Register one recurring job: clear legacy repeats, then upsert the scheduler. Upserting with an
 * existing id updates that scheduler, so calling this on every start is safe.
 */
export async function registerSchedule(queue: ScheduleQueue, spec: ScheduleSpec): Promise<void> {
  await removeLegacyRepeatables(queue);
  await queue.upsertJobScheduler(
    spec.id,
    { pattern: spec.pattern },
    { name: spec.name, data: spec.data, opts: spec.opts }
  );
}
