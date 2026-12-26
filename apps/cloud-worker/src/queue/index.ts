import { Queue, Worker, Job, UnrecoverableError } from 'bullmq';
import { queueConfig, workerSettings } from '../config/index.js';
import { logger } from '../config/logger.js';
import { redis } from './redis.js';
import { JobProcessor } from './processor.js';
import { dropIfStaleRepeat } from './schedules.js';
import type { JobData, JobMetadata, JobResult } from '../types/jobs.js';

export { redis, connectRedis, disconnectRedis, checkRedisHealth } from './redis.js';
export { JobProcessor } from './processor.js';

/**
 * Create a BullMQ queue
 */
export function createQueue<T = unknown>(name: string): Queue<T> {
  return new Queue<T>(name, {
    connection: redis,
    prefix: queueConfig.prefix,
    defaultJobOptions: {
      attempts: workerSettings.maxAttempts,
      backoff: {
        type: workerSettings.backoff.type,
        delay: workerSettings.backoff.delay,
      },
      removeOnComplete: {
        age: 24 * 3600, // Keep completed jobs for 24 hours
        count: 1000, // Keep max 1000 completed jobs
      },
      removeOnFail: {
        age: 7 * 24 * 3600, // Keep failed jobs for 7 days
        count: 5000, // Keep max 5000 failed jobs
      },
    },
  });
}

export interface CreateWorkerOptions {
  /**
   * The repeat ids this process registers on the queue (registerSchedule ids). When given, the
   * worker refuses any job from another repeat key (see dropIfStaleRepeat) and is created
   * stopped: the caller registers the schedules first and then calls worker.run(), so no worker
   * pulls jobs while stale entries are still being cleaned.
   */
  schedulerIds?: ReadonlySet<string>;
}

/**
 * Create a worker for processing jobs
 */
export function createWorker<TPayload, TResult>(
  queueName: string,
  processor: JobProcessor<TPayload, TResult>,
  options: CreateWorkerOptions = {}
): Worker<JobData<TPayload>, JobResult<TResult>> {
  let staleRepeatsDropped = 0;
  const workerLogger = logger.child({
    queue: queueName,
    processor: processor.constructor.name,
  });

  // Same prefix and connection as the worker, only to remove a stale repeat chain a picked-up job
  // belongs to (see dropIfStaleRepeat). Closed with the worker. Only for queues with schedules.
  const guardQueue = options.schedulerIds
    ? new Queue(queueName, { connection: redis, prefix: queueConfig.prefix })
    : undefined;
  const schedulerIds = options.schedulerIds;

  const worker = new Worker<JobData<TPayload>, JobResult<TResult>>(
    queueName,
    async (job: Job<JobData<TPayload>>) => {
      const startTime = Date.now();

      if (guardQueue && schedulerIds) {
        // A guard failure throws: the job fails and BullMQ retries it, instead of the error being
        // recorded as a success. Nothing runs twice, and the failure stays visible.
        if (await dropIfStaleRepeat(guardQueue, job, schedulerIds)) {
          staleRepeatsDropped += 1;
          workerLogger.warn(
            {
              job_name: job.name,
              repeat_key: job.repeatJobKey,
              dropped_total: staleRepeatsDropped,
            },
            'Dropped a stale repeat job and its chain; the scheduler runs this job instead'
          );
          return {
            success: true,
            skipped: 'stale repeat job, replaced by a job scheduler',
            processed_at: new Date().toISOString(),
            duration_ms: Date.now() - startTime,
          };
        }
      }

      const { type, payload, metadata } = job.data;

      // Update metadata for this attempt
      const currentMetadata: JobMetadata = {
        ...metadata,
        attempt: job.attemptsMade + 1,
        last_error: undefined,
        started_at: new Date().toISOString(),
      };

      workerLogger.info(
        {
          job_id: metadata.job_id,
          correlation_id: metadata.correlation_id,
          attempt: currentMetadata.attempt,
          max_attempts: currentMetadata.max_attempts,
        },
        `Processing job: ${type}`
      );

      try {
        // Call before hook
        if (processor.onBeforeProcess) {
          await processor.onBeforeProcess(job);
        }

        // Process the job
        const result = await processor.process(payload, currentMetadata);

        const duration = Date.now() - startTime;
        const jobResult: JobResult<TResult> = {
          success: true,
          data: result,
          processed_at: new Date().toISOString(),
          duration_ms: duration,
        };

        workerLogger.info(
          {
            job_id: metadata.job_id,
            correlation_id: metadata.correlation_id,
            duration_ms: duration,
          },
          'Job completed successfully'
        );

        // Call success hook
        if (processor.onSuccess) {
          await processor.onSuccess(job, result);
        }

        return jobResult;
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        const duration = Date.now() - startTime;

        workerLogger.error(
          {
            job_id: metadata.job_id,
            correlation_id: metadata.correlation_id,
            attempt: currentMetadata.attempt,
            max_attempts: currentMetadata.max_attempts,
            duration_ms: duration,
            error: err.message,
          },
          'Job failed'
        );

        // Call failure hook
        if (processor.onFailure) {
          await processor.onFailure(job, err);
        }

        // If the job is dead — by either route — record it in the DLQ.
        const terminal = terminalFailureReason(
          err,
          currentMetadata.attempt,
          currentMetadata.max_attempts
        );
        if (terminal) {
          await moveToDeadLetterQueue(job, err, terminal);
        }

        throw err;
      }
    },
    {
      connection: redis,
      prefix: queueConfig.prefix,
      autorun: !options.schedulerIds,
      concurrency: workerSettings.concurrency,
      limiter: {
        max: 100, // Max 100 jobs
        duration: 1000, // Per second
      },
    }
  );

  // Worker event handlers
  worker.on('completed', (job) => {
    workerLogger.debug({ job_id: job.data.metadata.job_id }, 'Worker completed job');
  });

  worker.on('failed', (job, error) => {
    if (job) {
      workerLogger.error(
        {
          job_id: job.data.metadata.job_id,
          error: error.message,
        },
        'Worker failed job'
      );
    }
  });

  worker.on('error', (error) => {
    workerLogger.error({ error }, 'Worker error');
  });

  // The guard queue lives and dies with the worker, so closeWorkerRegistry() awaiting w.close()
  // also closes it.
  if (guardQueue) {
    const closeWorker = worker.close.bind(worker);
    worker.close = async (force?: boolean) => {
      // Close both even when the first fails (a worker that fails to close must not leak the guard
      // queue's connection), and keep the first failure; a second one is logged, not lost.
      let failure: { error: unknown } | undefined;
      try {
        await closeWorker(force);
      } catch (error) {
        failure = { error };
      }
      try {
        await guardQueue.close();
      } catch (error) {
        if (failure) workerLogger.error({ error }, 'Guard queue also failed to close');
        else failure = { error };
      }
      if (failure) throw failure.error;
    };
  }

  worker.on('stalled', (jobId) => {
    workerLogger.warn({ job_id: jobId }, 'Job stalled');
  });

  return worker;
}

