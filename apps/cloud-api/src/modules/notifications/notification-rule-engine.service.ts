import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '../../database/schema';
import { DRIZZLE_DB } from '../../database/database.module';

export type NotificationSeverity = 'info' | 'warning' | 'high' | 'critical';
/**
 * Delivery channels. `webhook` differs from the other three in who it
 * addresses: in_app, push and email all reach a PERSON and are filtered by
 * that person's notification_preferences, while webhook reaches the tenant's
 * own software and is switched on or off by its endpoint row instead. See
 * NotificationDispatchService.dispatch.
 */
export type NotificationChannel = 'in_app' | 'push' | 'email' | 'webhook';

const SEVERITY_RANK: Record<NotificationSeverity, number> = {
  info: 0,
  warning: 1,
  high: 2,
  critical: 3,
};

export function severityAtLeast(actual: NotificationSeverity, min: NotificationSeverity): boolean {
  return SEVERITY_RANK[actual] >= SEVERITY_RANK[min];
}

/**
 * A single field comparator evaluated against the business event payload.
 * `field` supports one level of dot-path (e.g. 'quantityOnHand').
 */
export interface RuleCondition {
  field: string;
  op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte';
  value: number | string | boolean;
}

/**
 * A business event raised by another domain module (inventory, KDS, cash,
 * fiscalization, infrastructure, subscription — Phase 6 §24) and fed into
 * the Notification Rule Engine (§23: Business Event -> Rule Engine ->
 * Notification Event -> Delivery Queue).
 *
 * `dedupKey` MUST be stable for "the same underlying condition instance"
 * (e.g. `inventory.low_stock:{productId}`, `kds.station_offline:{stationId}`)
 * so ALERT DEDUPLICATION (§28) can collapse repeated firings into one
 * event with occurrence_count, and pair a later `recovered: true` firing
 * with the same key back to the original alert.
 */
export interface BusinessEvent {
  tenantId: string;
  eventType: string;
  dedupKey: string;
  locationId?: string;
  title: string;
  body?: string;
  payload?: Record<string, unknown>;
  /** True when this firing means the underlying condition has cleared
   *  (§28's "KDS Kitchen Online / Recovered"). */
  recovered?: boolean;
  /** Explicit recipient set; when omitted, dispatch defaults to every
   *  active employee of the tenant (further filtered by preferences). */
  recipientEmployeeIds?: string[];
}

export interface RuleEvaluationResult {
  matched: boolean;
  suppressed: boolean;
  reason?: string;
  ruleId?: string;
  notificationEventId?: string;
  isNewOccurrence: boolean;
  isRecovery: boolean;
  severity?: NotificationSeverity;
  channels?: NotificationChannel[];
  /** True when the underlying rule is locked (§26 — critical/compliance
   *  rules that Owner/Admin cannot fully silence via preferences). */
  isLocked?: boolean;
}

interface RuleTemplate {
  ruleKey: string;
  eventType: string;
  category: string;
  name: string;
  severity: NotificationSeverity;
  channels: NotificationChannel[];
  cooldownSeconds: number;
  isLocked?: boolean;
}

/**
 * Default rule catalog — one template per Phase 6 §24 category. Lazily
 * provisioned per-tenant (see ensureRule()) the first time a matching
 * eventType is observed, so operators always get a sensible starting
 * config without a separate seed migration having to enumerate every
 * tenant up front. Tenants may then edit/disable each provisioned row via
 * the notification-rules API (locked rules cannot be disabled — §26).
 */
