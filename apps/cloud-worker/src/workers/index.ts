import type { Queue, Worker } from 'bullmq';
import { QUEUE_NAMES } from '../config/index.js';
import { closeDb } from '../db/index.js';
import { createQueue, createWorker, getDeadLetterQueue } from '../queue/index.js';
import { OutboxPublisherWorker } from './OutboxPublisherWorker.js';
import { SyncWorker } from './SyncWorker.js';
import { EntitlementRefreshWorker } from './EntitlementRefreshWorker.js';
import { NotificationWorker } from './NotificationWorker.js';
import { AnalyticsWorker } from './AnalyticsWorker.js';

export * from './OutboxPublisherWorker.js';
export * from './SyncWorker.js';
export * from './EntitlementRefreshWorker.js';
export * from './NotificationWorker.js';
export * from './AnalyticsWorker.js';

/**
 * Registry of queues consumed by this worker process.
 */
export interface WorkerRegistry {
  queues: Queue[];
  workers: Worker[];
  /** Consumed queues keyed by name for easy access */
  byName: Record<string, Queue>;
  deadLetterQueue: Queue;
}

/**
 * Instantiate all queues, processors, and workers for the process.
 */
export function buildWorkerRegistry(): WorkerRegistry {
  // Dead letter queue for jobs that exhausted retries
  const deadLetterQueue = getDeadLetterQueue();

  // Consumed queues
  const outboxQueue = createQueue(QUEUE_NAMES.OUTBOX_PUBLISHER);
  const syncQueue = createQueue(QUEUE_NAMES.SYNC);
  const entitlementQueue = createQueue(QUEUE_NAMES.ENTITLEMENT_REFRESH);
  const notificationQueue = createQueue(QUEUE_NAMES.NOTIFICATION);
  const analyticsQueue = createQueue(QUEUE_NAMES.ANALYTICS);

  const queues = [outboxQueue, syncQueue, entitlementQueue, notificationQueue, analyticsQueue];
  const byName: Record<string, Queue> = {
    [QUEUE_NAMES.OUTBOX_PUBLISHER]: outboxQueue,
    [QUEUE_NAMES.SYNC]: syncQueue,
    [QUEUE_NAMES.ENTITLEMENT_REFRESH]: entitlementQueue,
    [QUEUE_NAMES.NOTIFICATION]: notificationQueue,
    [QUEUE_NAMES.ANALYTICS]: analyticsQueue,
  };

  // Processors + workers
  const outboxWorker = createWorker(QUEUE_NAMES.OUTBOX_PUBLISHER, new OutboxPublisherWorker());
  const syncWorker = createWorker(QUEUE_NAMES.SYNC, new SyncWorker());
  const entitlementWorker = createWorker(
    QUEUE_NAMES.ENTITLEMENT_REFRESH,
    new EntitlementRefreshWorker()
  );
  const notificationWorker = createWorker(
    QUEUE_NAMES.NOTIFICATION,
    new NotificationWorker()
  );
  const analyticsWorker = createWorker(QUEUE_NAMES.ANALYTICS, new AnalyticsWorker());

  const workers = [outboxWorker, syncWorker, entitlementWorker, notificationWorker, analyticsWorker];

  return { queues, workers, byName, deadLetterQueue };
}

/**
 * Gracefully close all workers and queues.
 */
export async function closeWorkerRegistry(registry: WorkerRegistry): Promise<void> {
  await Promise.all(registry.workers.map((w) => w.close()));
  await Promise.all(registry.queues.map((q) => q.close()));
  await registry.deadLetterQueue.close();
  // Opened lazily by NotificationWorker when DATABASE_URL is set; no-op otherwise.
  await closeDb();
}
