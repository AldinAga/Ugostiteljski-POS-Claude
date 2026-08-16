import { Queue, Worker, Job } from 'bullmq';
import { queueConfig, workerSettings } from '../config/index.js';
import { logger } from '../config/logger.js';
import { redis } from './redis.js';
import type { JobData, JobMetadata, JobResult } from '../types/jobs.js';

export { redis, connectRedis, disconnectRedis, checkRedisHealth } from './redis.js';

/**
 * Base class for job processors
 */
export abstract class JobProcessor<TPayload, TResult = unknown> {
  abstract readonly jobType: string;

  /**
   * Process the job
   */
  abstract process(payload: TPayload, metadata: JobMetadata): Promise<TResult>;

  /**
   * Called when job completes successfully
   */
  async onSuccess?(job: Job<JobData<TPayload>>, result: TResult): Promise<void>;

  /**
   * Called when job fails
   */
  async onFailure?(job: Job<JobData<TPayload>>, error: Error): Promise<void>;

  /**
   * Called before job starts
   */
  async onBeforeProcess?(job: Job<JobData<TPayload>>): Promise<void>;
}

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

/**
 * Create a worker for processing jobs
 */
export function createWorker<TPayload, TResult>(
  queueName: string,
  processor: JobProcessor<TPayload, TResult>
): Worker<JobData<TPayload>, JobResult<TResult>> {
  const workerLogger = logger.child({
    queue: queueName,
    processor: processor.constructor.name,
  });

  const worker = new Worker<JobData<TPayload>, JobResult<TResult>>(
    queueName,
    async (job: Job<JobData<TPayload>>) => {
      const startTime = Date.now();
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

        // If this is the last attempt, move to dead letter queue
        if (currentMetadata.attempt >= currentMetadata.max_attempts) {
          await moveToDeadLetterQueue(job, err);
        }

        throw err;
      }
    },
    {
      connection: redis,
      prefix: queueConfig.prefix,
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

  worker.on('stalled', (jobId) => {
    workerLogger.warn({ job_id: jobId }, 'Job stalled');
  });

  return worker;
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
 * Move a failed job to the dead letter queue
 */
async function moveToDeadLetterQueue<T>(
  job: Job<JobData<T>>,
  error: Error
): Promise<void> {
  try {
    const dlq = getDeadLetterQueue();

    // Add to dead letter queue with error information
    await dlq.add('dead-letter', {
      original_job: job.data,
      error: {
        message: error.message,
        stack: error.stack,
        failed_at: new Date().toISOString(),
      },
      original_queue: job.queueName,
      original_id: job.id,
    });

    logger.warn(
      {
        job_id: job.data.metadata.job_id,
        correlation_id: job.data.metadata.correlation_id,
        original_queue: job.queueName,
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