export const DEFAULT_RULE_CATALOG: RuleTemplate[] = [
  {
    ruleKey: 'sales.revenue_above_threshold',
    eventType: 'sales.revenue_above_threshold',
    category: 'sales',
    name: 'Promet prešao prag',
    severity: 'info',
    channels: ['in_app'],
    cooldownSeconds: 3600,
  },
  {
    ruleKey: 'sales.revenue_below_threshold',
    eventType: 'sales.revenue_below_threshold',
    category: 'sales',
    name: 'Promet značajno ispod praga',
    severity: 'warning',
    channels: ['in_app', 'push'],
    cooldownSeconds: 3600,
  },
  {
    ruleKey: 'inventory.low_stock',
    eventType: 'inventory.low_stock',
    category: 'inventory',
    name: 'Artikl ispod minimuma',
    severity: 'warning',
    channels: ['in_app', 'push'],
    cooldownSeconds: 1800,
  },
  {
    ruleKey: 'inventory.out_of_stock',
    eventType: 'inventory.out_of_stock',
    category: 'inventory',
    name: 'Artikl na nuli',
    severity: 'high',
    channels: ['in_app', 'push'],
    cooldownSeconds: 1800,
  },
  {
    ruleKey: 'inventory.negative_stock',
    eventType: 'inventory.negative_stock',
    category: 'inventory',
    name: 'Negativno stanje',
    severity: 'high',
    channels: ['in_app', 'push'],
    cooldownSeconds: 900,
  },
  {
    ruleKey: 'procurement.po_awaiting_receipt',
    eventType: 'procurement.po_awaiting_receipt',
    category: 'procurement',
    name: 'PO čeka prijem',
    severity: 'info',
    channels: ['in_app'],
    cooldownSeconds: 86400,
  },
  {
    ruleKey: 'procurement.partial_receipt',
    eventType: 'procurement.partial_receipt',
    category: 'procurement',
    name: 'Delimičan prijem robe',
    severity: 'info',
    channels: ['in_app'],
    cooldownSeconds: 3600,
  },
  {
    ruleKey: 'procurement.receipt_completed',
    eventType: 'procurement.receipt_completed',
    category: 'procurement',
    name: 'Prijem robe završen',
    severity: 'info',
    channels: ['in_app'],
    cooldownSeconds: 0,
  },
  {
    ruleKey: 'kds.ticket_late',
    eventType: 'kds.ticket_late',
    category: 'kds',
    name: 'Ticket kasni',
    severity: 'warning',
    channels: ['in_app', 'push'],
    cooldownSeconds: 600,
  },
  {
    ruleKey: 'kds.ticket_critical',
    eventType: 'kds.ticket_critical',
    category: 'kds',
    name: 'Kritičan ticket',
    severity: 'high',
    channels: ['in_app', 'push'],
    cooldownSeconds: 300,
  },
  {
    ruleKey: 'kds.station_offline',
    eventType: 'kds.station_offline',
    category: 'kds',
    name: 'Stanica offline',
    severity: 'high',
    channels: ['in_app', 'push'],
    cooldownSeconds: 900,
  },
  {
    ruleKey: 'cash.difference_above_limit',
    eventType: 'cash.difference_above_limit',
    category: 'cash',
    name: 'Razlika u kasi iznad limita',
    severity: 'high',
    channels: ['in_app', 'push'],
    cooldownSeconds: 0,
  },
  {
    ruleKey: 'cash.shift_not_closed',
    eventType: 'cash.shift_not_closed',
    category: 'cash',
    name: 'Smena nije zatvorena na vreme',
    severity: 'warning',
    channels: ['in_app', 'push'],
    cooldownSeconds: 1800,
  },
  // work_shift.* — employee working-period tracking (C2), deliberately a
  // different vocabulary than cash.shift_* above, which is about cash
  // sessions, not employee shifts. See
  // docs/superpowers/plans/2026-09-14-c2-shifts.md, Open Question 6.
  {
    ruleKey: 'work_shift.opened',
    eventType: 'work_shift.opened',
    category: 'shifts',
    name: 'Smena otvorena',
    severity: 'info',
    channels: ['in_app'],
    cooldownSeconds: 0,
  },
  {
    ruleKey: 'work_shift.closed',
    eventType: 'work_shift.closed',
    category: 'shifts',
    name: 'Smena zatvorena',
    severity: 'info',
    channels: ['in_app'],
    cooldownSeconds: 0,
  },
  {
    ruleKey: 'fiscalization.provider_offline',
    eventType: 'fiscalization.provider_offline',
    category: 'fiscalization',
    name: 'Fiskalni provider offline',
    severity: 'critical',
    channels: ['in_app', 'push'],
    cooldownSeconds: 600,
    isLocked: true,
  },
  {
    ruleKey: 'fiscalization.pfr_unavailable',
    eventType: 'fiscalization.pfr_unavailable',
    category: 'fiscalization',
    name: 'PFR nedostupan',
    severity: 'critical',
    channels: ['in_app', 'push'],
    cooldownSeconds: 600,
    isLocked: true,
  },
  {
    ruleKey: 'fiscalization.reconciliation_required',
    eventType: 'fiscalization.reconciliation_required',
    category: 'fiscalization',
    name: 'Potrebna rekonsilijacija',
    severity: 'high',
    channels: ['in_app', 'push'],
    cooldownSeconds: 1800,
    isLocked: true,
  },
  {
    ruleKey: 'fiscalization.error',
    eventType: 'fiscalization.error',
    category: 'fiscalization',
    name: 'Greška fiskalizacije',
    severity: 'critical',
    channels: ['in_app', 'push'],
    cooldownSeconds: 300,
    isLocked: true,
  },
  {
    ruleKey: 'fiscalization.certificate_expiring',
    eventType: 'fiscalization.certificate_expiring',
    category: 'fiscalization',
    name: 'Sertifikat uskoro ističe',
    severity: 'high',
    channels: ['in_app', 'push'],
    cooldownSeconds: 86400,
    isLocked: true,
  },
  {
    ruleKey: 'infrastructure.site_gateway_offline',
    eventType: 'infrastructure.site_gateway_offline',
    category: 'infrastructure',
    name: 'Site Gateway offline',
    severity: 'high',
    channels: ['in_app', 'push'],
    cooldownSeconds: 900,
  },
  {
    ruleKey: 'infrastructure.pos_device_offline',
    eventType: 'infrastructure.pos_device_offline',
    category: 'infrastructure',
    name: 'POS uređaj offline',
    severity: 'warning',
    channels: ['in_app'],
    cooldownSeconds: 900,
  },
  {
    ruleKey: 'infrastructure.kds_device_offline',
    eventType: 'infrastructure.kds_device_offline',
    category: 'infrastructure',
    name: 'KDS uređaj offline',
    severity: 'warning',
    channels: ['in_app'],
    cooldownSeconds: 900,
  },
  {
    ruleKey: 'infrastructure.printer_offline',
    eventType: 'infrastructure.printer_offline',
    category: 'infrastructure',
    name: 'Štampač offline',
    severity: 'warning',
    channels: ['in_app'],
    cooldownSeconds: 1800,
  },
  {
    ruleKey: 'subscription.expiring',
    eventType: 'subscription.expiring',
    category: 'subscription',
    name: 'Pretplata uskoro ističe',
    severity: 'warning',
    channels: ['in_app', 'push'],
    cooldownSeconds: 0,
    isLocked: true,
  },
  {
    ruleKey: 'subscription.expired',
    eventType: 'subscription.expired',
    category: 'subscription',
    name: 'Pretplata istekla',
    severity: 'critical',
    channels: ['in_app', 'push'],
    cooldownSeconds: 0,
    isLocked: true,
  },
  {
    ruleKey: 'subscription.suspended',
    eventType: 'subscription.suspended',
    category: 'subscription',
    name: 'Pretplata suspendovana',
    severity: 'critical',
    channels: ['in_app', 'push'],
    cooldownSeconds: 0,
    isLocked: true,
  },
  {
    ruleKey: 'subscription.entitlement_changed',
    eventType: 'subscription.entitlement_changed',
    category: 'subscription',
    name: 'Entitlement promenjen',
    severity: 'info',
    channels: ['in_app'],
    cooldownSeconds: 0,
  },
  {
    // Raised per request (dedupKey carries the request id), so no cooldown:
    // two tables calling at once are two pushes, not one.
    ruleKey: 'guest.request_created',
    eventType: 'guest.request_created',
    category: 'guest',
    name: 'Zahtev gosta',
    severity: 'info',
    channels: ['in_app', 'push'],
    cooldownSeconds: 0,
  },
  {
    // The worker evaluates every 15 minutes during the location's 23:00 hour;
    // the per-day dedupKey plus a 20h cooldown makes that one push per day.
    ruleKey: 'sales.daily_summary',
    eventType: 'sales.daily_summary',
    category: 'sales',
    name: 'Dnevni promet',
    severity: 'info',
    channels: ['in_app', 'push'],
    cooldownSeconds: 72000,
  },
];

