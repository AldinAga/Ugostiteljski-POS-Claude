import type { Queue, Worker } from 'bullmq';
import { JOB_TYPES, QUEUE_NAMES } from '../config/index.js';
import { logger } from '../config/logger.js';
import { closeDb } from '../db/index.js';
import {
  createJobMetadata,
  createQueue,
  createWorker,
  getDeadLetterQueue,
} from '../queue/index.js';
import { OutboxPublisherWorker } from './OutboxPublisherWorker.js';
import { SyncWorker } from './SyncWorker.js';
import { EntitlementRefreshWorker } from './EntitlementRefreshWorker.js';
import { NotificationWorker } from './NotificationWorker.js';
import { NotificationReceiptWorker } from './NotificationReceiptWorker.js';
import { AnalyticsWorker } from './AnalyticsWorker.js';
import { CrashReportPruneWorker, type CrashReportPrunePayload } from './CrashReportPruneWorker.js';
import { DailySummaryWorker, type DailySummaryPayload } from './DailySummaryWorker.js';
import { BullMqReceiptScheduler, type ReceiptCheckPayload } from '../notifications/index.js';
import type { JobData } from '../types/jobs.js';

export * from './OutboxPublisherWorker.js';
export * from './SyncWorker.js';
export * from './EntitlementRefreshWorker.js';
export * from './NotificationWorker.js';
export * from './NotificationReceiptWorker.js';
export * from './AnalyticsWorker.js';
export * from './CrashReportPruneWorker.js';
export * from './DailySummaryWorker.js';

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
 *
 * Async because registering the crash-report prune schedule (below) is
 * awaited as part of startup rather than fired-and-forgotten — see that
 * call site for why.
 */
export async function buildWorkerRegistry(): Promise<WorkerRegistry> {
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
  const crashReportPruneQueue = createQueue<JobData<CrashReportPrunePayload>>(
    QUEUE_NAMES.CRASH_REPORT_PRUNE
  );
  const dailySummaryQueue = createQueue<JobData<DailySummaryPayload>>(QUEUE_NAMES.DAILY_SUMMARY);

  const queues = [
    outboxQueue,
    syncQueue,
    entitlementQueue,
    notificationQueue,
    notificationReceiptsQueue,
    analyticsQueue,
    crashReportPruneQueue,
    dailySummaryQueue,
  ];
  const byName: Record<string, Queue> = {
    [QUEUE_NAMES.OUTBOX_PUBLISHER]: outboxQueue,
    [QUEUE_NAMES.SYNC]: syncQueue,
    [QUEUE_NAMES.ENTITLEMENT_REFRESH]: entitlementQueue,
    [QUEUE_NAMES.NOTIFICATION]: notificationQueue,
    [QUEUE_NAMES.NOTIFICATION_RECEIPTS]: notificationReceiptsQueue,
    [QUEUE_NAMES.ANALYTICS]: analyticsQueue,
    [QUEUE_NAMES.CRASH_REPORT_PRUNE]: crashReportPruneQueue,
    [QUEUE_NAMES.DAILY_SUMMARY]: dailySummaryQueue,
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
  const crashReportPruneWorker = createWorker(
    QUEUE_NAMES.CRASH_REPORT_PRUNE,
    new CrashReportPruneWorker()
  );
  const dailySummaryWorker = createWorker(QUEUE_NAMES.DAILY_SUMMARY, new DailySummaryWorker());

  const workers = [
    outboxWorker,
    syncWorker,
    entitlementWorker,
    notificationWorker,
    notificationReceiptWorker,
    analyticsWorker,
    crashReportPruneWorker,
    dailySummaryWorker,
  ];

  // Register (or re-affirm) the daily prune schedule. BullMQ repeatable jobs
  // are keyed by {queue, job name, repeat options} — calling add() again
  // with the SAME repeat options on every process start is idempotent, not
  // a growing pile of duplicate schedules (verified against BullMQ's own
  // repeat-key documentation: an add() that resolves to an existing
  // repeatable job's key is a no-op). A fixed `jobId` is added on top purely
  // for a readable job/lock name in the dashboard and DLQ; it plays no part
  // in BullMQ's own de-duplication of the repeat itself.
  //
  // NOTE ON THE ioredis keyPrefix HAZARD (PLAN.md B3): this queue is created
  // with createQueue(), the SAME shared helper every other queue in this
  // file uses, which passes the shared `redis` connection from queue/redis.ts
  // (constructed WITHOUT ioredis `keyPrefix` — see config/index.ts's
  // `redisConfig` comment) and namespaces purely via BullMQ's own `prefix`
  // option (queueConfig.prefix). No new Redis connection, no new keyPrefix,
  // and no change to how queues/workers are constructed was introduced for
  // this job — it follows the exact registration shape EntitlementRefreshWorker
  // and AnalyticsWorker already use.
  //
  // AWAITED, not fire-and-forget: this schedule is the ONLY bound on
  // crash_reports, a table fed by an anonymous, unauthenticated endpoint
  // (see the retention job's own module doc). A `.catch(logger.error)` that
  // let startup continue regardless would mean a Redis hiccup at exactly
  // this moment silently disables retention until the next full deploy, with
  // nothing louder than a log line to notice it by. Letting the rejection
  // propagate instead fails this function, which fails `main()` in
  // src/index.ts, which crash-loops the process — loud, and something an
  // operator/orchestrator actually notices.
  const pruneJobData: JobData<CrashReportPrunePayload> = {
    type: JOB_TYPES.CRASH_REPORT_PRUNE,
    payload: {},
    metadata: createJobMetadata(),
  };
  try {
    await crashReportPruneQueue.add(JOB_TYPES.CRASH_REPORT_PRUNE, pruneJobData, {
      repeat: { pattern: '0 3 * * *' }, // daily at 03:00 server time
      jobId: 'crash-report-prune-daily',
    });
  } catch (error) {
    logger.error({ error }, 'Failed to register the daily crash_reports prune schedule');
    throw error;
  }

  // Every 15 minutes; OwnerDigestService decides per location whether it is
  // that location's 23:00 hour. Awaited for the same reason as the prune
  // schedule: a failed registration must crash-loop, not silently disable it.
  const dailySummaryJob: JobData<DailySummaryPayload> = {
    type: JOB_TYPES.DAILY_SUMMARY,
    payload: {},
    metadata: createJobMetadata(),
  };
  try {
    await dailySummaryQueue.add(JOB_TYPES.DAILY_SUMMARY, dailySummaryJob, {
      repeat: { pattern: '*/15 * * * *' },
      jobId: 'owner-daily-summary',
    });
  } catch (error) {
    logger.error({ error }, 'Failed to register the owner daily-summary schedule');
    throw error;
  }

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