/**
 * Why a failed job is DEAD rather than merely between retries.
 *
 *  - 'attempts_exhausted': the last configured attempt has failed.
 *  - 'unrecoverable': the processor threw BullMQ's UnrecoverableError, which
 *    tells BullMQ to schedule NO further attempts.
 */
export type TerminalFailureReason = 'attempts_exhausted' | 'unrecoverable';

/**
 * Decide whether a failure ends the job's life, and why. `null` means another
 * attempt is still coming, so the job is not dead-letter material yet.
 *
 * The `unrecoverable` arm exists because the attempt-count test alone MISSES
 * every permanent failure. NotificationWorker converts a PermanentPushError
 * into UnrecoverableError, which stops retries at attempt 1 of 3 — so
 * `attempt >= max_attempts` is false and the job would silently never reach
 * the DLQ, even though nothing will ever run it again. The notification
 * delivery row is still correctly marked `failed`, but the DLQ is the
 * queue-level record operators actually inspect, and "no entry" there read as
 * "no permanently failed pushes", which was untrue.
 *
 * Exported (and pure) so this decision is testable without a live Redis:
 * constructing a real BullMQ Worker opens a connection.
 */
export function terminalFailureReason(
  error: unknown,
  attempt: number,
  maxAttempts: number
): TerminalFailureReason | null {
  if (error instanceof UnrecoverableError) return 'unrecoverable';
  if (attempt >= maxAttempts) return 'attempts_exhausted';
  return null;
}

/**
 * Dead Letter Queue for failed jobs
 */
let deadLetterQueue: Queue | null = null;

export function getDeadLetterQueue(): Queue {
  if (!deadLetterQueue) {
    deadLetterQueue = createQueue('dead-letter');
  }
  return deadLetterQueue;
}

/**
 * Move a permanently failed job to the dead letter queue.
 *
 * `dlq` is injectable so this can be exercised against a double; production
 * always uses the lazily created shared queue.
 */
export async function moveToDeadLetterQueue<T>(
  job: Job<JobData<T>>,
  error: Error,
  reason: TerminalFailureReason,
  dlq: Pick<Queue, 'add'> = getDeadLetterQueue()
): Promise<void> {
  try {
    // Add to dead letter queue with error information
    await dlq.add('dead-letter', {
      original_job: job.data,
      error: {
        message: error.message,
        stack: error.stack,
        failed_at: new Date().toISOString(),
      },
      // Which of the two ways of dying this was — an operator reading the DLQ
      // cannot tell 'burned through 3 attempts' from 'refused at attempt 1'
      // by attempt count alone, because an unrecoverable job dies at 1.
      terminal_reason: reason,
      original_queue: job.queueName,
      original_id: job.id,
    });

    logger.warn(
      {
        job_id: job.data.metadata.job_id,
        correlation_id: job.data.metadata.correlation_id,
        original_queue: job.queueName,
        terminal_reason: reason,
      },
      'Job moved to dead letter queue'
    );
  } catch (dlqError) {
    logger.error(
      {
        job_id: job.data.metadata.job_id,
        error: dlqError,
      },
      'Failed to move job to dead letter queue'
    );
  }
}

/**
 * Generate a unique job ID
 */
export function generateJobId(): string {
  return `job_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`;
}

/**
 * Generate a correlation ID for tracing
 */
export function generateCorrelationId(): string {
  return `corr_${Date.now()}_${Math.random().toString(36).substring(2, 15)}`;
}

/**
 * Create job metadata
 */
export function createJobMetadata(
  options: Partial<JobMetadata> = {}
): Omit<JobMetadata, 'attempt' | 'last_error' | 'started_at' | 'completed_at'> {
  return {
    job_id: generateJobId(),
    max_attempts: workerSettings.maxAttempts,
    backoff: workerSettings.backoff,
    correlation_id: generateCorrelationId(),
    created_at: new Date().toISOString(),
    ...options,
  };
}
