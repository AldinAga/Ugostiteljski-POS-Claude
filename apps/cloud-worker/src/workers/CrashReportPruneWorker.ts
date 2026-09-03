import type { Logger } from 'pino';
import { JobProcessor } from '../queue/processor.js';
import {
  JOB_TYPES,
  QUEUE_NAMES,
  crashReportRetentionConfig,
  databaseConfig,
} from '../config/index.js';
import { logger as rootLogger } from '../config/logger.js';
import {
  PgCrashReportPruneStore,
  type CrashReportPruneStore,
} from '../retention/crash-report-prune.store.js';
import type { JobMetadata } from '../types/jobs.js';

/** Fixed by PLAN.md B3 — not an env-configurable knob, unlike retention days. */
const BATCH_SIZE = 1000;

export interface CrashReportPrunePayload {
  /** Reserved for a future manual "prune now" trigger; the scheduled run passes {}. */
  reason?: string;
}

export interface CrashReportPruneResult {
  deleted: number;
  cutoff: string;
  /** True when another worker instance already held the advisory lock. */
  skipped: boolean;
}

/**
 * CrashReportPruneWorker — consumer for the `crash-report-prune` queue.
 *
 * Deletes `crash_reports` rows (apps/cloud-api/src/database/migrations/
 * 0018_crash_reports.sql) whose `last_reported_at` — the server RECEIPT
 * clock, never the client's untrusted `occurredAt` — is older than
 * `CRASH_REPORT_RETENTION_DAYS` (default 90). Runs on a daily BullMQ
 * repeatable schedule (see workers/index.ts for where the repeat is
 * registered — this class itself is schedule-agnostic and just processes
 * whatever job lands on its queue).
 *
 * No tombstone on delete — deliberately (see the migration's own comment,
 * and PLAN.md B3/R3): an incident silent past the retention window is
 * deleted and reappears with report_count=1 on recurrence. A tombstone table
 * fed by the SAME anonymous, unauthenticated write endpoint
 * (POST /api/v1/telemetry/crash) would just be a second unbounded table, and
 * because `app_version` is already part of the dedupe key, a genuine
 * regression in a later release becomes a fresh row on its own regardless of
 * whether the old one was ever tombstoned.
 *
 * Concurrency: a Postgres advisory lock (CrashReportPruneStore) ensures at
 * most one worker instance runs a prune pass at a time, so two replicas
 * whose daily schedules land at the same moment do not both scan/delete
 * concurrently. A worker that fails to acquire the lock treats that as a
 * normal "someone else has this" outcome, not an error — it logs and
 * returns `skipped: true` rather than retrying immediately.
 */
export class CrashReportPruneWorker extends JobProcessor<
  CrashReportPrunePayload,
  CrashReportPruneResult
> {
  readonly queueName = QUEUE_NAMES.CRASH_REPORT_PRUNE;
  readonly jobType = JOB_TYPES.CRASH_REPORT_PRUNE;

  private readonly log: Logger;
  private readonly store: CrashReportPruneStore | null;
  private readonly retentionDays: number;
  private readonly batchSize: number;

  constructor(
    options: {
      store?: CrashReportPruneStore | null;
      logger?: Logger;
      retentionDays?: number;
      batchSize?: number;
    } = {}
  ) {
    super();
    this.log = options.logger ?? rootLogger.child({ worker: 'CrashReportPruneWorker' });
    this.retentionDays = options.retentionDays ?? crashReportRetentionConfig.retentionDays;
    this.batchSize = options.batchSize ?? BATCH_SIZE;
    if (options.store !== undefined) {
      this.store = options.store;
    } else {
      // Same "optional external dependency" contract as NotificationWorker:
      // without DATABASE_URL the process still boots, this job just cannot
      // run and says so honestly rather than silently no-op'ing (a silent
      // no-op here would look, from the outside, exactly like "nothing to
      // prune" instead of "not configured").
      this.store = databaseConfig.enabled ? new PgCrashReportPruneStore() : null;
    }
  }

  async process(
    _payload: CrashReportPrunePayload,
    _metadata: JobMetadata
  ): Promise<CrashReportPruneResult> {
    if (!this.store) {
      throw new Error(
        'DATABASE_URL is not configured for cloud-worker; crash_reports cannot be pruned. Job left for retry.'
      );
    }

    const cutoff = new Date(Date.now() - this.retentionDays * 24 * 60 * 60 * 1000);
    const cutoffIso = cutoff.toISOString();

    try {
      const acquired = await this.store.tryAcquireLock();
      if (!acquired) {
        this.log.info(
          { cutoff: cutoffIso },
          'crash_reports prune: advisory lock held by another worker instance; skipping this run'
        );
        return { deleted: 0, cutoff: cutoffIso, skipped: true };
      }

      try {
        let totalDeleted = 0;
        // Loop until a batch comes back short of BATCH_SIZE (PLAN.md B3) —
        // that is the signal there is nothing left past the cutoff right
        // now, without ever running one unbounded delete.
        let lastBatch = this.batchSize;
        while (lastBatch === this.batchSize) {
          lastBatch = await this.store.deleteBatch(cutoff, this.batchSize);
          totalDeleted += lastBatch;
        }

        this.log.info(
          { deleted: totalDeleted, cutoff: cutoffIso, retention_days: this.retentionDays },
          'crash_reports prune run complete'
        );

        return { deleted: totalDeleted, cutoff: cutoffIso, skipped: false };
      } finally {
        // Only ever release a lock we actually acquired.
        await this.store.releaseLock();
      }
    } finally {
      // Close the store's connection on every path, including "lock already
      // held" — tryAcquireLock() still opens PgCrashReportPruneStore's
      // dedicated connection, so skipping the close there would leak it.
      await this.store.close();
    }
  }
}
