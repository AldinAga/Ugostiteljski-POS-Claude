import type { Queue } from 'bullmq';
import { JOB_TYPES } from '../config/index.js';
import { createJobMetadata } from '../queue/index.js';
import type { JobData } from '../types/jobs.js';

/**
 * Scheduling of the delayed "poll Expo for receipts" pass.
 *
 * This uses BullMQ's own delayed-job support (`{ delay }`) rather than a
 * setTimeout in the worker process: a hand-rolled timer dies with the process,
 * would be duplicated across every replica, and cannot survive the ~15 minute
 * (and, on re-check, multi-hour) waits Expo's receipt availability window
 * implies. A delayed job lives in Redis and is picked up by whichever replica
 * is alive when it becomes due.
 */

export interface ReceiptCheckPayload {
  /** notification_deliveries.id to reconcile. */
  deliveryId: string;
  tenantId: string;
  /** 1-indexed poll number this job represents. */
  check: number;
  /** Hard cap on polls; after this we stop and leave the row at 'sent'. */
  maxChecks: number;
}

export interface ReceiptScheduler {
  /** Enqueue a receipts poll to run after `delayMs`. */
  schedule(payload: ReceiptCheckPayload, delayMs: number): Promise<void>;
}

/**
 * BullMQ-backed scheduler.
 *
 * The jobId is deterministic (`receipt:<deliveryId>:<check>`) so a duplicate
 * schedule — e.g. two workers racing on the same delivery, or a job re-run
 * after a crash — collapses onto the same delayed job instead of producing a
 * second poll. BullMQ silently ignores an add() for an existing jobId.
 */
export class BullMqReceiptScheduler implements ReceiptScheduler {
  constructor(private readonly queue: Queue<JobData<ReceiptCheckPayload>>) {}

  async schedule(payload: ReceiptCheckPayload, delayMs: number): Promise<void> {
    const data: JobData<ReceiptCheckPayload> = {
      type: JOB_TYPES.NOTIFICATION_RECEIPT_CHECK,
      payload,
      metadata: createJobMetadata(),
    };
    await this.queue.add(JOB_TYPES.NOTIFICATION_RECEIPT_CHECK, data, {
      delay: delayMs,
      jobId: `receipt:${payload.deliveryId}:${payload.check}`,
    });
  }
}
