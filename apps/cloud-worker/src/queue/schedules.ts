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