function getField(payload: Record<string, unknown>, field: string): unknown {
  return field.split('.').reduce<unknown>((acc, key) => {
    if (acc && typeof acc === 'object') return (acc as Record<string, unknown>)[key];
    return undefined;
  }, payload);
}

export function evaluateCondition(
  condition: RuleCondition,
  payload: Record<string, unknown>
): boolean {
  const actual = getField(payload, condition.field);
  if (actual === undefined) return false;
  switch (condition.op) {
    case 'eq':
      return actual === condition.value;
    case 'neq':
      return actual !== condition.value;
    case 'gt':
      return Number(actual) > Number(condition.value);
    case 'gte':
      return Number(actual) >= Number(condition.value);
    case 'lt':
      return Number(actual) < Number(condition.value);
    case 'lte':
      return Number(actual) <= Number(condition.value);
    default:
      return false;
  }
}

/** Conditions are stored as either a single RuleCondition or an array
 *  (implicit AND). An empty/absent condition set always matches. */
export function matchesConditions(conditions: unknown, payload: Record<string, unknown>): boolean {
  if (!conditions) return true;
  const list: RuleCondition[] = Array.isArray(conditions)
    ? (conditions as RuleCondition[])
    : Object.keys(conditions as object).length > 0
      ? [conditions as RuleCondition]
      : [];
  if (list.length === 0) return true;
  return list.every((c) => evaluateCondition(c, payload));
}

