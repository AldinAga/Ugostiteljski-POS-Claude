import * as schema from '../../database/schema';
import { createNotificationsTestStore } from './notifications.test-store';
import {
  NotificationRuleEngineService,
  matchesConditions,
  severityAtLeast,
  DEFAULT_RULE_CATALOG,
} from './notification-rule-engine.service';
import { NotificationDispatchService } from './notification-dispatch.service';
import { NoopNotificationQueueProvider } from './providers/noop-queue.provider';
import type { NotificationQueueJob, NotificationQueueProvider } from './providers/queue-provider.interface';

const TENANT = 'tenant-1';
const EMPLOYEE_A = 'emp-a';
const EMPLOYEE_B = 'emp-b';

function seedEmployees(store: any, ids: string[]) {
  store._seed(
    schema.employees,
    ids.map((id) => ({ id, tenantId: TENANT, isActive: true })),
  );
}

describe('matchesConditions (pure)', () => {
  it('matches with no conditions', () => {
    expect(matchesConditions({}, { anything: 1 })).toBe(true);
    expect(matchesConditions(undefined, {})).toBe(true);
  });

  it('evaluates a single comparator', () => {
    expect(matchesConditions({ field: 'qty', op: 'lte', value: 0 }, { qty: 0 })).toBe(true);
    expect(matchesConditions({ field: 'qty', op: 'lte', value: 0 }, { qty: 5 })).toBe(false);
  });

  it('evaluates an array of comparators as AND', () => {
    const cond = [
      { field: 'qty', op: 'lte', value: 5 },
      { field: 'category', op: 'eq', value: 'dairy' },
    ];
    expect(matchesConditions(cond, { qty: 3, category: 'dairy' })).toBe(true);
    expect(matchesConditions(cond, { qty: 3, category: 'meat' })).toBe(false);
  });

  it('is false when the referenced field is missing from the payload', () => {
    expect(matchesConditions({ field: 'missing', op: 'eq', value: 1 }, {})).toBe(false);
  });
});

describe('severityAtLeast (pure)', () => {
  it('ranks info < warning < high < critical', () => {
    expect(severityAtLeast('critical', 'info')).toBe(true);
    expect(severityAtLeast('info', 'warning')).toBe(false);
    expect(severityAtLeast('warning', 'warning')).toBe(true);
  });
});

