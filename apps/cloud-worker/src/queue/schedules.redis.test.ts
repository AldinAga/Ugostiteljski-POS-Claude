import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import IORedis from 'ioredis';
import { Queue } from 'bullmq';
import { registerSchedule } from './schedules.js';

/**
 * Real-Redis tier for the schedule helper. The mocked spec (schedules.test.ts) proves the call
 * order; this one proves what BullMQ does with it: a stale md5-named scheduler is removed together
 * with its delayed job, a scheduler takes its place with the right name, data and retry options,
 * and registering again on the next start does not duplicate it.
 *
 * Same shape as notification-worker.redis.test.ts: skip cleanly when Redis is unreachable. CI
 * runs it only where a Redis service and REDIS_URL exist, so a green run elsewhere proves nothing
 * about this file; check that it reports as run, not skipped.
 */

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
const QUEUE_NAME = `test-schedules-${process.pid}-${Date.now()}`;

// The real job name has a colon in it (JOB_TYPES.CRASH_REPORT_PRUNE), which is what makes the
// legacy key shape awkward; seed with it rather than a colon-free stand-in.
const JOB_NAME = 'crash-report:prune';
const DATA = { type: JOB_NAME, payload: {} };
// Same attempts/backoff shape createQueue() sets; a bare Queue has none, and a scheduler job must
// still inherit them or a failed prune would never retry.
const DEFAULT_JOB_OPTIONS = { attempts: 3, backoff: { type: 'exponential', delay: 1000 } };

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
  // A job that has a Redis service sets REQUIRE_REDIS=1, so an unreachable Redis there fails the
  // run instead of skipping it (a skipped test reports as success). Not tied to CI=true: the unit
  // job sets that too and has no Redis.
  if (!redisAvailable && process.env.REQUIRE_REDIS === '1') {
    throw new Error(`REQUIRE_REDIS=1 but Redis is not reachable at ${REDIS_URL}`);
  }
  if (redisAvailable) {
    connection = new IORedis(REDIS_URL, { maxRetriesPerRequest: null });
    queue = new Queue(QUEUE_NAME, { connection, defaultJobOptions: DEFAULT_JOB_OPTIONS });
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
  it('replaces a stale md5 scheduler and its delayed job with one scheduler, on every restart', async (ctx) => {
    if (!skipUnlessRedis(ctx) || !queue) return;

    // What BullMQ 5 left behind for a legacy md5 repeat once a worker picked it up: a scheduler
    // named by the hash, with its own delayed job. BullMQ 6 cannot create a legacy repeat, so this
    // is seeded as the scheduler it became.
    const staleKey = createHash('md5')
      .update(`${JOB_NAME}:crash-report-prune-daily:::0 3 * * *`)
      .digest('hex');
    await queue.upsertJobScheduler(
      staleKey,
      { pattern: '0 3 * * *' },
      { name: JOB_NAME, data: DATA }
    );
    expect(await queue.getJobSchedulers()).toHaveLength(1);
    expect(await queue.getDelayedCount()).toBe(1);

    const spec = {
      id: 'crash-report-prune-daily',
      pattern: '0 3 * * *',
      name: JOB_NAME,
      data: DATA,
    };
    await registerSchedule(queue, spec);
    await registerSchedule(queue, spec);

    // Exactly one scheduler, and it is ours, not the stale md5 one.
    const schedulers = await queue.getJobSchedulers();
    expect(schedulers).toHaveLength(1);
    expect(schedulers[0]).toMatchObject({
      key: 'crash-report-prune-daily',
      pattern: '0 3 * * *',
      name: JOB_NAME,
    });

    // The legacy delayed job is gone: one delayed job in total, the scheduler's.
    const delayed = await queue.getDelayed();
    expect(delayed).toHaveLength(1);
    expect(delayed[0].name).toBe(JOB_NAME);
    expect(delayed[0].data).toEqual(DATA);
    expect(delayed[0].opts.attempts).toBe(3);
    expect(delayed[0].opts.backoff).toEqual({ type: 'exponential', delay: 1000 });
  });
});
