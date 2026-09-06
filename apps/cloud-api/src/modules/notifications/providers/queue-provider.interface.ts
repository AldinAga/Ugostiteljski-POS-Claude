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
/** Fields shared by every queued channel — 'in_app' is written directly to
 *  the DB (no external dependency) and never reaches this queue. */
interface NotificationQueueJobBase {
  tenantId: string;
  employeeId: string;
  notificationEventId: string;
  notificationDeliveryId: string;
  title: string;
  body: string;
  data: Record<string, unknown>;
}

export interface PushNotificationQueueJob extends NotificationQueueJobBase {
  channel: 'push';
  /** Push tokens to fan out to for this employee/device set. */
  tokens: Array<{ token: string; platform: 'android' | 'ios' | 'web' }>;
}

export interface EmailNotificationQueueJob extends NotificationQueueJobBase {
  channel: 'email';
  /** Resolved recipient address (employees.email), looked up tenant-scoped
   *  before this job is built — never re-resolved by the consumer. */
  to: string;
}

export type NotificationQueueJob = PushNotificationQueueJob | EmailNotificationQueueJob;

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
