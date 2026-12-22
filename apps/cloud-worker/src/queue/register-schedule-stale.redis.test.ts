import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import IORedis from 'ioredis';
import { Queue, Worker } from 'bullmq';
import { registerSchedule } from './schedules.js';

/**
 * Real-Redis proof that registerSchedule() leaves exactly its own scheduler behind at start-up,
 * when the queue still holds a legacy chain from an older release.
 *
 * Seen on staging: crash-report-prune had `crash-report-prune-daily` plus an md5 key from the old
 * `queue.add(..., { repeat })` form, and two delayed jobs. BullMQ 5 turns an md5 legacy key into a
 * job scheduler (it gets an iteration count) as soon as any worker picks the chain up, so the
 * "no iteration count means legacy" filter in removeLegacyRepeatables() kept it, and the chain
 * outlived every restart.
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

async function waitFor(check: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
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

describe('registerSchedule against a queue that still holds a legacy chain', () => {
  it('removes an md5 legacy chain that a worker already turned into a scheduler', async (ctx) => {
    if (!redisAvailable) {
      ctx.skip();
      return;
    }
    const queue = makeQueue('md5');
    // The old release: legacy repeat, md5 key.
    await queue.add('prune', { n: 1 }, { repeat: { every: 200 } });
    const [legacy] = await queue.getRepeatableJobs();
    expect(legacy?.key).toMatch(/^[0-9a-f]{32}$/);

    // A worker (the old container, or this one before its restart) picks it up once. From then on
    // BullMQ holds the md5 key as a job scheduler with an iteration count.
    const worker = new Worker(`${BASE}-md5`, async () => undefined, { connection: connect() });
    const converted = await waitFor(async () => {
      const found = (await queue.getJobSchedulers()).find((s) => s.key === legacy!.key);
      return found?.iterationCount !== undefined;
    }, 8000);
    await worker.close();
    expect(converted).toBe(true);

    await registerSchedule(queue, SPEC);

    expect((await queue.getRepeatableJobs()).map((entry) => entry.key)).toEqual([SCHEDULER_ID]);
    const delayed = await queue.getDelayed();
    expect(delayed.map((job) => job.repeatJobKey)).toEqual([SCHEDULER_ID]);
  }, 30_000);

  it('removes a concat-key legacy chain together with its delayed job', async (ctx) => {
    if (!redisAvailable) {
      ctx.skip();
      return;
    }
    const queue = makeQueue('concat');
    const concat = 'prune:legacy-id::UTC:every3600000';
    await queue.add(
      'prune',
      { n: 1 },
      { repeat: { every: 3_600_000, startDate: Date.now() + 600_000, key: concat } }
    );
    expect((await queue.getDelayed()).map((job) => job.repeatJobKey)).toEqual([concat]);

    await registerSchedule(queue, SPEC);

    expect((await queue.getRepeatableJobs()).map((entry) => entry.key)).toEqual([SCHEDULER_ID]);
    expect((await queue.getDelayed()).map((job) => job.repeatJobKey)).toEqual([SCHEDULER_ID]);
  }, 20_000);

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

    expect((await queue.getRepeatableJobs()).map((entry) => entry.key).sort()).toEqual([
      'parent-feed-poll',
      'parent-licence-sweep',
    ]);
    expect((await queue.getDelayed()).map((job) => job.repeatJobKey).sort()).toEqual([
      'parent-feed-poll',
      'parent-licence-sweep',
    ]);
  }, 20_000);
});
