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
 *  the DB (no external dependency) and never reaches this queue.
 *
 *  `employeeId` is NOT here, though push and email both have one. Webhook is
 *  addressed to a tenant's system rather than to a person, so it genuinely has
 *  no recipient employee. Keeping the field in the base would force the
 *  webhook branch to pass an empty string or a placeholder, which reads at
 *  every later call site like a resolved value that happens to be blank. The
 *  two channels that have a recipient declare it themselves. */
interface NotificationQueueJobBase {
  tenantId: string;
  notificationEventId: string;
  notificationDeliveryId: string;
  title: string;
  body: string;
  data: Record<string, unknown>;
}

export interface PushNotificationQueueJob extends NotificationQueueJobBase {
  channel: 'push';
  employeeId: string;
  /** Push tokens to fan out to for this employee/device set. */
  tokens: Array<{ token: string; platform: 'android' | 'ios' | 'web' }>;
}

export interface EmailNotificationQueueJob extends NotificationQueueJobBase {
  channel: 'email';
  employeeId: string;
  /** Resolved recipient address (employees.email), looked up tenant-scoped
   *  before this job is built — never re-resolved by the consumer. */
  to: string;
}

export interface WebhookNotificationQueueJob extends NotificationQueueJobBase {
  channel: 'webhook';
  /** The tenant's endpoint, resolved tenant-scoped from
   *  notification_webhook_endpoints before this job is built — never
   *  re-resolved by the consumer, exactly as email's address is not. */
  url: string;
  /** That endpoint's signing secret. Travels on the job because the worker
   *  has to sign with it and has no other route to it; it is never logged and
   *  never written to notification_deliveries.error. */
  secret: string;
}

export type NotificationQueueJob =
  PushNotificationQueueJob | EmailNotificationQueueJob | WebhookNotificationQueueJob;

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
