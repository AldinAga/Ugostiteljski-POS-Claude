import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { and, count, desc, eq, inArray, isNull, type SQL } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '../../database/schema';
import { DRIZZLE_DB } from '../../database/database.module';
import {
  NotificationRuleEngineService,
  DEFAULT_RULE_CATALOG,
  type BusinessEvent,
} from './notification-rule-engine.service';
import { NotificationDispatchService } from './notification-dispatch.service';
import type {
  UpdateNotificationRuleDto,
  SetNotificationPreferenceDto,
  RegisterPushTokenDto,
  ListNotificationsQueryDto,
  CreateWebhookEndpointDto,
  UpdateWebhookEndpointDto,
} from './notifications.dto';

const WEBHOOK_SECRET_BYTES = 32;

function generateWebhookSecret(): string {
  return crypto.randomBytes(WEBHOOK_SECRET_BYTES).toString('hex');
}

/** Strips `secret` before a webhook endpoint row is ever returned to a caller. */
function toPublicWebhookEndpoint<T extends { secret: string }>(row: T): Omit<T, 'secret'> {
  const { secret: _secret, ...rest } = row;
  return rest;
}

const SEVERITY_ORDER = ['info', 'warning', 'high', 'critical'] as const;

// Same convention as PaymentService (DEFAULT_PAGE_SIZE / MAX_PAGE_SIZE +
// clampPage/clampPageSize) — see payment.service.ts.
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;

