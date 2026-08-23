import type { Queue, Worker } from 'bullmq';
import { QUEUE_NAMES } from '../config/index.js';
import { closeDb } from '../db/index.js';
import { createQueue, createWorker, getDeadLetterQueue } from '../queue/index.js';
import { OutboxPublisherWorker } from './OutboxPublisherWorker.js';
import { SyncWorker } from './SyncWorker.js';
import { EntitlementRefreshWorker } from './EntitlementRefreshWorker.js';
import { NotificationWorker } from './NotificationWorker.js';
import { NotificationReceiptWorker } from './NotificationReceiptWorker.js';
import { AnalyticsWorker } from './AnalyticsWorker.js';
import { BullMqReceiptScheduler, type ReceiptCheckPayload } from '../notifications/index.js';
import type { JobData } from '../types/jobs.js';

export * from './OutboxPublisherWorker.js';
export * from './SyncWorker.js';
export * from './EntitlementRefreshWorker.js';
export * from './NotificationWorker.js';
export * from './NotificationReceiptWorker.js';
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
  // Delayed push-receipt polls. Its own queue because createWorker binds one
  // processor per queue; see QUEUE_NAMES.NOTIFICATION_RECEIPTS.
  const notificationReceiptsQueue = createQueue<JobData<ReceiptCheckPayload>>(
    QUEUE_NAMES.NOTIFICATION_RECEIPTS
  );
  const analyticsQueue = createQueue(QUEUE_NAMES.ANALYTICS);

  const queues = [
    outboxQueue,
    syncQueue,
    entitlementQueue,
    notificationQueue,
    notificationReceiptsQueue,
    analyticsQueue,
  ];
  const byName: Record<string, Queue> = {
    [QUEUE_NAMES.OUTBOX_PUBLISHER]: outboxQueue,
    [QUEUE_NAMES.SYNC]: syncQueue,
    [QUEUE_NAMES.ENTITLEMENT_REFRESH]: entitlementQueue,
    [QUEUE_NAMES.NOTIFICATION]: notificationQueue,
    [QUEUE_NAMES.NOTIFICATION_RECEIPTS]: notificationReceiptsQueue,
    [QUEUE_NAMES.ANALYTICS]: analyticsQueue,
  };

  // Processors + workers
  const outboxWorker = createWorker(QUEUE_NAMES.OUTBOX_PUBLISHER, new OutboxPublisherWorker());
  const syncWorker = createWorker(QUEUE_NAMES.SYNC, new SyncWorker());
  const entitlementWorker = createWorker(
    QUEUE_NAMES.ENTITLEMENT_REFRESH,
    new EntitlementRefreshWorker()
  );
  // The scheduler is what makes notification_deliveries.status='delivered'
  // reachable: a successful send enqueues a DELAYED job on this queue, and the
  // receipts worker re-enqueues another one while receipts are still pending.
  const receiptScheduler = new BullMqReceiptScheduler(notificationReceiptsQueue);
  const notificationWorker = createWorker(
    QUEUE_NAMES.NOTIFICATION,
    new NotificationWorker({ receiptScheduler })
  );
  const notificationReceiptWorker = createWorker(
    QUEUE_NAMES.NOTIFICATION_RECEIPTS,
    new NotificationReceiptWorker({ scheduler: receiptScheduler })
  );
  const analyticsWorker = createWorker(QUEUE_NAMES.ANALYTICS, new AnalyticsWorker());

  const workers = [
    outboxWorker,
    syncWorker,
    entitlementWorker,
    notificationWorker,
    notificationReceiptWorker,
    analyticsWorker,
  ];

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
