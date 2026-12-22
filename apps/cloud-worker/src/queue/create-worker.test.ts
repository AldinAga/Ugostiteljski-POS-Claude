import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * createWorker with the guard, against a mocked bullmq: what the real-Redis spec cannot reach
 * (the failure branch, the close order) and the options handed to the Worker. The Worker and
 * Queue doubles record their arguments; the guard's Queue is the one built with the worker.
 */

const h = vi.hoisted(() => ({
  workers: [] as Array<{ opts: Record<string, unknown>; processor: (job: unknown) => unknown }>,
  queues: [] as Array<{
    name: string;
    close: ReturnType<typeof vi.fn>;
    removeJobScheduler: ReturnType<typeof vi.fn>;
    removeRepeatableByKey: ReturnType<typeof vi.fn>;
    getDelayed: ReturnType<typeof vi.fn>;
  }>,
  workerClose: vi.fn(async () => undefined),
}));

vi.mock('bullmq', () => ({
  UnrecoverableError: class extends Error {},
  Queue: class {
    name: string;
    close = vi.fn(async () => undefined);
    removeJobScheduler = vi.fn(async () => true);
    removeRepeatableByKey = vi.fn(async () => true);
    getDelayed = vi.fn(async () => []);
    constructor(name: string) {
      this.name = name;
      h.queues.push(this);
    }
  },
  Worker: class {
    close = h.workerClose;
    on = vi.fn();
    constructor(
      _name: string,
      processor: (job: unknown) => unknown,
      opts: Record<string, unknown>
    ) {
      h.workers.push({ opts, processor });
    }
  },
}));
vi.mock('./redis.js', () => ({ redis: {} }));
vi.mock('./dead-letter.js', () => ({
  terminalFailureReason: () => null,
  moveToDeadLetterQueue: vi.fn(),
}));
vi.mock('../config/index.js', () => ({
  queueConfig: { prefix: 'test' },
  workerSettings: { concurrency: 1, maxAttempts: 3, backoff: { type: 'fixed', delay: 1 } },
}));
vi.mock('../config/logger.js', () => {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { logger: { ...log, child: () => log } };
});

import { logger } from '../config/logger.js';
import { createWorker } from './index.js';

const process = vi.fn(async () => 'done');
const processor = { process } as unknown as Parameters<typeof createWorker>[1];
const known = new Set(['our-scheduler']);

function job(repeatJobKey?: string, repeat?: unknown) {
  return {
    name: 'tick',
    repeatJobKey,
    opts: { repeat },
    attemptsMade: 0,
    data: {
      type: 'tick',
      payload: {},
      metadata: { job_id: 'j', correlation_id: 'c', max_attempts: 3 },
    },
  };
}

beforeEach(() => {
  h.workers.length = 0;
  h.queues.length = 0;
  h.workerClose.mockClear();
  process.mockClear();
});

describe('createWorker with schedulerIds', () => {
  it('is created stopped, so the caller can start it after registering schedules', () => {
    createWorker('q', processor, { schedulerIds: known });

    expect(h.workers[0]?.opts.autorun).toBe(false);
  });

  it('starts immediately and builds no guard queue when it has no schedules', () => {
    createWorker('q', processor);

    expect(h.workers[0]?.opts.autorun).toBe(true);
    expect(h.queues).toHaveLength(0);
  });

  it('runs a job from a registered id', async () => {
    createWorker('q', processor, { schedulerIds: known });

    await h.workers[0]!.processor(job('our-scheduler'));

    expect(process).toHaveBeenCalledTimes(1);
    expect(h.queues[0]!.removeJobScheduler).not.toHaveBeenCalled();
  });

  it('does not run a stale legacy job, and removes its chain', async () => {
    createWorker('q', processor, { schedulerIds: known });
    const stale = 'a'.repeat(32);

    const result = await h.workers[0]!.processor(job(stale));

    expect(process).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: true, skipped: expect.any(String) });
    expect(h.queues[0]!.removeJobScheduler).toHaveBeenCalledWith(stale);
    expect(h.queues[0]!.removeRepeatableByKey).toHaveBeenCalledWith(stale);
  });

  it('runs a scheduler it does not know by name and never deletes its schedule', async () => {
    createWorker('q', processor, { schedulerIds: known });

    await h.workers[0]!.processor(job('billing-sweep-from-a-newer-deploy'));

    expect(process).toHaveBeenCalledTimes(1);
    expect(h.queues[0]!.removeJobScheduler).not.toHaveBeenCalled();
    expect(h.queues[0]!.removeRepeatableByKey).not.toHaveBeenCalled();
  });

  it('throws when the guard cannot reach Redis, so the job is retried and not run', async () => {
    createWorker('q', processor, { schedulerIds: known });
    h.queues[0]!.removeJobScheduler.mockRejectedValueOnce(new Error('redis down'));

    await expect(h.workers[0]!.processor(job('b'.repeat(32)))).rejects.toThrow('redis down');
    expect(process).not.toHaveBeenCalled();
  });

  it('closes the guard queue when the worker is closed, after the worker itself', async () => {
    const worker = createWorker('q', processor, { schedulerIds: known });
    const order: string[] = [];
    h.workerClose.mockImplementationOnce(async () => {
      order.push('worker');
    });
    h.queues[0]!.close.mockImplementationOnce(async () => {
      order.push('guard');
    });

    await worker.close();

    expect(order).toEqual(['worker', 'guard']);
  });

  it('still closes the guard queue when closing the worker fails, and reports that failure', async () => {
    const worker = createWorker('q', processor, { schedulerIds: known });
    h.workerClose.mockRejectedValueOnce(new Error('close failed'));

    await expect(worker.close()).rejects.toThrow('close failed');

    expect(h.queues[0]!.close).toHaveBeenCalledTimes(1);
  });

  it('reports the worker failure and logs the guard queue failure when both fail to close', async () => {
    const worker = createWorker('q', processor, { schedulerIds: known });
    h.workerClose.mockRejectedValueOnce(new Error('worker close failed'));
    h.queues[0]!.close.mockRejectedValueOnce(new Error('guard close failed'));

    await expect(worker.close()).rejects.toThrow('worker close failed');

    expect(logger.error).toHaveBeenCalledWith(
      { error: expect.objectContaining({ message: 'guard close failed' }) },
      'Guard queue also failed to close'
    );
  });

  it('reports the guard queue failure when only it fails to close', async () => {
    const worker = createWorker('q', processor, { schedulerIds: known });
    h.queues[0]!.close.mockRejectedValueOnce(new Error('guard close failed'));

    await expect(worker.close()).rejects.toThrow('guard close failed');
  });
});