describe('NotificationRuleEngineService', () => {
  let store: any;
  let engine: NotificationRuleEngineService;

  beforeEach(() => {
    store = createNotificationsTestStore();
    engine = new NotificationRuleEngineService(store);
  });

  it('lazily provisions a default rule from the catalog on first sighting of an event type', async () => {
    const template = DEFAULT_RULE_CATALOG.find((t) => t.ruleKey === 'inventory.low_stock')!;
    const result = await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'inventory.low_stock',
      dedupKey: 'inventory.low_stock:sku-1',
      title: 'Artikl ispod minimuma',
      payload: {},
    });

    expect(result.matched).toBe(true);
    expect(result.suppressed).toBe(false);
    expect(result.isNewOccurrence).toBe(true);
    expect(result.severity).toBe(template.severity);
    expect(result.channels).toEqual(template.channels);

    const rules = store._table(schema.notificationRules);
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ ruleKey: 'inventory.low_stock', tenantId: TENANT, enabled: true });
  });

  it('returns suppressed=true with no rule when the event type has no catalog entry and none was configured', async () => {
    const result = await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'made.up.event',
      dedupKey: 'made.up.event:x',
      title: 'x',
    });
    expect(result.matched).toBe(false);
    expect(result.suppressed).toBe(true);
    expect(result.reason).toMatch(/no rule/);
  });

  it('respects rule.enabled=false (suppressed, no notification event created)', async () => {
    await engine.ensureRule(TENANT, 'kds.ticket_late');
    const [rule] = store._table(schema.notificationRules);
    rule.enabled = false;

    const result = await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'kds.ticket_late',
      dedupKey: 'kds.ticket_late:t1',
      title: 'Ticket kasni',
    });
    expect(result.suppressed).toBe(true);
    expect(result.reason).toBe('rule disabled');
    expect(store._table(schema.notificationEvents)).toHaveLength(0);
  });

  it('honors custom conditions on the rule (suppresses when payload does not match)', async () => {
    await engine.ensureRule(TENANT, 'inventory.low_stock');
    const [rule] = store._table(schema.notificationRules);
    rule.conditions = { field: 'quantityOnHand', op: 'lte', value: 0 };

    const suppressed = await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'inventory.low_stock',
      dedupKey: 'inventory.low_stock:sku-2',
      title: 'x',
      payload: { quantityOnHand: 10 },
    });
    expect(suppressed.suppressed).toBe(true);
    expect(suppressed.reason).toBe('conditions not met');

    const matched = await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'inventory.low_stock',
      dedupKey: 'inventory.low_stock:sku-2',
      title: 'x',
      payload: { quantityOnHand: 0 },
    });
    expect(matched.suppressed).toBe(false);
    expect(matched.isNewOccurrence).toBe(true);
  });

  it('deduplicates repeated firings within the cooldown window (§28) — bumps occurrence_count, does not re-dispatch', async () => {
    const dedupKey = 'kds.station_offline:station-1';
    const first = await engine.evaluateEvent({ tenantId: TENANT, eventType: 'kds.station_offline', dedupKey, title: 'Kitchen offline' });
    expect(first.isNewOccurrence).toBe(true);

    const second = await engine.evaluateEvent({ tenantId: TENANT, eventType: 'kds.station_offline', dedupKey, title: 'Kitchen offline' });
    expect(second.suppressed).toBe(true);
    expect(second.reason).toBe('cooldown active');

    const [eventRow] = store._table(schema.notificationEvents).filter((r: any) => r.dedupKey === dedupKey);
    expect(eventRow.occurrenceCount).toBe(2);
    expect(eventRow.status).toBe('active');
  });

  it('re-fires after the cooldown elapses while still active (does not suppress)', async () => {
    const dedupKey = 'kds.station_offline:station-2';
    await engine.evaluateEvent({ tenantId: TENANT, eventType: 'kds.station_offline', dedupKey, title: 'Kitchen offline' });
    const [eventRow] = store._table(schema.notificationEvents).filter((r: any) => r.dedupKey === dedupKey);
    eventRow.lastDetectedAt = new Date(Date.now() - 2 * 3600 * 1000); // far in the past, past the 900s cooldown

    const result = await engine.evaluateEvent({ tenantId: TENANT, eventType: 'kds.station_offline', dedupKey, title: 'Kitchen still offline' });
    expect(result.suppressed).toBe(false);
    expect(result.isNewOccurrence).toBe(false);
  });

  it('recovery: flips an ACTIVE event to RECOVERED and is a no-op if nothing is active', async () => {
    const dedupKey = 'kds.station_offline:station-3';
    await engine.evaluateEvent({ tenantId: TENANT, eventType: 'kds.station_offline', dedupKey, title: 'Offline' });

    const recovered = await engine.evaluateEvent({ tenantId: TENANT, eventType: 'kds.station_offline', dedupKey, title: 'Online', recovered: true });
    expect(recovered.suppressed).toBe(false);
    expect(recovered.isRecovery).toBe(true);
    const [eventRow] = store._table(schema.notificationEvents).filter((r: any) => r.dedupKey === dedupKey);
    expect(eventRow.status).toBe('recovered');
    expect(eventRow.recoveredAt).toBeTruthy();

    const noop = await engine.evaluateEvent({ tenantId: TENANT, eventType: 'kds.station_offline', dedupKey, title: 'Online', recovered: true });
    expect(noop.suppressed).toBe(true);
    expect(noop.reason).toBe('nothing active to recover');
  });

  it('locked rules (§26) cannot be represented as enabled=false via a direct row edit path — updateRule enforcement is covered in notifications.service; here we assert the catalog marks fiscalization/subscription critical rules as locked', () => {
    const locked = DEFAULT_RULE_CATALOG.filter((t) => t.isLocked).map((t) => t.ruleKey);
    expect(locked).toEqual(
      expect.arrayContaining([
        'fiscalization.provider_offline',
        'fiscalization.error',
        'subscription.expired',
        'subscription.suspended',
      ]),
    );
  });
});

