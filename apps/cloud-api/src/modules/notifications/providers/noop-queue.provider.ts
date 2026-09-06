import type {
  NotificationQueueEnqueueResult,
  NotificationQueueJob,
  NotificationQueueProvider,
} from './queue-provider.interface';

/**
 * Fallback NotificationQueueProvider used when REDIS_URL isn't configured.
 *
 * Never pretends a push was queued — enqueue() always returns a clear,
 * honest failure so the caller records a FAILED delivery row with a
 * diagnosable reason instead of silently dropping the notification.
 */
export class NoopNotificationQueueProvider implements NotificationQueueProvider {
  isConfigured(): boolean {
    return false;
  }

  async enqueue(job: NotificationQueueJob): Promise<NotificationQueueEnqueueResult> {
    return {
      queued: false,
      error: `Notification delivery queue not configured (REDIS_URL unset) — ${job.channel} notification not sent.`,
    };
  }

  async close(): Promise<void> {
    // nothing to close
  }
}
