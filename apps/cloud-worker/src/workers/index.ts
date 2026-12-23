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
import { registerSchedule } from '../queue/schedules.js';
import { OutboxPublisherWorker } from './OutboxPublisherWorker.js';
import { SyncWorker } from './SyncWorker.js';
import { ParentFeedWorker, type ParentFeedPayload } from './ParentFeedWorker.js';
import { NotificationWorker } from './NotificationWorker.js';
import { NotificationReceiptWorker } from './NotificationReceiptWorker.js';
import { AnalyticsWorker } from './AnalyticsWorker.js';
import { CrashReportPruneWorker, type CrashReportPrunePayload } from './CrashReportPruneWorker.js';
import { DailySummaryWorker, type DailySummaryPayload } from './DailySummaryWorker.js';
import { BullMqReceiptScheduler, type ReceiptCheckPayload } from '../notifications/index.js';
import type { JobData } from '../types/jobs.js';

export * from './OutboxPublisherWorker.js';
export * from './SyncWorker.js';
export * from './ParentFeedWorker.js';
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
  const parentFeedQueue = createQueue<JobData<ParentFeedPayload>>(QUEUE_NAMES.PARENT_FEED);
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
    parentFeedQueue,
    notificationQueue,
    notificationReceiptsQueue,
    analyticsQueue,
    crashReportPruneQueue,
    dailySummaryQueue,
  ];
  const byName: Record<string, Queue> = {
    [QUEUE_NAMES.OUTBOX_PUBLISHER]: outboxQueue,
    [QUEUE_NAMES.SYNC]: syncQueue,
    [QUEUE_NAMES.PARENT_FEED]: parentFeedQueue,
    [QUEUE_NAMES.NOTIFICATION]: notificationQueue,
    [QUEUE_NAMES.NOTIFICATION_RECEIPTS]: notificationReceiptsQueue,
    [QUEUE_NAMES.ANALYTICS]: analyticsQueue,
    [QUEUE_NAMES.CRASH_REPORT_PRUNE]: crashReportPruneQueue,
    [QUEUE_NAMES.DAILY_SUMMARY]: dailySummaryQueue,
  };

  // Processors + workers
  const outboxWorker = createWorker(QUEUE_NAMES.OUTBOX_PUBLISHER, new OutboxPublisherWorker());
  const syncWorker = createWorker(QUEUE_NAMES.SYNC, new SyncWorker());
  // Workers of queues with schedules are created stopped and started after registerSchedule()
  // below, so none pulls a job while stale repeat entries are still being cleaned; each refuses
  // repeat keys outside its own ids (see dropIfStaleRepeat).
  const parentFeedWorker = createWorker(QUEUE_NAMES.PARENT_FEED, new ParentFeedWorker(), {
    schedulerIds: new Set(['parent-feed-poll', 'parent-licence-sweep']),
  });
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
    new CrashReportPruneWorker(),
    { schedulerIds: new Set(['crash-report-prune-daily']) }
  );
  const dailySummaryWorker = createWorker(QUEUE_NAMES.DAILY_SUMMARY, new DailySummaryWorker(), {
    schedulerIds: new Set(['owner-daily-summary']),
  });

  const workers = [
    outboxWorker,
    syncWorker,
    parentFeedWorker,
    notificationWorker,
    notificationReceiptWorker,
    analyticsWorker,
    crashReportPruneWorker,
    dailySummaryWorker,
  ];

  // Register (or re-affirm) the daily prune schedule as a BullMQ Job Scheduler.
  // A scheduler is keyed by its id, so upserting it on every process start
  // updates the one scheduler instead of piling up duplicates. registerSchedule()
  // first removes any md5-named scheduler it does not own: BullMQ 5 turned a
  // legacy add({ repeat }) chain into one on pick-up, and BullMQ 6 cannot
  // create or read legacy repeats any more (see queue/schedules.ts).
  //
  // NOTE ON THE ioredis keyPrefix HAZARD (PLAN.md B3): this queue is created
  // with createQueue(), the SAME shared helper every other queue in this
  // file uses, which passes the shared `redis` connection from queue/redis.ts
  // (constructed WITHOUT ioredis `keyPrefix` — see config/index.ts's
  // `redisConfig` comment) and namespaces purely via BullMQ's own `prefix`
  // option (queueConfig.prefix). No new Redis connection, no new keyPrefix,
  // and no change to how queues/workers are constructed was introduced for
  // this job — it follows the exact registration shape ParentFeedWorker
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
    await registerSchedule(crashReportPruneQueue, {
      id: 'crash-report-prune-daily',
      pattern: '0 3 * * *', // daily at 03:00 server time
      name: JOB_TYPES.CRASH_REPORT_PRUNE,
      data: pruneJobData,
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
    await registerSchedule(dailySummaryQueue, {
      id: 'owner-daily-summary',
      pattern: '*/15 * * * *',
      name: JOB_TYPES.DAILY_SUMMARY,
      data: dailySummaryJob,
    });
  } catch (error) {
    logger.error({ error }, 'Failed to register the owner daily-summary schedule');
    throw error;
  }

  // Parent link: poll the change feed every minute and sweep every licence hourly (the sweep
  // is what notices a licence that lapsed by date, which writes no feed row). Awaited like the
  // schedules above: a failed registration must crash-loop, not silently stop the link.
  const parentLinkJobs: Array<[string, string, ParentFeedPayload, string]> = [
    [JOB_TYPES.PARENT_FEED_POLL, 'parent-feed-poll', { task: 'feed' }, '* * * * *'],
    [JOB_TYPES.PARENT_LICENCE_SWEEP, 'parent-licence-sweep', { task: 'sweep' }, '0 * * * *'],
  ];
  for (const [type, jobId, payload, pattern] of parentLinkJobs) {
    try {
      await registerSchedule(parentFeedQueue, {
        id: jobId,
        pattern,
        name: type,
        data: { type, payload, metadata: createJobMetadata() } as JobData<ParentFeedPayload>,
        opts: { removeOnComplete: true, removeOnFail: 100 },
      });
    } catch (error) {
      logger.error({ error }, 'Failed to register the parent link schedule: ' + jobId);
      throw error;
    }
  }

  // Schedules are registered and stale entries removed: now the guarded workers may pull jobs.
  // run() resolves only when the worker closes, so it is not awaited; a failure surfaces on the
  // worker's own 'error' event.
  for (const guarded of [parentFeedWorker, crashReportPruneWorker, dailySummaryWorker]) {
    void guarded.run().catch((error: unknown) => {
      logger.error({ error }, 'Guarded worker stopped with an error');
    });
  }

  return { queues, workers, byName, deadLetterQueue };
}

/**
 * Gracefully close all workers and queues.
 */
export async function closeWorkerRegistry(registry: WorkerRegistry): Promise<void> {
  // Every stage runs even when an earlier close fails, so one stuck worker cannot leave the queues,
  // the dead-letter queue or the database connection open. The first failure is rethrown at the end.
  const failures: unknown[] = [];
  const settle = async (closers: Array<Promise<unknown>>): Promise<void> => {
    for (const result of await Promise.allSettled(closers)) {
      if (result.status === 'rejected') failures.push(result.reason);
    }
  };
  await settle(registry.workers.map((w) => w.close()));
  await settle([...registry.queues.map((q) => q.close()), registry.deadLetterQueue.close()]);
  // Opened lazily by NotificationWorker when DATABASE_URL is set; no-op otherwise.
  await settle([Promise.resolve().then(() => closeDb())]);
  for (const extra of failures.slice(1)) logger.error({ error: extra }, 'Another close failed');
  if (failures.length > 0) throw failures[0];
}
