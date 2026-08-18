/**
 * Notification delivery queue provider (Phase 6 §23 "Delivery Queue").
 *
 * Mirrors the ObjectStorageService / FiscalizationProvider pattern used
 * elsewhere in this repo (see object-storage.service.ts,
 * apps/site-gateway/src/components/fiscal/types.ts): a real interface, a
 * real implementation talking to actual infrastructure (BullMQ/Redis — the
 * same queue apps/cloud-worker's NotificationWorker already consumes), and
 * a Noop implementation used when that infrastructure isn't configured.
 * Callers must check isConfigured()/handle a failed enqueue() rather than
 * assume delivery succeeded.
 */
export interface NotificationQueueJob {
  /** Channel this job is for. Only 'push' is queued today; 'in_app' is
   *  written directly to the DB (no external dependency) and 'email' is a
   *  reserved-but-unimplemented adapter (§23). */
  channel: 'push';
  tenantId: string;
  employeeId: string;
  notificationEventId: string;
  notificationDeliveryId: string;
  title: string;
  body: string;
  data: Record<string, unknown>;
  /** Push tokens to fan out to for this employee/device set. */
  tokens: Array<{ token: string; platform: 'android' | 'ios' | 'web' }>;
}

export interface NotificationQueueEnqueueResult {
  queued: boolean;
  jobId?: string;
  error?: string;
}

export interface NotificationQueueProvider {
  isConfigured(): boolean;
  enqueue(job: NotificationQueueJob): Promise<NotificationQueueEnqueueResult>;
  close(): Promise<void>;
}
