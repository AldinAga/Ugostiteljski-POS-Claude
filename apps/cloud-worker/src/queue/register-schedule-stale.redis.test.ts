import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import IORedis from 'ioredis';
import { Queue } from 'bullmq';
import { registerSchedule } from './schedules.js';

/**
 * Real-Redis proof that registerSchedule() leaves exactly its own scheduler behind at start-up,
 * when the queue still holds a stale chain from an older release.
 *
 * Seen on staging under BullMQ 5: crash-report-prune had `crash-report-prune-daily` plus an md5 key
 * from the old `queue.add(..., { repeat })` form, and two delayed jobs. BullMQ 5 turns an md5 legacy
 * key into a job scheduler as soon as any worker picks the chain up, and the chain outlived every
 * restart. BullMQ 6 can no longer create a legacy repeat, so the test seeds that scheduler directly.
 *
 * Skips without Redis; fails instead when REQUIRE_REDIS=1 (see schedules.redis.test.ts).
 */

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
const BASE = `test-register-stale-${process.pid}-${Date.now()}`;
const SCHEDULER_ID = 'crash-report-prune-daily';
const SPEC = {
  id: SCHEDULER_ID,
  pattern: '0 3 * * *',
  name: 'prune',
  data: { type: 'prune' },
};

let redisAvailable = false;
const connections: IORedis[] = [];
const queues: Queue[] = [];

function connect(): IORedis {
  const connection = new IORedis(REDIS_URL, { maxRetriesPerRequest: null });
  connections.push(connection);
  return connection;
}

function makeQueue(suffix: string): Queue {
  const queue = new Queue(`${BASE}-${suffix}`, { connection: connect() });
  queues.push(queue);
  return queue;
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
  for (const queue of queues) {
    await queue.obliterate({ force: true }).catch(() => undefined);
    await queue.close();
  }
  connections.forEach((connection) => connection.disconnect());
});

describe('registerSchedule against a queue that still holds a stale md5 scheduler', () => {
  it('removes an md5-named scheduler BullMQ 5 made from a legacy chain, with its delayed job', async (ctx) => {
    if (!redisAvailable) {
      ctx.skip();
      return;
    }
    const queue = makeQueue('md5');
    // What BullMQ 5 left in Redis for a legacy md5 repeat once a worker picked it up: a scheduler
    // named by the hash. BullMQ 6 cannot write a legacy repeat, so it is seeded as the scheduler.
    const staleKey = createHash('md5')
      .update('prune:crash-report-prune-daily:::0 3 * * *')
      .digest('hex');
    await queue.upsertJobScheduler(staleKey, { every: 200 }, { name: 'prune', data: { n: 1 } });
    expect((await queue.getJobSchedulers()).map((s) => s.key)).toEqual([staleKey]);

    await registerSchedule(queue, SPEC);

    expect((await queue.getJobSchedulers()).map((s) => s.key)).toEqual([SCHEDULER_ID]);
    const delayed = await queue.getDelayed();
    expect(delayed.map((job) => job.repeatJobKey)).toEqual([SCHEDULER_ID]);
  }, 30_000);

  it('keeps a sibling scheduler on the same queue and is idempotent', async (ctx) => {
    if (!redisAvailable) {
      ctx.skip();
      return;
    }
    const queue = makeQueue('sibling');
    // parent-feed has two schedulers on one queue; registering one must not touch the other.
    await registerSchedule(queue, { ...SPEC, id: 'parent-feed-poll' });
    await registerSchedule(queue, { ...SPEC, id: 'parent-licence-sweep' });
    await registerSchedule(queue, { ...SPEC, id: 'parent-feed-poll' });

    expect((await queue.getJobSchedulers()).map((entry) => entry.key).sort()).toEqual([
      'parent-feed-poll',
      'parent-licence-sweep',
    ]);
    expect((await queue.getDelayed()).map((job) => job.repeatJobKey).sort()).toEqual([
      'parent-feed-poll',
      'parent-licence-sweep',
    ]);
  }, 20_000);
});
