import { JobProcessor } from '../queue/processor.js';
import { JOB_TYPES, QUEUE_NAMES, internalJobsConfig } from '../config/index.js';
import { logger } from '../config/logger.js';
import {
  runParentLinkTask,
  type ParentLinkResult,
  type ParentLinkTask,
} from '../jobs/parent-link.js';
import type { JobMetadata } from '../types/jobs.js';

export interface ParentFeedPayload {
  /** 'feed' = poll the parent's change feed (every minute); 'sweep' = hourly licence refresh. */
  task: ParentLinkTask;
}

/** Shape of `stuck` in cloud-api's FeedSyncResult. */
interface StuckRow {
  seq: number;
  clientId: string;
  kind: string;
  attempts: number;
  code: string;
}

/**
 * Replaces the old no-op EntitlementRefreshWorker. Thin adapter: the repeat schedules live in
 * workers/index.ts and the work itself in cloud-api (ParentSyncService).
 */
export class ParentFeedWorker extends JobProcessor<ParentFeedPayload, ParentLinkResult> {
  readonly queueName = QUEUE_NAMES.PARENT_FEED;
  readonly jobType = JOB_TYPES.PARENT_FEED_POLL;
  private warnedUnconfigured = false;

  constructor(private readonly run: typeof runParentLinkTask = runParentLinkTask) {
    super();
  }

  async process(payload: ParentFeedPayload, _metadata: JobMetadata): Promise<ParentLinkResult> {
    const result = await this.run(internalJobsConfig, payload.task);
    if (result.configured === false && !this.warnedUnconfigured) {
      this.warnedUnconfigured = true;
      logger.warn(
        { reason: result.reason },
        'veza sa Centralnim adminom nije podešena - ništa se ne sinhronizuje'
      );
    }
    // cloud-api answers 200 for a stuck feed row (it reports the state rather than hiding it),
    // so the HTTP layer alone would let this job "complete" every minute while a restaurant
    // waits to be provisioned. Throwing makes it a failed job: visible, retried with backoff,
    // and each retry is another counted attempt towards the skip budget.
    const stuck = (result as { stuck?: StuckRow }).stuck;
    if (stuck) {
      throw new Error(
        `parent feed zapeo na redu seq=${stuck.seq} (klijent=${stuck.clientId}, vrsta=${stuck.kind}, kod=${stuck.code}, pokušaj ${stuck.attempts})`
      );
    }
    return result;
  }
}
