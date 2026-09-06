import { errorMessage } from '../../../common/errors';
import { Logger, OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import IORedis, { Redis } from 'ioredis';
import type {
  NotificationQueueEnqueueResult,
  NotificationQueueJob,
  NotificationQueueProvider,
} from './queue-provider.interface';

/**
 * Real NotificationQueueProvider — enqueues onto the exact BullMQ queue
 * ('notification', see apps/cloud-worker/src/config/index.ts QUEUE_NAMES.NOTIFICATION)
 * that apps/cloud-worker's NotificationWorker already consumes, using the
 * same job-data envelope shape (`{ type, payload, metadata }`,
 * apps/cloud-worker/src/types/jobs.ts) so the existing worker process picks
 * these jobs up without any protocol change on the consumer side.
 *
 * Push and email share this one queue, distinguished by BullMQ job name
 * ('notification:push' / 'notification:email', matching cloud-worker's
 * JOB_TYPES.NOTIFICATION_PUSH / NOTIFICATION_EMAIL) rather than by a second
 * queue — cloud-worker's email consumer is a later task, but the name is
 * reserved now so jobs enqueued today land in the right place once it exists.
 */
export class BullMqNotificationQueueProvider implements NotificationQueueProvider, OnModuleDestroy {
  private readonly logger = new Logger(BullMqNotificationQueueProvider.name);
  private readonly connection: Redis;
  private readonly queue: Queue;
  private closed = false;

  constructor(redisUrl: string, queuePrefix: string) {
    this.connection = new IORedis(redisUrl, {
      maxRetriesPerRequest: null, // required by BullMQ
      enableReadyCheck: false,
      lazyConnect: false,
    });
    this.queue = new Queue('notification', {
      connection: this.connection,
      prefix: queuePrefix,
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 1000 },
        removeOnComplete: { age: 24 * 3600, count: 1000 },
        removeOnFail: { age: 7 * 24 * 3600, count: 5000 },
      },
    });
  }

  isConfigured(): boolean {
    return true;
  }

  async enqueue(job: NotificationQueueJob): Promise<NotificationQueueEnqueueResult> {
    // Channel-specific piece of `transport` — everything else in the
    // envelope below is shared. The email address travels under `to`
    // (see queue-provider.interface.ts EmailNotificationQueueJob) so
    // cloud-worker's email consumer and this producer agree on the key.
    const transport =
      job.channel === 'push'
        ? { tokens: job.tokens, notificationDeliveryId: job.notificationDeliveryId }
        : { to: job.to, notificationDeliveryId: job.notificationDeliveryId };
    const jobName = job.channel === 'push' ? 'notification:push' : 'notification:email';

    try {
      const bullJob = await this.queue.add(jobName, {
        type: jobName,
        payload: {
          channel: job.channel,
          recipient_id: job.employeeId,
          tenant_id: job.tenantId,
          template_id: job.notificationEventId,
          variables: { title: job.title, body: job.body, ...job.data },
          transport,
        },
        metadata: {
          job_id: job.notificationDeliveryId,
          max_attempts: 3,
          backoff: { type: 'exponential', delay: 1000 },
          correlation_id: job.notificationEventId,
          created_at: new Date().toISOString(),
        },
      });
      return { queued: true, jobId: String(bullJob.id) };
    } catch (err) {
      this.logger.error(`Failed to enqueue ${job.channel} notification job: ${errorMessage(err)}`);
      return { queued: false, error: errorMessage(err) };
    }
  }

  /**
   * NestJS lifecycle hook. Nest invokes onModuleDestroy on the *instance* a
   * `useFactory` provider returned (see notifications.module.ts) exactly as
   * it does for class providers, so registering via a factory does not stop
   * this from firing — but it only fires at all once main.ts has called
   * `app.enableShutdownHooks()`, which is why that call is now there.
   *
   * Without this, every graceful shutdown / rolling deploy left the ioredis
   * connection and BullMQ queue opened in the constructor dangling.
   */
  async onModuleDestroy(): Promise<void> {
    await this.close();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.queue.close();
    } catch (err) {
      this.logger.warn(`Error closing notification queue: ${errorMessage(err)}`);
    }
    this.connection.disconnect();
  }
}
