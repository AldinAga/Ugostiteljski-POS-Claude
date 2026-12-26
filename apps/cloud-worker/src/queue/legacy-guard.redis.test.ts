import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import IORedis from 'ioredis';
import { Queue, Worker } from 'bullmq';
import { dropIfStaleRepeat } from './schedules.js';

/**
 * Real-Redis proof for the stale-chain guard, in the order a rolling deploy produces:
 *   1. the new container registers its scheduler;
 *   2. the OLD container (BullMQ 5), still running, puts its legacy chain back, which BullMQ 5
 *      turns into a scheduler named by the md5 hash as soon as a worker takes it;
 *   3. two new-code workers pull jobs from the queue.
 * Without the guard that chain lives on and every tick runs twice. Expected here: the stale job
 * never runs, its scheduler leaves the scheduler set and the delayed set, and our scheduler's job,
 * which has the SAME job name, keeps running.
 *
 * Skips without Redis; fails instead when REQUIRE_REDIS=1 (see schedules.redis.test.ts).
 */

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
const QUEUE_NAME = `test-legacy-guard-${process.pid}-${Date.now()}`;
const SCHEDULER_ID = 'tick-scheduler';
const KNOWN_IDS = new Set([SCHEDULER_ID]);
// The shape BullMQ 5 gives a legacy repeat once a worker has picked it up: a 32-hex scheduler id.
const STALE_ID = createHash('md5').update('tick:legacy-id:::every300').digest('hex');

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

    // 1. New container: its scheduler.
    await q.upsertJobScheduler(SCHEDULER_ID, { every: 300 }, { name: 'tick', data: { n: 2 } });

    // 2. Old container, still running: its legacy chain is back, as the md5-named scheduler BullMQ 5
    // turns it into on pick-up (BullMQ 6 cannot write a legacy repeat, so it is seeded as that).
    await q.upsertJobScheduler(STALE_ID, { every: 300 }, { name: 'tick', data: { n: 1 } });
    expect((await q.getJobSchedulers()).length).toBe(2);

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

    // Nothing but our scheduler is left among the schedulers or the delayed jobs.
    expect((await q.getJobSchedulers()).map((entry) => entry.key)).toEqual([SCHEDULER_ID]);
    const delayed = await q.getDelayed();
    expect(delayed.length).toBeGreaterThanOrEqual(1);
    expect(delayed.every((job) => job.repeatJobKey === SCHEDULER_ID)).toBe(true);
  }, 30_000);
});
