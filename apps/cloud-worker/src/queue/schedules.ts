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
export type StaleRepeatQueue = Pick<AnyQueue, 'removeJobScheduler' | 'removeRepeatableByKey'>;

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
  job: { repeatJobKey?: string },
  knownIds: ReadonlySet<string>
): Promise<boolean> {
  const key = job.repeatJobKey;
  if (!key || knownIds.has(key)) return false;
  await queue.removeJobScheduler(key);
  await queue.removeRepeatableByKey(key);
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
