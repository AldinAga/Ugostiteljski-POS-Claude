/**
 * Recurring jobs through BullMQ Job Schedulers.
 *
 * BullMQ 6 removed the old `queue.add(name, data, { repeat })` form, and a worker that meets a
 * legacy repeat key in Redis fails on it. Schedulers (`upsertJobScheduler`) exist in BullMQ 5 too,
 * so this module can ship first and the major bump follows on a Redis that already holds only
 * schedulers.
 *
 * A legacy repeat key looks like `name:id:endDate:tz:pattern`, so it always contains a colon. Our
 * scheduler ids never do. That is the only thing telling the two apart here, which is why every id
 * passed to `registerSchedule` must stay colon-free (checked below).
 */

import type { Queue } from 'bullmq';

/**
 * The part of a BullMQ Queue this module uses. Typed from the real class (any payload type) so
 * every queue in the registry fits, and a test passes a small double through a cast.
 */
type AnyQueue = Queue<any, any, string>; // eslint-disable-line @typescript-eslint/no-explicit-any
export type ScheduleQueue = Pick<
  AnyQueue,
  'getRepeatableJobs' | 'removeRepeatableByKey' | 'upsertJobScheduler'
>;

export interface ScheduleSpec {
  /** Stable id of the scheduler. No colon: see the module comment. */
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
 * Idempotent: once nothing legacy is left it only reads.
 */
export async function removeLegacyRepeatables(queue: ScheduleQueue): Promise<number> {
  const legacy = (await queue.getRepeatableJobs()).filter((job) => job.key.includes(':'));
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
  if (spec.id.includes(':')) {
    throw new Error(`Scheduler id must not contain a colon: ${spec.id}`);
  }
  await removeLegacyRepeatables(queue);
  await queue.upsertJobScheduler(
    spec.id,
    { pattern: spec.pattern },
    { name: spec.name, data: spec.data, opts: spec.opts }
  );
}
