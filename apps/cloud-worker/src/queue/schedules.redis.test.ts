import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import IORedis from 'ioredis';
import { Queue } from 'bullmq';
import { registerSchedule } from './schedules.js';

/**
 * Real-Redis tier for the schedule helper. The mocked spec (schedules.test.ts) proves the call
 * order; this one proves what BullMQ does with it: a legacy `add({ repeat })` entry is removed,
 * a scheduler takes its place, and registering again on the next start does not duplicate it.
 *
 * Same shape as notification-worker.redis.test.ts: skip cleanly when Redis is unreachable.
 *
 * The legacy seeding below uses the BullMQ 5 `repeat` option, which BullMQ 6 removed. The BullMQ 6
 * pull request drops the seeding step and keeps the scheduler assertions.
 */

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
const QUEUE_NAME = `test-schedules-${process.pid}-${Date.now()}`;

let redisAvailable = false;
let connection: IORedis | undefined;
let queue: Queue | undefined;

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
  if (redisAvailable) {
    connection = new IORedis(REDIS_URL, { maxRetriesPerRequest: null });
    queue = new Queue(QUEUE_NAME, { connection });
  }
});

afterAll(async () => {
  if (queue) {
    await queue.obliterate({ force: true }).catch(() => undefined);
    await queue.close();
  }
  connection?.disconnect();
});

function skipUnlessRedis(ctx: { skip: () => void }): boolean {
  if (!redisAvailable) {
    ctx.skip();
    return false;
  }
  return true;
}

describe('registerSchedule against a real Redis', () => {
  it('replaces a legacy repeat with a scheduler and stays at one scheduler on every restart', async (ctx) => {
    if (!skipUnlessRedis(ctx) || !queue) return;

    await queue.add('tick', { n: 1 }, { repeat: { pattern: '0 3 * * *' }, jobId: 'tick-daily' });
    const before = await queue.getRepeatableJobs();
    expect(before.some((job) => job.key.includes(':'))).toBe(true);

    const spec = { id: 'tick-daily', pattern: '0 3 * * *', name: 'tick', data: { n: 1 } };
    await registerSchedule(queue, spec);
    await registerSchedule(queue, spec);

    const after = await queue.getRepeatableJobs();
    expect(after.filter((job) => job.key.includes(':'))).toEqual([]);

    const schedulers = await queue.getJobSchedulers();
    expect(schedulers).toHaveLength(1);
    expect(schedulers[0]).toMatchObject({ key: 'tick-daily', pattern: '0 3 * * *', name: 'tick' });
  });
});
