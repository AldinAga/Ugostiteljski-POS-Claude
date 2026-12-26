import { apiClient } from './client';

/**
 * Notification-centre API, written against the REAL cloud-api contract:
 *   apps/cloud-api/src/modules/notifications/notifications.controller.ts
 *   apps/cloud-api/src/modules/notifications/notifications.dto.ts
 *   apps/cloud-api/src/modules/notifications/notifications.service.ts
 *
 * Routes that exist and are used here:
 *   GET   /notifications                    ?status&minSeverity&locationId
 *   PATCH /notifications/:deliveryId/ack
 *
 * Notes on the real behaviour, which the screen depends on:
 *  - the feed only returns `channel = 'in_app'` deliveries for the CURRENT
 *    employee (listForEmployee), ordered by `notificationEvents.lastDetectedAt`
 *    descending — so no client-side re-sorting by time is needed;
 *  - `occurrenceCount` is the engine's dedup counter (one row can represent N
 *    repeats of the same condition), and `recoveredAt`/`status='recovered'` is
 *    the auto-recovery signal. Both are surfaced in the UI rather than hidden.
 *  - `status` accepts ONLY 'active' | 'recovered', and `minSeverity` ONLY one
 *    of the four severities below — anything else is a 400 from the DTO.
 */

export const NOTIFICATION_SEVERITIES = ['info', 'warning', 'high', 'critical'] as const;
export type NotificationSeverity = (typeof NOTIFICATION_SEVERITIES)[number];

export type NotificationStatus = 'active' | 'recovered';

export interface NotificationFeedItem {
  deliveryId: string;
  deliveryStatus: string;
  deliveredAt: string | null;
  /** notificationEvents.id — the underlying event, not the delivery. */
  id: string;
  eventType: string;
  severity: NotificationSeverity;
  status: NotificationStatus;
  title: string;
  body: string | null;
  payload: Record<string, unknown> | null;
  firstDetectedAt: string;
  lastDetectedAt: string;
  recoveredAt: string | null;
  occurrenceCount: number;
}

export interface NotificationQuery {
  status?: NotificationStatus;
  minSeverity?: NotificationSeverity;
  locationId?: string;
  page?: number;
  pageSize?: number;
}

/**
 * GET /notifications returns this repo's standard paged envelope (the same one
 * PaymentController.paginate() emits) — NOT a bare array. The feed was unbounded
 * until pagination was added server-side; `pageSize` is clamped to 200 there, so
 * asking for more is a 400 rather than a bigger page.
 */
export interface NotificationFeedPage {
  items: NotificationFeedItem[];
  total: number;
  page: number;
  pageSize: number;
  pageCount: number;
}

/** Row of GET /notification-rules (notification_rules table). */
export interface NotificationRule {
  id: string;
  eventType: string;
  name: string;
  enabled: boolean;
  isLocked: boolean;
  channels: string[];
  /** Single RuleCondition, array of them, or {} when there is no threshold. */
  conditions: unknown;
}

/** Body of PATCH /notification-rules/:ruleId (UpdateNotificationRuleDto subset). */
export interface UpdateRuleBody {
  enabled?: boolean;
  channels?: string[];
  // DTO uses @IsObject, so one RuleCondition object (an array is a 400).
  conditions?: Record<string, unknown>;
}

export const notificationsApi = {
  listRules: () => apiClient.get<NotificationRule[]>('/notification-rules'),

  updateRule: (ruleId: string, body: UpdateRuleBody) =>
    apiClient.patch<NotificationRule>(`/notification-rules/${encodeURIComponent(ruleId)}`, body),

  list: (query?: NotificationQuery) =>
    apiClient.get<NotificationFeedPage>('/notifications', {
      params: pruneQuery(query),
    }),

  /**
   * Marks a delivery as read. The route is keyed on the DELIVERY id, not the
   * event id — passing `item.id` here would 404.
   */
  acknowledge: (deliveryId: string) =>
    apiClient.patch<{ id: string; status: string; deliveredAt: string | null }>(
      `/notifications/${deliveryId}/ack`
    ),
};

/**
 * Drops undefined/empty filters so we never send `?status=` — the DTO's
 * @IsIn validators reject an empty string with a 400.
 */
export function pruneQuery(query?: NotificationQuery): Record<string, unknown> | undefined {
  if (!query) return undefined;
  const entries = Object.entries(query).filter(
    ([, value]) => value !== undefined && value !== null && value !== ''
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

// ---------------------------------------------------------------------------
// Presentation helpers (pure — unit-tested in notificationsApi.test.ts)
// ---------------------------------------------------------------------------

const SEVERITY_RANK: Record<NotificationSeverity, number> = {
  info: 0,
  warning: 1,
  high: 2,
  critical: 3,
};

export function severityRank(severity: NotificationSeverity): number {
  return SEVERITY_RANK[severity] ?? 0;
}

export function severityLabel(severity: NotificationSeverity): string {
  switch (severity) {
    case 'critical':
      return 'Kritično';
    case 'high':
      return 'Visoko';
    case 'warning':
      return 'Upozorenje';
    case 'info':
    default:
      return 'Info';
  }
}

/** True when the user has never opened/acknowledged this delivery. */
export function isUnacknowledged(item: NotificationFeedItem): boolean {
  return item.deliveryStatus !== 'delivered';
}

/**
 * A daily summary of a day with no orders and no revenue tells the owner
 * nothing and, because summaries never recover, piles up as "active" rows that
 * bury real alerts. Rows raised before the payload carried the numbers are kept.
 */
export function isEmptyDailySummary(item: NotificationFeedItem): boolean {
  if (item.eventType !== 'sales.daily_summary' || !item.payload) return false;
  const p = item.payload;
  const revenue = p.revenueMinor ?? p.revenue;
  return p.orders === 0 && revenue === 0;
}

export interface AlertSummary {
  total: number;
  active: number;
  recovered: number;
  unacknowledged: number;
  critical: number;
}

export function summarizeAlerts(items: NotificationFeedItem[]): AlertSummary {
  return items.reduce<AlertSummary>(
    (acc, item) => ({
      total: acc.total + 1,
      active: acc.active + (item.status === 'active' ? 1 : 0),
      recovered: acc.recovered + (item.status === 'recovered' ? 1 : 0),
      unacknowledged: acc.unacknowledged + (isUnacknowledged(item) ? 1 : 0),
      critical: acc.critical + (item.severity === 'critical' ? 1 : 0),
    }),
    { total: 0, active: 0, recovered: 0, unacknowledged: 0, critical: 0 }
  );
}

/**
 * Unresolved problems first, then by severity, then by recency. The server
 * already sorts by `lastDetectedAt` desc; this only lifts the rows an owner
 * must act on above the ones that already recovered on their own.
 */
export function sortAlerts(items: NotificationFeedItem[]): NotificationFeedItem[] {
  return [...items].sort((a, b) => {
    if (a.status !== b.status) return a.status === 'active' ? -1 : 1;
    const bySeverity = severityRank(b.severity) - severityRank(a.severity);
    if (bySeverity !== 0) return bySeverity;
    return new Date(b.lastDetectedAt).getTime() - new Date(a.lastDetectedAt).getTime();
  });
}

/** "3x" repeat marker for the dedup counter; nothing shown for a single hit. */
export function occurrenceLabel(occurrenceCount: number): string | null {
  return occurrenceCount > 1 ? `${occurrenceCount}x ponovljeno` : null;
}

export default notificationsApi;
