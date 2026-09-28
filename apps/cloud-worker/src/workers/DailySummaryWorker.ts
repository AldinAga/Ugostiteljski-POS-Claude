import { JobProcessor } from '../queue/processor.js';
import { JOB_TYPES, QUEUE_NAMES, internalJobsConfig } from '../config/index.js';
import { runDailySummary, type DailySummaryResult } from '../jobs/daily-summary.js';
import type { JobMetadata } from '../types/jobs.js';

export type DailySummaryPayload = Record<string, never>;

/** Thin adapter: the repeat schedule lives in workers/index.ts. */
export class DailySummaryWorker extends JobProcessor<DailySummaryPayload, DailySummaryResult> {
  readonly queueName = QUEUE_NAMES.DAILY_SUMMARY;
  readonly jobType = JOB_TYPES.DAILY_SUMMARY;

  async process(
    _payload: DailySummaryPayload,
    _metadata: JobMetadata
  ): Promise<DailySummaryResult> {
    return runDailySummary(internalJobsConfig);
  }
}
