import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, eq, isNull } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '../../database/schema';
import { DRIZZLE_DB } from '../../database/database.module';
import type { AppConfig } from '../../config';
import type {
  NotificationChannel,
  NotificationSeverity,
  RuleEvaluationResult,
} from './notification-rule-engine.service';
import { severityAtLeast as severityAtLeastFn } from './notification-rule-engine.service';
import type { NotificationQueueProvider } from './providers/queue-provider.interface';
import { BullMqNotificationQueueProvider } from './providers/bullmq-queue.provider';
import { NoopNotificationQueueProvider } from './providers/noop-queue.provider';
import type { BusinessEvent } from './notification-rule-engine.service';

export const NOTIFICATION_QUEUE_PROVIDER = 'NOTIFICATION_QUEUE_PROVIDER';

/**
 * Factory mirroring ObjectStorageService's "optional config, fail
 * gracefully" pattern: real BullMQ provider when REDIS_URL is configured,
 * a Noop provider (honest FAILED deliveries, no crash) otherwise.
 */
export function createNotificationQueueProvider(
  configService: ConfigService<AppConfig>
): NotificationQueueProvider {
  const redis = configService.get<AppConfig['redis']>('redis');
  const queuePrefix = process.env.QUEUE_PREFIX || 'ugpos:jobs:';
  if (redis?.enabled && redis.url) {
    return new BullMqNotificationQueueProvider(redis.url, queuePrefix);
  }
  return new NoopNotificationQueueProvider();
}

export interface DispatchOutcome {
  employeeId: string;
  channel: NotificationChannel;
  status: 'queued' | 'sent' | 'delivered' | 'failed' | 'expired';
  deliveryId: string;
  error?: string;
}

@Injectable()
export class NotificationDispatchService {
  private readonly logger = new Logger(NotificationDispatchService.name);

  constructor(
    @Inject(DRIZZLE_DB) private readonly db: NodePgDatabase<typeof schema>,
    @Inject(NOTIFICATION_QUEUE_PROVIDER) private readonly queueProvider: NotificationQueueProvider
  ) {}

  /**
   * Resolve recipients (explicit list or every active employee of the
   * tenant), filter by per-employee/per-channel preferences (§26) — unless
   * the rule is locked (§26 critical/compliance override) — then create a
   * notification_deliveries row per (employee, channel) and actually
   * attempt delivery for that channel.
   */
  async dispatch(
    event: BusinessEvent,
    evaluation: RuleEvaluationResult
  ): Promise<DispatchOutcome[]> {
    if (
      evaluation.suppressed ||
      !evaluation.notificationEventId ||
      !evaluation.channels ||
      !evaluation.severity
    ) {
      return [];
    }

    const recipientIds = event.recipientEmployeeIds?.length
      ? event.recipientEmployeeIds
      : (
          await this.db
            .select({ id: schema.employees.id })
            .from(schema.employees)
            .where(
              and(
                eq(schema.employees.tenantId, event.tenantId),
                eq(schema.employees.isActive, true)
              )
            )
        ).map((r) => r.id);

    const outcomes: DispatchOutcome[] = [];
    for (const employeeId of recipientIds) {
      for (const channel of evaluation.channels) {
        const allowed =
          evaluation.isLocked ||
          (await this.isChannelAllowed(
            event.tenantId,
            employeeId,
            event.eventType,
            channel,
            evaluation.severity
          ));
        if (!allowed) continue;

        const outcome = await this.deliverOne(event, evaluation, employeeId, channel);
        outcomes.push(outcome);
      }
    }
    return outcomes;
  }

  private async isChannelAllowed(
    tenantId: string,
    employeeId: string,
    eventType: string,
    channel: NotificationChannel,
    severity: NotificationSeverity
  ): Promise<boolean> {
    const rows = await this.db
      .select()
      .from(schema.notificationPreferences)
      .where(
        and(
          eq(schema.notificationPreferences.tenantId, tenantId),
          eq(schema.notificationPreferences.employeeId, employeeId),
          eq(schema.notificationPreferences.channel, channel)
        )
      );
    const specific = rows.find((r) => r.eventType === eventType);
    const catchAll = rows.find((r) => r.eventType === '*');
    const pref = specific ?? catchAll;
    // Default when no preference row exists at all: allowed, min severity 'info'.
    if (!pref) return true;
    if (!pref.enabled) return false;
    return severityAtLeastFn(severity, pref.minSeverity as NotificationSeverity);
  }

