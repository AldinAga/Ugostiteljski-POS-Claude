import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import IORedis from 'ioredis';
import { Queue, Worker } from 'bullmq';
import { dropIfStaleRepeat, removeLegacyRepeatables } from './schedules.js';

/**
 * Real-Redis proof for the stale-repeat guard, in the order a rolling deploy produces:
 *   1. the new container cleans start-up state (removeLegacyRepeatables) next to its scheduler;
 *   2. the OLD container, still running, re-adds its legacy repeat (queue.add with `repeat`);
 *   3. two new-code workers pull jobs from the queue.
 * BullMQ 5 re-schedules a legacy job as soon as a worker takes it, and turns an md5 legacy key
 * into a scheduler named by the hash, so without the guard that chain lives on and every tick
 * runs twice. Expected here: the legacy job never runs, its chain leaves the repeat set and the
 * delayed set, and the scheduler's job, which has the SAME job name, keeps running.
 *
 * Skips without Redis; fails instead when REQUIRE_REDIS=1 (see schedules.redis.test.ts).
 */

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
const QUEUE_NAME = `test-legacy-guard-${process.pid}-${Date.now()}`;
const SCHEDULER_ID = 'tick-scheduler';
const KNOWN_IDS = new Set([SCHEDULER_ID]);

let redisAvailable = false;
const connections: IORedis[] = [];
let queue: Queue | undefined;
const workers: Worker[] = [];

const ran: number[] = [];
let dropped = 0;

async function waitFor(check: () => boolean | Promise<boolean>, ms: number): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function connect(): IORedis {
  const connection = new IORedis(REDIS_URL, { maxRetriesPerRequest: null });
  connections.push(connection);
  return connection;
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
  if (redisAvailable) queue = new Queue(QUEUE_NAME, { connection: connect() });
});

afterAll(async () => {
  await Promise.all(workers.map((worker) => worker.close()));
  if (queue) {
    await queue.obliterate({ force: true }).catch(() => undefined);
    await queue.close();
  }
  connections.forEach((connection) => connection.disconnect());
});

describe('dropIfStaleRepeat against a real Redis', () => {
  it('kills a legacy chain re-added by an old container and keeps the scheduler running', async (ctx) => {
    if (!redisAvailable || !queue) {
      ctx.skip();
      return;
    }
    const q = queue;

    // 1. New container: its scheduler plus the start-up cleanup (nothing legacy is there yet).
    await q.upsertJobScheduler(SCHEDULER_ID, { every: 300 }, { name: 'tick', data: { n: 2 } });
    expect(await removeLegacyRepeatables(q)).toBe(0);

    // 2. Old container, still running: re-adds the legacy chain AFTER the cleanup.
    await q.add('tick', { n: 1 }, { repeat: { every: 300 } });
    expect((await q.getRepeatableJobs()).length).toBe(2);

    // 3. Two new-code workers on the same queue, as two containers would be.
    for (let i = 0; i < 2; i += 1) {
      workers.push(
        new Worker(
          QUEUE_NAME,
          async (job) => {
            if (await dropIfStaleRepeat(q, job, KNOWN_IDS)) {
              dropped += 1;
              return;
            }
            ran.push((job.data as { n: number }).n);
          },
          { connection: connect() }
        )
      );
    }

    await waitFor(() => dropped >= 1 && ran.length >= 3, 8000);
    expect(dropped).toBeGreaterThanOrEqual(1);
    expect(ran.length).toBeGreaterThanOrEqual(3);

    // The chain is dead: no further stale pick-ups, however long we wait.
    const droppedThen = dropped;
    const ranThen = ran.length;
    await waitFor(() => ran.length >= ranThen + 3, 5000);
    expect(ran.length).toBeGreaterThan(ranThen);
    expect(dropped).toBe(droppedThen);

    // Only the scheduler's job ever ran, though both chains used the job name 'tick'.
    expect(new Set(ran)).toEqual(new Set([2]));

    // Nothing but our scheduler is left in the repeat set or among the delayed jobs.
    expect((await q.getRepeatableJobs()).map((entry) => entry.key)).toEqual([SCHEDULER_ID]);
    const delayed = await q.getDelayed();
    expect(delayed.length).toBeGreaterThanOrEqual(1);
    expect(delayed.every((job) => job.repeatJobKey === SCHEDULER_ID)).toBe(true);
  }, 30_000);

  it('removes a concat-key chain (older BullMQ) together with its delayed job', async (ctx) => {
    if (!redisAvailable) {
      ctx.skip();
      return;
    }
    // Own queue and no workers, so nothing else touches the chain. `repeat.key` makes BullMQ store
    // the name:id:endDate:tz:pattern form older 5.x versions wrote; the start date far ahead keeps
    // its first job delayed for the whole test.
    const concatQueue = new Queue(`${QUEUE_NAME}-concat`, { connection: connect() });
    try {
      const concat = 'tick:legacy-id::UTC:every3600000';
      await concatQueue.add(
        'tick',
        { n: 9 },
        { repeat: { every: 3_600_000, startDate: Date.now() + 600_000, key: concat } }
      );
      expect((await concatQueue.getRepeatableJobs()).map((entry) => entry.key)).toEqual([concat]);
      expect((await concatQueue.getDelayed()).map((job) => job.repeatJobKey)).toEqual([concat]);

      // A worker picked this chain up: the guard must remove it, entry and delayed job alike.
      expect(await dropIfStaleRepeat(concatQueue, { repeatJobKey: concat }, KNOWN_IDS)).toBe(true);

      expect(await concatQueue.getRepeatableJobs()).toEqual([]);
      // For a concat key neither removeRepeatableByKey nor removeJobScheduler deletes the delayed
      // job (in either order), so it is gone only because the guard removes it itself.
      expect(await concatQueue.getDelayed()).toEqual([]);
    } finally {
      await concatQueue.obliterate({ force: true }).catch(() => undefined);
      await concatQueue.close();
    }
  }, 20_000);
});