@Injectable()
export class NotificationRuleEngineService {
  private readonly logger = new Logger(NotificationRuleEngineService.name);

  constructor(@Inject(DRIZZLE_DB) private readonly db: NodePgDatabase<typeof schema>) {}

  /**
   * Find the tenant's rule for `eventType`, lazily provisioning it from
   * DEFAULT_RULE_CATALOG on first sighting (see class doc on
   * DEFAULT_RULE_CATALOG for why this beats a per-tenant seed migration).
   */
  async ensureRule(tenantId: string, eventType: string) {
    const [existing] = await this.db
      .select()
      .from(schema.notificationRules)
      .where(
        and(
          eq(schema.notificationRules.tenantId, tenantId),
          eq(schema.notificationRules.eventType, eventType)
        )
      );
    if (existing) return existing;

    const template = DEFAULT_RULE_CATALOG.find((t) => t.eventType === eventType);
    if (!template) return undefined;

    const [created] = await this.db
      .insert(schema.notificationRules)
      .values({
        id: crypto.randomUUID(),
        tenantId,
        ruleKey: template.ruleKey,
        name: template.name,
        category: template.category,
        eventType: template.eventType,
        severity: template.severity,
        enabled: true,
        conditions: {},
        channels: template.channels,
        cooldownSeconds: template.cooldownSeconds,
        isLocked: template.isLocked ?? false,
      })
      .onConflictDoNothing({
        target: [schema.notificationRules.tenantId, schema.notificationRules.ruleKey],
      })
      .returning();

    if (created) return created;

    // Lost a lazy-provisioning race — read back the row the other caller inserted.
    const [row] = await this.db
      .select()
      .from(schema.notificationRules)
      .where(
        and(
          eq(schema.notificationRules.tenantId, tenantId),
          eq(schema.notificationRules.eventType, eventType)
        )
      );
    return row;
  }

