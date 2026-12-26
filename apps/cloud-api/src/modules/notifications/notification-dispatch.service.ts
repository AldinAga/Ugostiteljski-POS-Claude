import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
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
import { demoBlockedReason, demoMailRecipient, type DemoBlockState } from '@pos/contracts';

/** Canonical DEMO_MAIL_ALLOWLIST address (string) or null when demo e-mail is off. */
export const DEMO_MAIL_ALLOWLIST = 'DEMO_MAIL_ALLOWLIST';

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
  /**
   * Absent for `webhook`, which is addressed to the tenant's system rather
   * than to a person and therefore has no recipient employee. Optional rather
   * than an empty string, so a caller cannot mistake "no recipient by design"
   * for a lookup that returned nothing.
   */
  employeeId?: string;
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
    @Inject(NOTIFICATION_QUEUE_PROVIDER) private readonly queueProvider: NotificationQueueProvider,
    // Validated, canonical DEMO_MAIL_ALLOWLIST (see config). null = a demo sends no e-mail.
    @Optional()
    @Inject(DEMO_MAIL_ALLOWLIST)
    private readonly demoMailAllowlist: string | null = null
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

    // Read from the database by the event's tenant (never from client input), in the
    // decision path itself, so a demo tenant cannot reach a real provider via any caller.
    // Only looked up when an external channel is in play: in-app has no external effect and
    // must keep working for every tenant even if this lookup fails.
    const gate = evaluation.channels.some((c) => c !== 'in_app')
      ? await this.externalGate(event.tenantId)
      : null;

    // Webhook is resolved and delivered ONCE per event, before the
    // per-employee loop and outside it.
    //
    // Putting it inside would send the same event once per matched recipient —
    // a rule matching eight staff would POST one order eight times to the same
    // integration endpoint. That is duplicate delivery, not fan-out, and it is
    // the whole reason this channel does not reuse the loop below.
    //
    // It also cannot consult isChannelAllowed(): notification_preferences is
    // keyed by (employee, channel), and there is no employee here to key on.
    // The endpoint row's `enabled` column is this channel's switch.
    if (evaluation.channels.includes('webhook')) {
      const webhookOutcome = await this.deliverWebhook(event, evaluation, gate);
      if (webhookOutcome) outcomes.push(webhookOutcome);
    }

    for (const employeeId of recipientIds) {
      for (const channel of evaluation.channels) {
        // Already handled above, once, for the whole event.
        if (channel === 'webhook') continue;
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

        const outcome = await this.deliverOne(event, evaluation, employeeId, channel, gate);
        outcomes.push(outcome);
      }
    }
    return outcomes;
  }

  /**
   * Resolve the tenant's webhook endpoint and enqueue ONE delivery for the
   * whole event. Returns undefined when the tenant has no enabled endpoint.
   *
   * Returning undefined rather than a failed row is deliberate, and it is the
   * one place this channel departs from "never drop silently". A tenant with
   * no configured integration has not failed to receive anything — there was
   * nothing to receive. Writing a `failed` row per event for every tenant that
   * never wanted webhooks would fill notification_deliveries with noise and
   * bury the failures that are real. A tenant that HAS an endpoint and cannot
   * be delivered to always gets a row.
   */
  private async deliverWebhook(
    event: BusinessEvent,
    evaluation: RuleEvaluationResult,
    gate: DemoBlockState | null
  ): Promise<DispatchOutcome | undefined> {
    const [endpoint] = await this.db
      .select({
        url: schema.notificationWebhookEndpoints.url,
        secret: schema.notificationWebhookEndpoints.secret,
      })
      .from(schema.notificationWebhookEndpoints)
      .where(
        and(
          // Tenant scoping is the predicate that matters here: an endpoint is
          // where a restaurant's own order data gets sent, so resolving one
          // from the wrong tenant would deliver one tenant's takings to
          // another's server.
          eq(schema.notificationWebhookEndpoints.tenantId, event.tenantId),
          eq(schema.notificationWebhookEndpoints.enabled, true)
        )
      )
      .limit(1);

    if (!endpoint) return undefined;

    const now = new Date();
    const [delivery] = await this.db
      .insert(schema.notificationDeliveries)
      .values({
        id: crypto.randomUUID(),
        tenantId: event.tenantId,
        notificationEventId: evaluation.notificationEventId!,
        // NULL by design: this delivery belongs to the tenant, not to a person.
        employeeId: null,
        channel: 'webhook',
        status: 'queued',
      })
      .returning();

    if (gate) return this.failBlocked(delivery.id, 'webhook', gate);

    const result = await this.queueProvider.enqueue({
      channel: 'webhook',
      tenantId: event.tenantId,
      notificationEventId: evaluation.notificationEventId!,
      notificationDeliveryId: delivery.id,
      title: event.title,
      body: event.body ?? '',
      data: { eventType: event.eventType, severity: evaluation.severity, ...event.payload },
      url: endpoint.url,
      secret: endpoint.secret,
    });

    if (!result.queued) {
      const [updated] = await this.db
        .update(schema.notificationDeliveries)
        .set({
          status: 'failed',
          failedAt: now,
          error: result.error ?? 'Webhook delivery failed to queue.',
        })
        .where(eq(schema.notificationDeliveries.id, delivery.id))
        .returning();
      return {
        channel: 'webhook',
        status: 'failed',
        deliveryId: delivery.id,
        error: updated.error ?? undefined,
      };
    }

    await this.db
      .update(schema.notificationDeliveries)
      .set({ status: 'queued', providerMessageId: result.jobId })
      .where(eq(schema.notificationDeliveries.id, delivery.id));
    return { channel: 'webhook', status: 'queued', deliveryId: delivery.id };
  }

  /**
   * null = live tenant, external channels proceed. 'demo' = tenants.is_demo. 'unknown' = the
   * tenant row is missing or the lookup threw: fail closed, so the external channels are
   * blocked (honest failed rows) instead of being treated as a live tenant.
   */
  private async externalGate(tenantId: string): Promise<DemoBlockState | null> {
    try {
      const [row] = await this.db
        .select({ isDemo: schema.tenants.isDemo })
        .from(schema.tenants)
        .where(eq(schema.tenants.id, tenantId))
        .limit(1);
      if (!row) {
        this.logger.warn(
          `Tenant ${tenantId} not found while dispatching; external channels blocked.`
        );
        return 'unknown';
      }
      return row.isDemo === true ? 'demo' : null;
    } catch (error) {
      this.logger.error(
        `is_demo lookup failed for tenant ${tenantId}; external channels blocked: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      return 'unknown';
    }
  }

  /** Terminal, honest outcome for a delivery that must not leave the system. */
  private async failBlocked(
    deliveryId: string,
    channel: NotificationChannel,
    state: DemoBlockState,
    employeeId?: string
  ): Promise<DispatchOutcome> {
    const error = demoBlockedReason(channel, state);
    await this.db
      .update(schema.notificationDeliveries)
      .set({ status: 'failed', failedAt: new Date(), error })
      .where(eq(schema.notificationDeliveries.id, deliveryId));
    this.logger.warn(`${channel} delivery ${deliveryId} blocked (${state}), nothing sent.`);
    return { ...(employeeId ? { employeeId } : {}), channel, status: 'failed', deliveryId, error };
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
    channel: NotificationChannel,
    gate: DemoBlockState | null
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

      // For a demo the provider gets the CANONICAL allowlist address, never the employee's
      // own string. An unknown tenant state has no exception.
      let to = employee.email;
      if (gate) {
        const allowed = gate === 'demo' ? demoMailRecipient(to, this.demoMailAllowlist) : null;
        if (!allowed) return this.failBlocked(delivery.id, 'email', gate, employeeId);
        to = allowed;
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
        to,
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
    if (gate) return this.failBlocked(delivery.id, 'push', gate, employeeId);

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