  private async deliverOne(
    event: BusinessEvent,
    evaluation: RuleEvaluationResult,
    employeeId: string,
    channel: NotificationChannel
  ): Promise<DispatchOutcome> {
    const now = new Date();
    const [delivery] = await this.db
      .insert(schema.notificationDeliveries)
      .values({
        id: crypto.randomUUID(),
        tenantId: event.tenantId,
        notificationEventId: evaluation.notificationEventId!,
        employeeId,
        channel,
        status: 'queued',
      })
      .returning();

    if (channel === 'in_app') {
      // In-app delivery has no external dependency — the row itself IS the
      // delivery (read via GET /notifications); mark delivered immediately.
      const [updated] = await this.db
        .update(schema.notificationDeliveries)
        .set({ status: 'delivered', sentAt: now, deliveredAt: now })
        .where(eq(schema.notificationDeliveries.id, delivery.id))
        .returning();
      return { employeeId, channel, status: updated.status as any, deliveryId: delivery.id };
    }

    if (channel === 'email') {
      const [employee] = await this.db
        .select({ email: schema.employees.email })
        .from(schema.employees)
        .where(
          and(eq(schema.employees.tenantId, event.tenantId), eq(schema.employees.id, employeeId))
        );

      if (!employee?.email) {
        const [updated] = await this.db
          .update(schema.notificationDeliveries)
          .set({
            status: 'failed',
            failedAt: now,
            error: 'Employee has no email address on file.',
          })
          .where(eq(schema.notificationDeliveries.id, delivery.id))
          .returning();
        return {
          employeeId,
          channel,
          status: 'failed',
          deliveryId: delivery.id,
          error: updated.error ?? undefined,
        };
      }

      const result = await this.queueProvider.enqueue({
        channel: 'email',
        tenantId: event.tenantId,
        employeeId,
        notificationEventId: evaluation.notificationEventId!,
        notificationDeliveryId: delivery.id,
        title: event.title,
        body: event.body ?? '',
        data: { eventType: event.eventType, severity: evaluation.severity, ...event.payload },
        to: employee.email,
      });

      if (!result.queued) {
        const [updated] = await this.db
          .update(schema.notificationDeliveries)
          .set({
            status: 'failed',
            failedAt: now,
            error: result.error ?? 'Email delivery failed to queue.',
          })
          .where(eq(schema.notificationDeliveries.id, delivery.id))
          .returning();
        return {
          employeeId,
          channel,
          status: 'failed',
          deliveryId: delivery.id,
          error: updated.error ?? undefined,
        };
      }

      // No `.returning()` here, unlike the two failure branches above: those
      // read back `updated.error` to report what was persisted, whereas the
      // success return is built entirely from values already in hand.
      await this.db
        .update(schema.notificationDeliveries)
        .set({ status: 'queued', providerMessageId: result.jobId })
        .where(eq(schema.notificationDeliveries.id, delivery.id));
      return { employeeId, channel, status: 'queued', deliveryId: delivery.id };
    }

    // channel === 'push'
    const tokens = await this.db
      .select()
      .from(schema.pushTokens)
      .where(
        and(
          eq(schema.pushTokens.tenantId, event.tenantId),
          eq(schema.pushTokens.employeeId, employeeId),
          isNull(schema.pushTokens.revokedAt)
        )
      );

    if (tokens.length === 0) {
      const [updated] = await this.db
        .update(schema.notificationDeliveries)
        .set({
          status: 'failed',
          failedAt: now,
          error: 'No active push token registered for this employee.',
        })
        .where(eq(schema.notificationDeliveries.id, delivery.id))
        .returning();
      return {
        employeeId,
        channel,
        status: 'failed',
        deliveryId: delivery.id,
        error: updated.error ?? undefined,
      };
    }

    const result = await this.queueProvider.enqueue({
      channel: 'push',
      tenantId: event.tenantId,
      employeeId,
      notificationEventId: evaluation.notificationEventId!,
      notificationDeliveryId: delivery.id,
      title: event.title,
      body: event.body ?? '',
      data: { eventType: event.eventType, severity: evaluation.severity, ...event.payload },
      tokens: tokens.map((t) => ({ token: t.token, platform: t.platform as any })),
    });

    if (!result.queued) {
      const [updated] = await this.db
        .update(schema.notificationDeliveries)
        .set({
          status: 'failed',
          failedAt: now,
          error: result.error ?? 'Push delivery failed to queue.',
        })
        .where(eq(schema.notificationDeliveries.id, delivery.id))
        .returning();
      return {
        employeeId,
        channel,
        status: 'failed',
        deliveryId: delivery.id,
        error: updated.error ?? undefined,
      };
    }

    // No `.returning()` here, unlike the two failure branches above: those read
    // back `updated.error` to report what was persisted, whereas the success
    // return is built entirely from values already in hand. Fetching the row
    // only to discard it is a wasted round trip on the hot path.
    await this.db
      .update(schema.notificationDeliveries)
      .set({ status: 'queued', providerMessageId: result.jobId })
      .where(eq(schema.notificationDeliveries.id, delivery.id));
    return { employeeId, channel, status: 'queued', deliveryId: delivery.id };
  }
}
