import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import IORedis from 'ioredis';
import { Queue, Worker } from 'bullmq';
import { dropIfLegacyRepeat } from './schedules.js';

/**
 * Real-Redis proof for the legacy guard. The scenario that reached staging: a legacy repeat
 * (queue.add with `repeat`) is still in Redis when a worker starts pulling jobs. BullMQ 5
 * re-schedules a legacy job the moment a worker takes it, so without the guard that one pick-up
 * revives the chain and every tick runs twice, once as the legacy job and once as the scheduler's.
 *
 * Here a real Worker runs the same first step as createWorker() (dropIfLegacyRepeat) against a
 * queue that holds both a legacy repeat (data n=1) and a scheduler (data n=2). Expected: the
 * legacy job is never run, its chain is gone from the repeat set and from the delayed set, and
 * the scheduler keeps running.
 *
 * Skips without Redis; fails instead when REQUIRE_REDIS=1 (see schedules.redis.test.ts).
 */

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
const QUEUE_NAME = `test-legacy-guard-${process.pid}-${Date.now()}`;
const SCHEDULER_ID = 'tick-scheduler';

let redisAvailable = false;
let queueConn: IORedis | undefined;
let workerConn: IORedis | undefined;
let queue: Queue | undefined;
let worker: Worker | undefined;

const ran: number[] = [];
let dropped = 0;

async function waitFor(check: () => boolean | Promise<boolean>, ms: number): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

beforeAll(async () => {
  const probe = new IORedis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
  try {
    await probe.connect();
    await probe.ping();
    redisAvailable = true;
  } catch {
    redisAvailable = false;
  } finally {
    probe.disconnect();
  }
  if (!redisAvailable && process.env.REQUIRE_REDIS === '1') {
    throw new Error(`REQUIRE_REDIS=1 but Redis is not reachable at ${REDIS_URL}`);
  }
  if (redisAvailable) {
    queueConn = new IORedis(REDIS_URL, { maxRetriesPerRequest: null });
    workerConn = new IORedis(REDIS_URL, { maxRetriesPerRequest: null });
    queue = new Queue(QUEUE_NAME, { connection: queueConn });
  }
});

afterAll(async () => {
  await worker?.close();
  if (queue) {
    await queue.obliterate({ force: true }).catch(() => undefined);
    await queue.close();
  }
  queueConn?.disconnect();
  workerConn?.disconnect();
});

describe('dropIfLegacyRepeat against a real Redis', () => {
  it('kills a legacy repeat chain at pick-up and leaves the scheduler running', async (ctx) => {
    if (!redisAvailable || !queue || !workerConn) {
      ctx.skip();
      return;
    }
    const q = queue;

    // The state of an upgraded Redis: a legacy repeat chain, plus the new scheduler.
    await q.add('tick', { n: 1 }, { repeat: { every: 300 } });
    await q.upsertJobScheduler(SCHEDULER_ID, { every: 300 }, { name: 'tick', data: { n: 2 } });

    worker = new Worker(
      QUEUE_NAME,
      async (job) => {
        if (await dropIfLegacyRepeat(q, job)) {
          dropped += 1;
          return;
        }
        ran.push((job.data as { n: number }).n);
      },
      { connection: workerConn }
    );

    await waitFor(() => dropped >= 1 && ran.length >= 3, 8000);
    expect(dropped).toBeGreaterThanOrEqual(1);
    expect(ran.length).toBeGreaterThanOrEqual(3);

    // The chain is dead: no further legacy pick-ups, however long we wait.
    const droppedThen = dropped;
    const ranThen = ran.length;
    await waitFor(() => ran.length >= ranThen + 3, 5000);
    expect(ran.length).toBeGreaterThan(ranThen);
    expect(dropped).toBe(droppedThen);

    // Only the scheduler's job ever ran.
    expect(new Set(ran)).toEqual(new Set([2]));

    // Nothing legacy is left in the repeat set or among the delayed jobs.
    const schedulerKeys = new Set(
      (await q.getJobSchedulers())
        .filter((scheduler) => scheduler.iterationCount !== undefined)
        .map((scheduler) => scheduler.key)
    );
    expect(schedulerKeys).toEqual(new Set([SCHEDULER_ID]));
    const repeatEntries = await q.getRepeatableJobs();
    expect(repeatEntries.filter((entry) => !schedulerKeys.has(entry.key))).toEqual([]);
    const delayed = await q.getDelayed();
    expect(delayed.length).toBeGreaterThanOrEqual(1);
    expect(delayed.every((job) => job.repeatJobKey === SCHEDULER_ID)).toBe(true);
  }, 30_000);
});
