import type { Job } from 'bullmq';
import type { JobData, JobMetadata } from '../types/jobs.js';

/**
 * Base class for job processors.
 *
 * Lives in its own module (rather than in queue/index.ts) so a processor can
 * be imported — and unit-tested — without pulling in queue/redis.ts, which
 * constructs a live ioredis client as a module side effect.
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
