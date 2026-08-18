import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '../../database/schema';
import { DRIZZLE_DB } from '../../database/database.module';
import { NotificationRuleEngineService, DEFAULT_RULE_CATALOG, type BusinessEvent } from './notification-rule-engine.service';
import { NotificationDispatchService } from './notification-dispatch.service';
import type { UpdateNotificationRuleDto, SetNotificationPreferenceDto, RegisterPushTokenDto, ListNotificationsQueryDto } from './notifications.dto';

const SEVERITY_ORDER = ['info', 'warning', 'high', 'critical'] as const;

@Injectable()
export class NotificationsService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: NodePgDatabase<typeof schema>,
    private readonly ruleEngine: NotificationRuleEngineService,
    private readonly dispatch: NotificationDispatchService,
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

  async listForEmployee(tenantId: string, employeeId: string, query: ListNotificationsQueryDto) {
    const deliveries = await this.db
      .select({
        deliveryId: schema.notificationDeliveries.id,
        deliveryStatus: schema.notificationDeliveries.status,
        deliveredAt: schema.notificationDeliveries.deliveredAt,
        event: schema.notificationEvents,
      })
      .from(schema.notificationDeliveries)
      .innerJoin(schema.notificationEvents, eq(schema.notificationDeliveries.notificationEventId, schema.notificationEvents.id))
      .where(
        and(
          eq(schema.notificationDeliveries.tenantId, tenantId),
          eq(schema.notificationDeliveries.employeeId, employeeId),
          eq(schema.notificationDeliveries.channel, 'in_app'),
        ),
      )
      .orderBy(desc(schema.notificationEvents.lastDetectedAt));

    return deliveries
      .filter((d) => (query.status ? d.event.status === query.status : true))
      .filter((d) => (query.locationId ? d.event.locationId === query.locationId : true))
      .filter((d) =>
        query.minSeverity
          ? SEVERITY_ORDER.indexOf(d.event.severity as any) >= SEVERITY_ORDER.indexOf(query.minSeverity)
          : true,
      )
      .map((d) => ({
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

  async acknowledge(tenantId: string, employeeId: string, deliveryId: string) {
    const [row] = await this.db
      .update(schema.notificationDeliveries)
      .set({ status: 'delivered', deliveredAt: new Date() })
      .where(
        and(
          eq(schema.notificationDeliveries.id, deliveryId),
          eq(schema.notificationDeliveries.tenantId, tenantId),
          eq(schema.notificationDeliveries.employeeId, employeeId),
        ),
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
    return this.db.select().from(schema.notificationRules).where(eq(schema.notificationRules.tenantId, tenantId));
  }

  async updateRule(tenantId: string, ruleId: string, data: UpdateNotificationRuleDto) {
    const [existing] = await this.db
      .select()
      .from(schema.notificationRules)
      .where(and(eq(schema.notificationRules.id, ruleId), eq(schema.notificationRules.tenantId, tenantId)));
    if (!existing) throw new NotFoundException('Notification rule not found');

    if (existing.isLocked && data.enabled === false) {
      throw new BadRequestException('This rule is locked (critical/compliance) and cannot be disabled.');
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
      .where(and(eq(schema.notificationPreferences.tenantId, tenantId), eq(schema.notificationPreferences.employeeId, employeeId)));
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
        set: { enabled: dto.enabled, minSeverity: dto.minSeverity ?? 'info', updatedAt: new Date() },
      })
      .returning();
    return row;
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
        set: { employeeId, platform: dto.platform, deviceId: dto.deviceId, lastSeenAt: new Date(), revokedAt: null, updatedAt: new Date() },
      })
      .returning();
    return row;
  }

  async revokePushToken(tenantId: string, employeeId: string, tokenId: string) {
    const [row] = await this.db
      .update(schema.pushTokens)
      .set({ revokedAt: new Date() })
      .where(and(eq(schema.pushTokens.id, tokenId), eq(schema.pushTokens.tenantId, tenantId), eq(schema.pushTokens.employeeId, employeeId)))
      .returning();
    if (!row) throw new NotFoundException('Push token not found');
    return row;
  }

  async listPushTokens(tenantId: string, employeeId: string) {
    return this.db
      .select()
      .from(schema.pushTokens)
      .where(and(eq(schema.pushTokens.tenantId, tenantId), eq(schema.pushTokens.employeeId, employeeId), isNull(schema.pushTokens.revokedAt)));
  }
}