  /**
   * Evaluate a business event against the tenant's rule, apply §28
   * deduplication/cooldown/recovery semantics, and upsert the
   * notification_events row. Does NOT dispatch deliveries — see
   * NotificationDispatchService, which is invoked by NotificationsService
   * after a successful (non-suppressed) evaluation.
   */
  async evaluateEvent(event: BusinessEvent): Promise<RuleEvaluationResult> {
    const rule = await this.ensureRule(event.tenantId, event.eventType);
    if (!rule) {
      return {
        matched: false,
        suppressed: true,
        reason: 'no rule configured for event type',
        isNewOccurrence: false,
        isRecovery: false,
      };
    }
    if (!rule.enabled) {
      return {
        matched: true,
        suppressed: true,
        reason: 'rule disabled',
        ruleId: rule.id,
        isNewOccurrence: false,
        isRecovery: false,
      };
    }

    const payload = event.payload ?? {};
    if (!event.recovered && !matchesConditions(rule.conditions, payload)) {
      return {
        matched: true,
        suppressed: true,
        reason: 'conditions not met',
        ruleId: rule.id,
        isNewOccurrence: false,
        isRecovery: false,
      };
    }

    const now = new Date();
    const [existing] = await this.db
      .select()
      .from(schema.notificationEvents)
      .where(
        and(
          eq(schema.notificationEvents.tenantId, event.tenantId),
          eq(schema.notificationEvents.dedupKey, event.dedupKey)
        )
      );

    const severity = (rule.severity as NotificationSeverity) ?? 'warning';
    const channels = (
      Array.isArray(rule.channels) ? rule.channels : ['in_app']
    ) as NotificationChannel[];

    if (event.recovered) {
      if (!existing || existing.status === 'recovered') {
        return {
          matched: true,
          suppressed: true,
          reason: 'nothing active to recover',
          ruleId: rule.id,
          isNewOccurrence: false,
          isRecovery: false,
        };
      }
      const [updated] = await this.db
        .update(schema.notificationEvents)
        .set({
          status: 'recovered',
          recoveredAt: now,
          lastDetectedAt: now,
          title: event.title,
          body: event.body,
          updatedAt: now,
        })
        .where(eq(schema.notificationEvents.id, existing.id))
        .returning();
      return {
        matched: true,
        suppressed: false,
        ruleId: rule.id,
        notificationEventId: updated.id,
        isNewOccurrence: false,
        isRecovery: true,
        severity,
        channels,
        isLocked: Boolean(rule.isLocked),
      };
    }

    if (existing && existing.status === 'active') {
      const cooldownMs = (rule.cooldownSeconds ?? 0) * 1000;
      const elapsedMs = now.getTime() - new Date(existing.lastDetectedAt).getTime();
      // NOTE on the cooldown decision itself: two concurrent firings of the
      // same dedupKey can both read the same `lastDetectedAt` snapshot and so
      // both take the same branch — at worst one extra dispatch of an alert
      // that is already firing. Making this strictly serializable would need
      // a row lock (SELECT ... FOR UPDATE) on every event firing, which costs
      // more than the duplicate it prevents for an at-least-once alerting
      // path. The occurrence counter below, by contrast, must NOT lose
      // increments, so it is written as an atomic SQL expression rather than
      // computed in JS from this snapshot.
      if (cooldownMs > 0 && elapsedMs < cooldownMs) {
        await this.db
          .update(schema.notificationEvents)
          .set({
            lastDetectedAt: now,
            occurrenceCount: sql`${schema.notificationEvents.occurrenceCount} + 1`,
            updatedAt: now,
          })
          .where(eq(schema.notificationEvents.id, existing.id));
        return {
          matched: true,
          suppressed: true,
          reason: 'cooldown active',
          ruleId: rule.id,
          notificationEventId: existing.id,
          isNewOccurrence: false,
          isRecovery: false,
        };
      }
      const [updated] = await this.db
        .update(schema.notificationEvents)
        .set({
          lastDetectedAt: now,
          occurrenceCount: sql`${schema.notificationEvents.occurrenceCount} + 1`,
          title: event.title,
          body: event.body,
          payload,
          updatedAt: now,
        })
        .where(eq(schema.notificationEvents.id, existing.id))
        .returning();
      return {
        matched: true,
        suppressed: false,
        ruleId: rule.id,
        notificationEventId: updated.id,
        isNewOccurrence: false,
        isRecovery: false,
        severity,
        channels,
        isLocked: Boolean(rule.isLocked),
      };
    }

    // New incident: either no prior row, or the prior row had recovered.
    //
    // The conflict set differs between those two cases, and the difference
    // matters:
    //
    //  - `existing` was found and had RECOVERED: this really is a fresh
    //    incident of a condition that had cleared, so restarting the counter
    //    and first_detected_at is the correct reading of "how long has THIS
    //    problem been running".
    //  - `existing` was NOT found: the conflict can only mean we lost an
    //    insert race with a concurrent firing of the same dedupKey (two POS
    //    terminals adjusting the same product, say). That row is the SAME
    //    incident, possibly minutes old with a counter already well above 1.
    //    Writing literals there would discard the accumulated occurrence_count
    //    and reset first_detected_at to now — losing exactly the field an
    //    operator reads to judge how long the problem has been running. So
    //    this arm increments atomically (same discipline as the UPDATE
    //    branches above) and leaves first_detected_at untouched.
    const restartsIncident = Boolean(existing);
    const conflictSet = restartsIncident
      ? {
          status: 'active' as const,
          title: event.title,
          body: event.body,
          payload,
          firstDetectedAt: now,
          lastDetectedAt: now,
          occurrenceCount: 1,
          recoveredAt: null,
          updatedAt: now,
        }
      : {
          status: 'active' as const,
          title: event.title,
          body: event.body,
          payload,
          lastDetectedAt: now,
          occurrenceCount: sql`${schema.notificationEvents.occurrenceCount} + 1`,
          recoveredAt: null,
          updatedAt: now,
        };

    const [row] = await this.db
      .insert(schema.notificationEvents)
      .values({
        id: crypto.randomUUID(),
        tenantId: event.tenantId,
        ruleId: rule.id,
        locationId: event.locationId,
        eventType: event.eventType,
        dedupKey: event.dedupKey,
        severity,
        status: 'active',
        title: event.title,
        body: event.body,
        payload,
        firstDetectedAt: now,
        lastDetectedAt: now,
        occurrenceCount: 1,
      })
      .onConflictDoUpdate({
        target: [schema.notificationEvents.tenantId, schema.notificationEvents.dedupKey],
        set: conflictSet,
      })
      .returning();

    return {
      matched: true,
      suppressed: false,
      ruleId: rule.id,
      notificationEventId: row.id,
      isNewOccurrence: true,
      isRecovery: false,
      severity,
      channels,
      isLocked: Boolean(rule.isLocked),
    };
  }
}
