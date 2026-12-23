import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import IORedis from 'ioredis';
import { Queue } from 'bullmq';

/**
 * The production guard end to end: createWorker() itself (the real Worker, the guard Queue it
 * builds, autorun off then run()), against a real Redis. Two stale chains and a foreign
 * scheduler share the queue with our scheduler:
 *   - two md5-named schedulers, what BullMQ 5 turned a legacy chain into, re-added by an old
 *     container after the new container's cleanup;
 *   - a scheduler with a free-form name, as another deploy's would be: it must run and survive.
 * Expected: neither stale chain ever reaches the processor, only our two schedulers' jobs run,
 * and the scheduler set holds exactly those two entries.
 *
 * Skips without Redis; fails instead when REQUIRE_REDIS=1 (see schedules.redis.test.ts).
 */

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
process.env.REDIS_URL = REDIS_URL;
const QUEUE_NAME = `test-create-worker-${process.pid}-${Date.now()}`;
const OURS = 'tick-scheduler';
const FOREIGN = 'billing-sweep-from-another-deploy';

let redisAvailable = false;
let queue: Queue | undefined;
let queueConn: IORedis | undefined;
let stop: (() => Promise<void>) | undefined;
const ran: number[] = [];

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
});

afterAll(async () => {
  await stop?.();
  if (queue) {
    await queue.obliterate({ force: true }).catch(() => undefined);
    await queue.close();
  }
  queueConn?.disconnect();
});

describe('createWorker with schedulerIds against a real Redis', () => {
  it('drops stale chains, runs registered and foreign schedulers, and starts only on run()', async (ctx) => {
    if (!redisAvailable) {
      ctx.skip();
      return;
    }
    // Imported late so the config reads REDIS_URL set above.
    const { createWorker, connectRedis, disconnectRedis } = await import('./index.js');
    const { queueConfig } = await import('../config/index.js');
    await connectRedis();
    queueConn = new IORedis(REDIS_URL, { maxRetriesPerRequest: null });
    const q = new Queue(QUEUE_NAME, { connection: queueConn, prefix: queueConfig.prefix });
    queue = q;
    const data = (n: number) => ({
      type: 'tick',
      payload: { n },
      metadata: { job_id: `j${n}`, correlation_id: 'c', max_attempts: 3 },
    });

    // State: our scheduler, another deploy's scheduler, a re-added legacy chain, an orphan chain.
    await q.upsertJobScheduler(OURS, { every: 300 }, { name: 'tick', data: data(2) });
    await q.upsertJobScheduler(FOREIGN, { every: 300 }, { name: 'tick', data: data(3) });
    // BullMQ 6 cannot write a legacy repeat, so the stale chains are seeded as the md5-named
    // schedulers BullMQ 5 turned them into on pick-up.
    const staleId = createHash('md5').update('tick:legacy-id:::every300').digest('hex');
    await q.upsertJobScheduler(staleId, { every: 300 }, { name: 'tick', data: data(1) });
    // A SECOND stale md5 scheduler of another name, as parent-feed has two (poll and licence
    // sweep): when the worker picks one, the other sits in the delayed set.
    // A start date well ahead keeps its first job DELAYED for the whole test. A long interval alone
    // was not enough: `every` aligns to a boundary, so about 2-3 % of runs landed within a second
    // of one and the job came due before the sweep.
    const staleId2 = createHash('md5').update('tack:legacy-id:::every60000').digest('hex');
    await q.upsertJobScheduler(
      staleId2,
      { every: 60_000, startDate: new Date(Date.now() + 600_000) },
      { name: 'tack', data: data(5) }
    );
    expect(
      (await q.getJobSchedulers()).filter((entry) => entry.key !== OURS && entry.key !== FOREIGN)
    ).toHaveLength(2);

    const processor = {
      process: async (payload: { n: number }) => {
        ran.push(payload.n);
        return 'ok';
      },
    } as unknown as Parameters<typeof createWorker>[1];
    const worker = createWorker(QUEUE_NAME, processor, { schedulerIds: new Set([OURS, FOREIGN]) });
    stop = async () => {
      await worker.close();
      await disconnectRedis();
    };

    // Created stopped: nothing is pulled until run().
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(ran).toHaveLength(0);
    void worker.run();

    await waitFor(() => ran.includes(2) && ran.includes(3), 8000);
    // Let the stale chains show themselves for a while.
    await new Promise((resolve) => setTimeout(resolve, 2500));

    expect(new Set(ran)).toEqual(new Set([2, 3]));
    // Sweeping the other live chain must not make any job fail (it used to throw).
    expect(await q.getFailedCount()).toBe(0);
    expect((await q.getJobSchedulers()).map((entry) => entry.key).sort()).toEqual(
      [OURS, FOREIGN].sort()
    );
    // Both of our schedulers tick every 300 ms, so at one instant their jobs can all be active and
    // nothing is delayed (a single read of 0 failed about 1 run in 10). Sample until a delayed job
    // shows up, and require every one seen to be ours.
    let sawDelayed = false;
    const strangers: string[] = [];
    await waitFor(async () => {
      for (const job of await q.getDelayed()) {
        sawDelayed = true;
        if (job.repeatJobKey !== OURS && job.repeatJobKey !== FOREIGN) {
          strangers.push(String(job.repeatJobKey));
        }
      }
      return sawDelayed;
    }, 4000);
    expect(sawDelayed).toBe(true);
    expect(strangers).toEqual([]);
  }, 40_000);
});
