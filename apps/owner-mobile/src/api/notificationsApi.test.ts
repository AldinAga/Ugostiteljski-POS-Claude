import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Contract + transform tests for the alerts/notification-centre API layer.
 *
 * Pins the client to the REAL cloud-api surface:
 *   apps/cloud-api/src/modules/notifications/notifications.controller.ts
 *     GET   /notifications                  (@Query ListNotificationsQueryDto)
 *     PATCH /notifications/:deliveryId/ack
 *   apps/cloud-api/src/modules/notifications/notifications.service.ts
 *     (listForEmployee's projected row shape)
 */

const get = vi.fn();
const patch = vi.fn();

vi.mock('./client', () => ({
  apiClient: {
    get: (...args: unknown[]) => get(...args),
    patch: (...args: unknown[]) => patch(...args),
  },
}));

import {
  notificationsApi,
  pruneQuery,
  summarizeAlerts,
  sortAlerts,
  severityLabel,
  severityRank,
  occurrenceLabel,
  isUnacknowledged,
  isEmptyDailySummary,
  NotificationFeedItem,
} from './notificationsApi';

function makeItem(overrides: Partial<NotificationFeedItem> = {}): NotificationFeedItem {
  return {
    deliveryId: 'del-1',
    deliveryStatus: 'queued',
    deliveredAt: null,
    id: 'evt-1',
    eventType: 'inventory.low_stock',
    severity: 'warning',
    status: 'active',
    title: 'Artikl ispod minimuma zaliha',
    body: null,
    payload: null,
    firstDetectedAt: '2026-08-22T10:00:00.000Z',
    lastDetectedAt: '2026-08-22T10:00:00.000Z',
    recoveredAt: null,
    occurrenceCount: 1,
    ...overrides,
  };
}

beforeEach(() => {
  get.mockReset();
  patch.mockReset();
});

const emptyPage = { items: [], total: 0, page: 1, pageSize: 50, pageCount: 0 };

describe('notificationsApi.list', () => {
  it('calls the real GET /notifications route', async () => {
    get.mockResolvedValue(emptyPage);
    await notificationsApi.list();
    expect(get).toHaveBeenCalledWith('/notifications', { params: undefined });
  });

  it('returns the paged envelope the controller actually emits, not a bare array', async () => {
    // Regression guard: the feed endpoint was unbounded and returned a plain
    // array until pagination was added server-side. Consuming it as an array
    // again would silently render an empty list.
    const page = { ...emptyPage, items: [{ deliveryId: 'd1' }], total: 1, pageCount: 1 };
    get.mockResolvedValue(page);
    await expect(notificationsApi.list()).resolves.toEqual(page);
  });

  it('forwards the pagination params the DTO accepts', async () => {
    get.mockResolvedValue(emptyPage);
    await notificationsApi.list({ page: 2, pageSize: 25 });
    expect(get).toHaveBeenCalledWith('/notifications', { params: { page: 2, pageSize: 25 } });
  });

  it('forwards exactly the three filters the DTO accepts', async () => {
    get.mockResolvedValue(emptyPage);
    await notificationsApi.list({
      status: 'active',
      minSeverity: 'high',
      locationId: '11111111-2222-3333-4444-555555555555',
    });
    expect(get).toHaveBeenCalledWith('/notifications', {
      params: {
        status: 'active',
        minSeverity: 'high',
        locationId: '11111111-2222-3333-4444-555555555555',
      },
    });
  });

  it('omits unset filters instead of sending empty strings the DTO would 400 on', async () => {
    get.mockResolvedValue([]);
    await notificationsApi.list({ status: undefined, minSeverity: 'critical' });
    expect(get).toHaveBeenCalledWith('/notifications', { params: { minSeverity: 'critical' } });
  });
});

describe('pruneQuery', () => {
  it('drops undefined, null and empty-string values', () => {
    expect(pruneQuery({ status: undefined, locationId: '' })).toBeUndefined();
    expect(pruneQuery({ status: 'recovered' })).toEqual({ status: 'recovered' });
  });
});

describe('notificationsApi.acknowledge', () => {
  it('PATCHes the DELIVERY id, not the event id', async () => {
    patch.mockResolvedValue({ id: 'del-9', status: 'delivered', deliveredAt: null });
    const item = makeItem({ deliveryId: 'del-9', id: 'evt-9' });
    await notificationsApi.acknowledge(item.deliveryId);
    expect(patch).toHaveBeenCalledWith('/notifications/del-9/ack');
    expect(patch).not.toHaveBeenCalledWith('/notifications/evt-9/ack');
  });
});

describe('severity helpers', () => {
  it('ranks the four server severities in ascending order', () => {
    expect(severityRank('info')).toBeLessThan(severityRank('warning'));
    expect(severityRank('warning')).toBeLessThan(severityRank('high'));
    expect(severityRank('high')).toBeLessThan(severityRank('critical'));
  });

  it('labels every severity in Serbian', () => {
    expect(severityLabel('critical')).toBe('Kritično');
    expect(severityLabel('high')).toBe('Visoko');
    expect(severityLabel('warning')).toBe('Upozorenje');
    expect(severityLabel('info')).toBe('Info');
  });
});

describe('occurrenceLabel (dedup counter, §25)', () => {
  it('shows nothing for a single occurrence', () => {
    expect(occurrenceLabel(1)).toBeNull();
    expect(occurrenceLabel(0)).toBeNull();
  });

  it('surfaces the repeat count when the engine deduplicated repeats', () => {
    expect(occurrenceLabel(7)).toBe('7x ponovljeno');
  });
});

describe('isUnacknowledged', () => {
  it('treats anything other than a delivered status as unread', () => {
    expect(isUnacknowledged(makeItem({ deliveryStatus: 'queued' }))).toBe(true);
    expect(isUnacknowledged(makeItem({ deliveryStatus: 'sent' }))).toBe(true);
    expect(isUnacknowledged(makeItem({ deliveryStatus: 'delivered' }))).toBe(false);
  });
});

describe('summarizeAlerts', () => {
  it('counts active, recovered, unacknowledged and critical independently', () => {
    const summary = summarizeAlerts([
      makeItem({ deliveryId: 'a', status: 'active', severity: 'critical' }),
      makeItem({ deliveryId: 'b', status: 'recovered', deliveryStatus: 'delivered' }),
      makeItem({ deliveryId: 'c', status: 'active', severity: 'info' }),
    ]);
    expect(summary).toEqual({
      total: 3,
      active: 2,
      recovered: 1,
      unacknowledged: 2,
      critical: 1,
    });
  });

  it('returns zeroes for an empty feed', () => {
    expect(summarizeAlerts([])).toEqual({
      total: 0,
      active: 0,
      recovered: 0,
      unacknowledged: 0,
      critical: 0,
    });
  });
});

describe('sortAlerts', () => {
  it('puts unresolved problems above already-recovered ones', () => {
    const sorted = sortAlerts([
      makeItem({ deliveryId: 'recovered', status: 'recovered', severity: 'critical' }),
      makeItem({ deliveryId: 'active', status: 'active', severity: 'info' }),
    ]);
    expect(sorted.map((item) => item.deliveryId)).toEqual(['active', 'recovered']);
  });

  it('orders equally-active alerts by descending severity', () => {
    const sorted = sortAlerts([
      makeItem({ deliveryId: 'low', severity: 'info' }),
      makeItem({ deliveryId: 'worst', severity: 'critical' }),
      makeItem({ deliveryId: 'mid', severity: 'high' }),
    ]);
    expect(sorted.map((item) => item.deliveryId)).toEqual(['worst', 'mid', 'low']);
  });

  it('breaks severity ties with the most recent detection first', () => {
    const sorted = sortAlerts([
      makeItem({ deliveryId: 'older', lastDetectedAt: '2026-08-22T09:00:00.000Z' }),
      makeItem({ deliveryId: 'newer', lastDetectedAt: '2026-08-22T18:00:00.000Z' }),
    ]);
    expect(sorted.map((item) => item.deliveryId)).toEqual(['newer', 'older']);
  });

  it('does not mutate the input array', () => {
    const input = [
      makeItem({ deliveryId: 'a', status: 'recovered' }),
      makeItem({ deliveryId: 'b', status: 'active' }),
    ];
    sortAlerts(input);
    expect(input.map((item) => item.deliveryId)).toEqual(['a', 'b']);
  });
});

describe('isEmptyDailySummary', () => {
  const summary = (payload: Record<string, unknown> | null) =>
    makeItem({ eventType: 'sales.daily_summary', severity: 'info', payload });

  it('flags a day with no orders and no revenue, in either payload shape', () => {
    expect(isEmptyDailySummary(summary({ orders: 0, revenueMinor: 0 }))).toBe(true);
    expect(isEmptyDailySummary(summary({ orders: 0, revenue: 0 }))).toBe(true);
  });

  it('keeps summaries with sales, summaries without numbers and other events', () => {
    expect(isEmptyDailySummary(summary({ orders: 3, revenueMinor: 150000 }))).toBe(false);
    expect(isEmptyDailySummary(summary({ orders: 0, revenueMinor: 500 }))).toBe(false);
    expect(isEmptyDailySummary(summary(null))).toBe(false);
    expect(isEmptyDailySummary(makeItem({ payload: { orders: 0, revenueMinor: 0 } }))).toBe(false);
  });
});

describe('notification rules API', () => {
  beforeEach(() => {
    get.mockReset();
    patch.mockReset();
  });

  it('GETs /notification-rules', async () => {
    get.mockResolvedValue([]);
    await notificationsApi.listRules();
    expect(get).toHaveBeenCalledWith('/notification-rules');
  });

  it('PATCHes /notification-rules/:ruleId with the body untouched', async () => {
    patch.mockResolvedValue({});
    const body = { enabled: true, conditions: { field: 'amountMinor', op: 'gte', value: 320000 } };
    await notificationsApi.updateRule('rule/1', body);
    expect(patch).toHaveBeenCalledWith('/notification-rules/rule%2F1', body);
  });
});
