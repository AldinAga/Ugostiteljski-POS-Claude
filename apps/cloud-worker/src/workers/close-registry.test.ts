import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * closeWorkerRegistry(): one close that fails must not skip the rest. Everything below the registry
 * is mocked, so no Redis or database is touched.
 */

const closeDb = vi.hoisted(() => vi.fn());
const logError = vi.hoisted(() => vi.fn());

vi.mock('../queue/schedules.js', () => ({ registerSchedule: vi.fn() }));
vi.mock('../queue/index.js', () => ({
  createQueue: vi.fn(),
  createWorker: vi.fn(),
  getDeadLetterQueue: vi.fn(),
  createJobMetadata: vi.fn(),
}));
vi.mock('../config/index.js', () => ({ QUEUE_NAMES: {}, JOB_TYPES: {} }));
vi.mock('../config/logger.js', () => ({ logger: { error: logError, info: vi.fn() } }));
vi.mock('../db/index.js', () => ({ closeDb }));
vi.mock('../notifications/index.js', () => ({ BullMqReceiptScheduler: class {} }));
vi.mock('./OutboxPublisherWorker.js', () => ({ OutboxPublisherWorker: class {} }));
vi.mock('./SyncWorker.js', () => ({ SyncWorker: class {} }));
vi.mock('./ParentFeedWorker.js', () => ({ ParentFeedWorker: class {} }));
vi.mock('./NotificationWorker.js', () => ({ NotificationWorker: class {} }));
vi.mock('./NotificationReceiptWorker.js', () => ({ NotificationReceiptWorker: class {} }));
vi.mock('./AnalyticsWorker.js', () => ({ AnalyticsWorker: class {} }));
vi.mock('./CrashReportPruneWorker.js', () => ({ CrashReportPruneWorker: class {} }));
vi.mock('./DailySummaryWorker.js', () => ({ DailySummaryWorker: class {} }));

import { closeWorkerRegistry, type WorkerRegistry } from './index.js';

function registry() {
  const closer = () => ({ close: vi.fn(async () => undefined) });
  const parts = {
    workers: [closer(), closer()],
    queues: [closer(), closer()],
    deadLetterQueue: closer(),
  };
  return { parts, registry: parts as unknown as WorkerRegistry };
}

beforeEach(() => {
  closeDb.mockReset();
  closeDb.mockResolvedValue(undefined);
  logError.mockReset();
});

describe('closeWorkerRegistry', () => {
  it('closes everything and resolves when nothing fails', async () => {
    const { parts, registry: r } = registry();

    await closeWorkerRegistry(r);

    for (const c of [...parts.workers, ...parts.queues, parts.deadLetterQueue]) {
      expect(c.close).toHaveBeenCalledTimes(1);
    }
    expect(closeDb).toHaveBeenCalledTimes(1);
  });

  it('still closes the queues, the dead-letter queue and the database when a worker fails, then reports it', async () => {
    const { parts, registry: r } = registry();
    parts.workers[0]!.close.mockRejectedValueOnce(new Error('worker stuck'));

    await expect(closeWorkerRegistry(r)).rejects.toThrow('worker stuck');

    expect(parts.workers[1]!.close).toHaveBeenCalledTimes(1);
    for (const c of [...parts.queues, parts.deadLetterQueue]) {
      expect(c.close).toHaveBeenCalledTimes(1);
    }
    expect(closeDb).toHaveBeenCalledTimes(1);
  });

  it('rethrows the first failure and logs the others', async () => {
    const { parts, registry: r } = registry();
    parts.workers[0]!.close.mockRejectedValueOnce(new Error('first'));
    parts.queues[1]!.close.mockRejectedValueOnce(new Error('second'));
    closeDb.mockRejectedValueOnce(new Error('third'));

    await expect(closeWorkerRegistry(r)).rejects.toThrow('first');

    expect(logError).toHaveBeenCalledTimes(2);
    expect(closeDb).toHaveBeenCalledTimes(1);
  });

  it('reports a database close that throws synchronously, after everything else closed', async () => {
    const { parts, registry: r } = registry();
    closeDb.mockImplementationOnce(() => {
      throw new Error('db sync');
    });

    await expect(closeWorkerRegistry(r)).rejects.toThrow('db sync');

    expect(parts.deadLetterQueue.close).toHaveBeenCalledTimes(1);
  });
});