@Injectable()
export class NotificationsService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: NodePgDatabase<typeof schema>,
    private readonly ruleEngine: NotificationRuleEngineService,
    private readonly dispatch: NotificationDispatchService
  ) {}

  // -------------------------------------------------------------------------
  // Ingestion — the entry point other domain modules call to raise a
  // business event (Phase 6 §23-24). Kept as a plain service method (not an
  // HTTP endpoint) since callers are other in-process modules; wiring every
  // producer (inventory low-stock, KDS late ticket, cash discrepancy, ...)
  // into this call is intentionally OUT OF SCOPE for this round — see final
  // report — but the ingestion contract itself is real and tested.
  // -------------------------------------------------------------------------
  async raiseEvent(event: BusinessEvent) {
    const evaluation = await this.ruleEngine.evaluateEvent(event);
    if (evaluation.suppressed) {
      return { evaluation, deliveries: [] };
    }
    const deliveries = await this.dispatch.dispatch(event, evaluation);
    return { evaluation, deliveries };
  }

  // -------------------------------------------------------------------------
  // Notifications (in-app feed) — EPIC-620
  // -------------------------------------------------------------------------

  /**
   * Every filter is pushed into the SQL WHERE and the result set is paged.
   * This used to SELECT an employee's entire notification-delivery history
   * and then filter/sort it in application memory, so both response time and
   * heap use grew without bound as a tenant aged.
   */
  private feedPredicates(
    tenantId: string,
    employeeId: string,
    query: ListNotificationsQueryDto
  ): SQL[] {
    const predicates: SQL[] = [
      eq(schema.notificationDeliveries.tenantId, tenantId),
      eq(schema.notificationDeliveries.employeeId, employeeId),
      eq(schema.notificationDeliveries.channel, 'in_app'),
    ];
    if (query.status) predicates.push(eq(schema.notificationEvents.status, query.status));
    if (query.locationId)
      predicates.push(eq(schema.notificationEvents.locationId, query.locationId));
    if (query.minSeverity) {
      // Severity is an enum, not an ordered numeric column — express
      // ">= minSeverity" as membership in the ranked tail so it stays in SQL.
      const atLeast = SEVERITY_ORDER.slice(SEVERITY_ORDER.indexOf(query.minSeverity));
      predicates.push(inArray(schema.notificationEvents.severity, [...atLeast]));
    }
    return predicates;
  }

  async countForEmployee(
    tenantId: string,
    employeeId: string,
    query: ListNotificationsQueryDto
  ): Promise<number> {
    const [row] = await this.db
      .select({ value: count() })
      .from(schema.notificationDeliveries)
      .innerJoin(
        schema.notificationEvents,
        eq(schema.notificationDeliveries.notificationEventId, schema.notificationEvents.id)
      )
      .where(and(...this.feedPredicates(tenantId, employeeId, query)));
    return Number(row?.value ?? 0);
  }

  async listForEmployee(tenantId: string, employeeId: string, query: ListNotificationsQueryDto) {
    const page = this.clampPage(query.page);
    const pageSize = this.clampPageSize(query.pageSize);

    const deliveries = await this.db
      .select({
        deliveryId: schema.notificationDeliveries.id,
        deliveryStatus: schema.notificationDeliveries.status,
        deliveredAt: schema.notificationDeliveries.deliveredAt,
        event: schema.notificationEvents,
      })
      .from(schema.notificationDeliveries)
      .innerJoin(
        schema.notificationEvents,
        eq(schema.notificationDeliveries.notificationEventId, schema.notificationEvents.id)
      )
      .where(and(...this.feedPredicates(tenantId, employeeId, query)))
      .orderBy(desc(schema.notificationEvents.lastDetectedAt))
      .limit(pageSize)
      .offset((page - 1) * pageSize);

    return deliveries.map((d) => ({
      deliveryId: d.deliveryId,
      deliveryStatus: d.deliveryStatus,
      deliveredAt: d.deliveredAt,
      id: d.event.id,
      eventType: d.event.eventType,
      severity: d.event.severity,
      status: d.event.status,
      title: d.event.title,
      body: d.event.body,
      payload: d.event.payload,
      firstDetectedAt: d.event.firstDetectedAt,
      lastDetectedAt: d.event.lastDetectedAt,
      recoveredAt: d.event.recoveredAt,
      occurrenceCount: d.event.occurrenceCount,
    }));
  }

  private clampPage(page?: number): number {
    if (page === undefined || page === null) return 1;
    return Math.max(Math.trunc(page), 1);
  }

  private clampPageSize(pageSize?: number): number {
    if (pageSize === undefined || pageSize === null) return DEFAULT_PAGE_SIZE;
    return Math.min(Math.max(Math.trunc(pageSize), 1), MAX_PAGE_SIZE);
  }

  async acknowledge(tenantId: string, employeeId: string, deliveryId: string) {
    const [row] = await this.db
      .update(schema.notificationDeliveries)
      .set({ status: 'delivered', deliveredAt: new Date() })
      .where(
        and(
          eq(schema.notificationDeliveries.id, deliveryId),
          eq(schema.notificationDeliveries.tenantId, tenantId),
          eq(schema.notificationDeliveries.employeeId, employeeId)
        )
      )
      .returning();
    if (!row) throw new NotFoundException('Notification delivery not found');
    return row;
  }

  // -------------------------------------------------------------------------
  // Rules — EPIC-621, tenant-editable, seeded lazily from DEFAULT_RULE_CATALOG
  // -------------------------------------------------------------------------

  async listRules(tenantId: string) {
    // Ensure every catalog entry has a row so the UI always shows the full
    // configurable set, not just the ones already triggered once.
    for (const template of DEFAULT_RULE_CATALOG) {
      await this.ruleEngine.ensureRule(tenantId, template.eventType);
    }
    return this.db
      .select()
      .from(schema.notificationRules)
      .where(eq(schema.notificationRules.tenantId, tenantId));
  }

  async updateRule(tenantId: string, ruleId: string, data: UpdateNotificationRuleDto) {
    const [existing] = await this.db
      .select()
      .from(schema.notificationRules)
      .where(
        and(
          eq(schema.notificationRules.id, ruleId),
          eq(schema.notificationRules.tenantId, tenantId)
        )
      );
    if (!existing) throw new NotFoundException('Notification rule not found');

    if (existing.isLocked && data.enabled === false) {
      throw new BadRequestException(
        'This rule is locked (critical/compliance) and cannot be disabled.'
      );
    }

    const [row] = await this.db
      .update(schema.notificationRules)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(schema.notificationRules.id, ruleId))
      .returning();
    return row;
  }

  // -------------------------------------------------------------------------
  // Preferences — §26
  // -------------------------------------------------------------------------

  async listPreferences(tenantId: string, employeeId: string) {
    return this.db
      .select()
      .from(schema.notificationPreferences)
      .where(
        and(
          eq(schema.notificationPreferences.tenantId, tenantId),
          eq(schema.notificationPreferences.employeeId, employeeId)
        )
      );
  }

  async setPreference(tenantId: string, employeeId: string, dto: SetNotificationPreferenceDto) {
    const [row] = await this.db
      .insert(schema.notificationPreferences)
      .values({
        id: crypto.randomUUID(),
        tenantId,
        employeeId,
        eventType: dto.eventType,
        channel: dto.channel,
        enabled: dto.enabled,
        minSeverity: dto.minSeverity ?? 'info',
      })
      .onConflictDoUpdate({
        target: [
          schema.notificationPreferences.tenantId,
          schema.notificationPreferences.employeeId,
          schema.notificationPreferences.eventType,
          schema.notificationPreferences.channel,
        ],
        set: {
          enabled: dto.enabled,
          minSeverity: dto.minSeverity ?? 'info',
          updatedAt: new Date(),
        },
      })
      .returning();
    return row;
  }

  // -------------------------------------------------------------------------
  // Outbound webhook endpoints — see notifications.dto.ts's comment block
  // above CreateWebhookEndpointDto for what this configures and its one
  // real limitation (only one enabled endpoint per tenant is dispatched to).
  // `secret` never leaves this service after creation/regeneration; every
  // list/update read goes through toPublicWebhookEndpoint() first.
  // -------------------------------------------------------------------------

  async listWebhookEndpoints(tenantId: string) {
    const rows = await this.db
      .select()
      .from(schema.notificationWebhookEndpoints)
      .where(eq(schema.notificationWebhookEndpoints.tenantId, tenantId))
      .orderBy(desc(schema.notificationWebhookEndpoints.createdAt));
    return rows.map(toPublicWebhookEndpoint);
  }

  /** Secret is generated here, never client-supplied, and returned exactly once in this response. */
  async createWebhookEndpoint(tenantId: string, dto: CreateWebhookEndpointDto) {
    const secret = generateWebhookSecret();
    const [row] = await this.db
      .insert(schema.notificationWebhookEndpoints)
      .values({
        id: crypto.randomUUID(),
        tenantId,
        url: dto.url,
        secret,
        enabled: true,
        description: dto.description,
      })
      .returning();
    // The one response that DOES include the real secret -- the only chance
    // the caller gets to see it, mirroring device pairing-code issuance.
    return { ...toPublicWebhookEndpoint(row), secret };
  }

  async updateWebhookEndpoint(tenantId: string, id: string, dto: UpdateWebhookEndpointDto) {
    const nextSecret = dto.regenerateSecret ? generateWebhookSecret() : undefined;
    const [row] = await this.db
      .update(schema.notificationWebhookEndpoints)
      .set({
        ...(dto.url !== undefined ? { url: dto.url } : {}),
        ...(dto.enabled !== undefined ? { enabled: dto.enabled } : {}),
        ...(dto.description !== undefined ? { description: dto.description } : {}),
        ...(nextSecret !== undefined ? { secret: nextSecret } : {}),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.notificationWebhookEndpoints.id, id),
          eq(schema.notificationWebhookEndpoints.tenantId, tenantId)
        )
      )
      .returning();
    if (!row) throw new NotFoundException('Webhook endpoint not found');
    return nextSecret !== undefined
      ? { ...toPublicWebhookEndpoint(row), secret: nextSecret }
      : toPublicWebhookEndpoint(row);
  }

  async deleteWebhookEndpoint(tenantId: string, id: string) {
    const [row] = await this.db
      .delete(schema.notificationWebhookEndpoints)
      .where(
        and(
          eq(schema.notificationWebhookEndpoints.id, id),
          eq(schema.notificationWebhookEndpoints.tenantId, tenantId)
        )
      )
      .returning();
    if (!row) throw new NotFoundException('Webhook endpoint not found');
  }

  // -------------------------------------------------------------------------
  // Push tokens — §49
  // -------------------------------------------------------------------------

  async registerPushToken(tenantId: string, employeeId: string, dto: RegisterPushTokenDto) {
    const [row] = await this.db
      .insert(schema.pushTokens)
      .values({
        id: crypto.randomUUID(),
        tenantId,
        employeeId,
        token: dto.token,
        platform: dto.platform,
        deviceId: dto.deviceId,
        lastSeenAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [schema.pushTokens.tenantId, schema.pushTokens.token],
        set: {
          employeeId,
          platform: dto.platform,
          deviceId: dto.deviceId,
          lastSeenAt: new Date(),
          revokedAt: null,
          updatedAt: new Date(),
        },
      })
      .returning();
    return row;
  }

  async revokePushToken(tenantId: string, employeeId: string, tokenId: string) {
    const [row] = await this.db
      .update(schema.pushTokens)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(schema.pushTokens.id, tokenId),
          eq(schema.pushTokens.tenantId, tenantId),
          eq(schema.pushTokens.employeeId, employeeId)
        )
      )
      .returning();
    if (!row) throw new NotFoundException('Push token not found');
    return row;
  }

  async listPushTokens(tenantId: string, employeeId: string) {
    return this.db
      .select()
      .from(schema.pushTokens)
      .where(
        and(
          eq(schema.pushTokens.tenantId, tenantId),
          eq(schema.pushTokens.employeeId, employeeId),
          isNull(schema.pushTokens.revokedAt)
        )
      );
  }
}