describe('NotificationDispatchService', () => {
  let store: any;
  let engine: NotificationRuleEngineService;

  const buildDispatch = (queueProvider: NotificationQueueProvider) => new NotificationDispatchService(store, queueProvider);

  beforeEach(() => {
    store = createNotificationsTestStore();
    engine = new NotificationRuleEngineService(store);
    seedEmployees(store, [EMPLOYEE_A, EMPLOYEE_B]);
  });

  it('delivers in_app immediately (no external dependency) to every active employee by default', async () => {
    const dispatch = buildDispatch(new NoopNotificationQueueProvider());
    const evaluation = await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'subscription.entitlement_changed', // channels: ['in_app'] only
      dedupKey: 'subscription.entitlement_changed:x',
      title: 'Entitlement changed',
    });

    const outcomes = await dispatch.dispatch(
      { tenantId: TENANT, eventType: 'subscription.entitlement_changed', dedupKey: 'x', title: 'x' },
      evaluation,
    );
    expect(outcomes).toHaveLength(2); // 2 seeded employees x 1 channel
    expect(outcomes.every((o) => o.channel === 'in_app' && o.status === 'delivered')).toBe(true);

    const deliveries = store._table(schema.notificationDeliveries);
    expect(deliveries).toHaveLength(2);
    expect(deliveries.every((d: any) => d.status === 'delivered' && d.deliveredAt)).toBe(true);
  });

  it('filters recipients by preference (disabled channel is skipped) unless the rule is locked', async () => {
    const dispatch = buildDispatch(new NoopNotificationQueueProvider());
    // EMPLOYEE_A opts out of in_app for this event type.
    store._seed(schema.notificationPreferences, [
      {
        id: 'pref-1',
        tenantId: TENANT,
        employeeId: EMPLOYEE_A,
        eventType: 'subscription.entitlement_changed',
        channel: 'in_app',
        enabled: false,
        minSeverity: 'info',
      },
    ]);

    const evaluation = await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'subscription.entitlement_changed',
      dedupKey: 'subscription.entitlement_changed:y',
      title: 'x',
    });
    const outcomes = await dispatch.dispatch(
      { tenantId: TENANT, eventType: 'subscription.entitlement_changed', dedupKey: 'y', title: 'x' },
      evaluation,
    );

    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].employeeId).toBe(EMPLOYEE_B);
  });

  it('locked rules bypass preference opt-out entirely (§26)', async () => {
    const dispatch = buildDispatch(new NoopNotificationQueueProvider());
    store._seed(schema.notificationPreferences, [
      { id: 'pref-2', tenantId: TENANT, employeeId: EMPLOYEE_A, eventType: '*', channel: 'in_app', enabled: false, minSeverity: 'info' },
      { id: 'pref-3', tenantId: TENANT, employeeId: EMPLOYEE_B, eventType: '*', channel: 'in_app', enabled: false, minSeverity: 'info' },
    ]);

    const evaluation = await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'fiscalization.error', // isLocked: true in the catalog
      dedupKey: 'fiscalization.error:z',
      title: 'Fiscal error',
    });
    const outcomes = await dispatch.dispatch(
      { tenantId: TENANT, eventType: 'fiscalization.error', dedupKey: 'z', title: 'Fiscal error' },
      evaluation,
    );
    // Both employees still get in_app despite opting out, because the rule is locked.
    expect(outcomes.filter((o) => o.channel === 'in_app')).toHaveLength(2);
  });

  it('push with no registered token fails with an honest, visible reason (not a silent drop)', async () => {
    const dispatch = buildDispatch(new NoopNotificationQueueProvider());
    const evaluation = await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'kds.ticket_late', // channels include push
      dedupKey: 'kds.ticket_late:t9',
      title: 'Ticket kasni',
      recipientEmployeeIds: [EMPLOYEE_A],
    });
    const outcomes = await dispatch.dispatch(
      { tenantId: TENANT, eventType: 'kds.ticket_late', dedupKey: 't9', title: 'x', recipientEmployeeIds: [EMPLOYEE_A] },
      evaluation,
    );
    const pushOutcome = outcomes.find((o) => o.channel === 'push');
    expect(pushOutcome?.status).toBe('failed');
    expect(pushOutcome?.error).toMatch(/no active push token/i);
  });

  it('push with a registered token but no queue configured fails with a clear "queue not configured" reason', async () => {
    const dispatch = buildDispatch(new NoopNotificationQueueProvider());
    store._seed(schema.pushTokens, [
      { id: 'tok-1', tenantId: TENANT, employeeId: EMPLOYEE_A, token: 'abc', platform: 'android', revokedAt: null },
    ]);
    const evaluation = await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'kds.ticket_late',
      dedupKey: 'kds.ticket_late:t10',
      title: 'Ticket kasni',
      recipientEmployeeIds: [EMPLOYEE_A],
    });
    const outcomes = await dispatch.dispatch(
      { tenantId: TENANT, eventType: 'kds.ticket_late', dedupKey: 't10', title: 'x', recipientEmployeeIds: [EMPLOYEE_A] },
      evaluation,
    );
    const pushOutcome = outcomes.find((o) => o.channel === 'push');
    expect(pushOutcome?.status).toBe('failed');
    expect(pushOutcome?.error).toMatch(/not configured/i);
  });

  it('push with a token and a configured queue provider queues successfully', async () => {
    const fakeProvider: NotificationQueueProvider = {
      isConfigured: () => true,
      enqueue: jest.fn(async (job: NotificationQueueJob) => ({ queued: true, jobId: `job-${job.notificationDeliveryId}` })),
      close: async () => {},
    };
    const dispatch = buildDispatch(fakeProvider);
    store._seed(schema.pushTokens, [
      { id: 'tok-2', tenantId: TENANT, employeeId: EMPLOYEE_A, token: 'xyz', platform: 'ios', revokedAt: null },
    ]);
    const evaluation = await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'kds.ticket_late',
      dedupKey: 'kds.ticket_late:t11',
      title: 'Ticket kasni',
      recipientEmployeeIds: [EMPLOYEE_A],
    });
    const outcomes = await dispatch.dispatch(
      { tenantId: TENANT, eventType: 'kds.ticket_late', dedupKey: 't11', title: 'x', recipientEmployeeIds: [EMPLOYEE_A] },
      evaluation,
    );
    const pushOutcome = outcomes.find((o) => o.channel === 'push');
    expect(pushOutcome?.status).toBe('queued');
    expect(fakeProvider.enqueue).toHaveBeenCalledTimes(1);
  });

  it('email channel is always a reserved, honest failure (adapter not implemented in this phase)', async () => {
    const dispatch = buildDispatch(new NoopNotificationQueueProvider());
    await engine.ensureRule(TENANT, 'sales.revenue_below_threshold');
    const [rule] = store._table(schema.notificationRules);
    rule.channels = ['email'];

    const evaluation = await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'sales.revenue_below_threshold',
      dedupKey: 'sales.revenue_below_threshold:d1',
      title: 'Low revenue',
      recipientEmployeeIds: [EMPLOYEE_A],
    });
    const outcomes = await dispatch.dispatch(
      { tenantId: TENANT, eventType: 'sales.revenue_below_threshold', dedupKey: 'd1', title: 'x', recipientEmployeeIds: [EMPLOYEE_A] },
      evaluation,
    );
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ channel: 'email', status: 'failed' });
    expect(outcomes[0].error).toMatch(/reserved/i);
  });
});
