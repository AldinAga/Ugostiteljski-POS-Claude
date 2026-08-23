import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import { describe, expect, it } from 'vitest';
import { QUEUE_NAMES, queueConfig, redisConfig } from '../config/index.js';

/**
 * Regression test for a startup-fatal bug.
 *
 * redisConfig used to set ioredis `keyPrefix`, and BullMQ >= 5 throws from the
 * Queue/Worker constructor when the connection has one. That meant
 * buildWorkerRegistry() threw on the first createQueue() call and the worker
 * process died before consuming anything — the `notification` queue included.
 */
describe('BullMQ redis connection config', () => {
  it('does not set an ioredis keyPrefix (BullMQ rejects it)', () => {
    expect(redisConfig).not.toHaveProperty('keyPrefix');
  });

  it('can construct the notification Queue without throwing', () => {
    const connection = new IORedis({ ...redisConfig, lazyConnect: true });
    try {
      // Construction is the whole assertion: this is where BullMQ inspects
      // the ioredis options and throws on keyPrefix. Nothing here talks to
      // Redis, and the queue is intentionally not closed — Queue.close()
      // forces a connect, which would need a live server.
      const queue = new Queue(QUEUE_NAMES.NOTIFICATION, {
        connection,
        prefix: queueConfig.prefix,
      });
      expect(queue.name).toBe('notification');
    } finally {
      connection.disconnect();
    }
  });

  it('consumes the same queue name cloud-api produces to', () => {
    // apps/cloud-api/src/modules/notifications/providers/bullmq-queue.provider.ts
    // hardcodes new Queue('notification', { prefix: QUEUE_PREFIX || 'ugpos:jobs:' }).
    expect(QUEUE_NAMES.NOTIFICATION).toBe('notification');
    expect(queueConfig.prefix).toBe('ugpos:jobs:');
  });
});
