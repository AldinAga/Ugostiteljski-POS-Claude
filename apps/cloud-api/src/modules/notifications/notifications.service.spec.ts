import * as schema from '../../database/schema';
import { createNotificationsTestStore } from './notifications.test-store';
import {
  NotificationRuleEngineService,
  matchesConditions,
  severityAtLeast,
  DEFAULT_RULE_CATALOG,
} from './notification-rule-engine.service';
import { NotificationDispatchService } from './notification-dispatch.service';
import { NotificationsService } from './notifications.service';
import { NoopNotificationQueueProvider } from './providers/noop-queue.provider';
import type {
  NotificationQueueJob,
  NotificationQueueProvider,
} from './providers/queue-provider.interface';

const TENANT = 'tenant-1';
const EMPLOYEE_A = 'emp-a';
const EMPLOYEE_B = 'emp-b';

function seedEmployees(store: any, ids: string[]) {
  // Dispatch reads tenants.is_demo for the event's tenant and blocks external channels when the
  // row is missing, so the fake database needs the (non-demo) tenants these specs dispatch for.
  store._seed(schema.tenants, [
    { id: TENANT, isDemo: false },
    { id: 'tenant-2', isDemo: false },
  ]);
  store._seed(
    schema.employees,
    ids.map((id) => ({ id, tenantId: TENANT, isActive: true }))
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
    expect(rules[0]).toMatchObject({
      ruleKey: 'inventory.low_stock',
      tenantId: TENANT,
      enabled: true,
    });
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
    const first = await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'kds.station_offline',
      dedupKey,
      title: 'Kitchen offline',
    });
    expect(first.isNewOccurrence).toBe(true);

    const second = await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'kds.station_offline',
      dedupKey,
      title: 'Kitchen offline',
    });
    expect(second.suppressed).toBe(true);
    expect(second.reason).toBe('cooldown active');

    const [eventRow] = store
      ._table(schema.notificationEvents)
      .filter((r: any) => r.dedupKey === dedupKey);
    expect(eventRow.occurrenceCount).toBe(2);
    expect(eventRow.status).toBe('active');
  });

  it('occurrence_count is incremented atomically in SQL, so a concurrent firing cannot be lost (cooldown path)', async () => {
    const dedupKey = 'kds.station_offline:atomic-1';
    await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'kds.station_offline',
      dedupKey,
      title: 'Offline',
    });
    const [row] = store
      ._table(schema.notificationEvents)
      .filter((r: any) => r.dedupKey === dedupKey);
    expect(row.occurrenceCount).toBe(1);

    // Simulate a concurrent firing landing AFTER this call read its snapshot
    // but BEFORE it writes — the exact lost-update window.
    const realUpdate = store.update.bind(store);
    let injected = false;
    store.update = (table: any) => {
      if (!injected) {
        injected = true;
        row.occurrenceCount += 1; // the other firing's increment
      }
      return realUpdate(table);
    };

    const second = await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'kds.station_offline',
      dedupKey,
      title: 'Offline',
    });
    expect(second.reason).toBe('cooldown active');

    // 1 (initial) + 1 (concurrent firing) + 1 (this firing) = 3.
    // A JS-computed `(snapshot.occurrenceCount ?? 1) + 1` would have written 2
    // and silently swallowed the concurrent increment.
    expect(row.occurrenceCount).toBe(3);
  });

  it('occurrence_count is incremented atomically on the re-fire (post-cooldown) path too', async () => {
    const dedupKey = 'kds.station_offline:atomic-2';
    await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'kds.station_offline',
      dedupKey,
      title: 'Offline',
    });
    const [row] = store
      ._table(schema.notificationEvents)
      .filter((r: any) => r.dedupKey === dedupKey);
    row.lastDetectedAt = new Date(Date.now() - 2 * 3600 * 1000); // past the 900s cooldown

    const realUpdate = store.update.bind(store);
    let injected = false;
    store.update = (table: any) => {
      if (!injected) {
        injected = true;
        row.occurrenceCount += 1;
      }
      return realUpdate(table);
    };

    const result = await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'kds.station_offline',
      dedupKey,
      title: 'Still offline',
    });
    expect(result.suppressed).toBe(false);
    expect(row.occurrenceCount).toBe(3);
  });

  it("a LOST INSERT RACE keeps the existing incident's accumulated occurrence_count and original first_detected_at", async () => {
    // Two applyLevelDelta calls for the same product land at once (two POS
    // terminals adjusting stock). T1's SELECT finds no row because T2 has not
    // committed yet, so T1 takes the new-incident INSERT path. By the time T1
    // writes, T2's incident exists and has been accumulating for minutes.
    const dedupKey = 'inventory.low_stock:race-1';
    const originalFirstDetectedAt = new Date('2026-01-01T09:00:00.000Z');

    const realInsert = store.insert.bind(store);
    let injected = false;
    store.insert = (table: any) => {
      if (!injected && table === schema.notificationEvents) {
        injected = true;
        store._seed(schema.notificationEvents, [
          ...store._table(schema.notificationEvents),
          {
            id: 'evt-from-t2',
            tenantId: TENANT,
            dedupKey,
            eventType: 'inventory.low_stock',
            severity: 'warning',
            status: 'active',
            title: 'Artikl ispod minimuma',
            firstDetectedAt: originalFirstDetectedAt,
            lastDetectedAt: originalFirstDetectedAt,
            occurrenceCount: 17,
            recoveredAt: null,
          },
        ]);
      }
      return realInsert(table);
    };

    await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'inventory.low_stock',
      dedupKey,
      title: 'Artikl ispod minimuma',
      payload: { quantityOnHand: 1 },
    });

    const rows = store
      ._table(schema.notificationEvents)
      .filter((r: any) => r.dedupKey === dedupKey);
    expect(rows).toHaveLength(1);
    const [row] = rows;

    // Literals in the conflict set (`occurrenceCount: 1`) would have thrown
    // away 17 accumulated occurrences; the atomic SQL increment carries them.
    expect(row.occurrenceCount).toBe(18);
    // And first_detected_at is the field an operator reads to judge how long
    // the problem has been running — resetting it to now erases that.
    expect(row.firstDetectedAt).toEqual(originalFirstDetectedAt);
    expect(row.status).toBe('active');
    expect(row.recoveredAt).toBeNull();
    expect(row.lastDetectedAt.getTime()).toBeGreaterThan(originalFirstDetectedAt.getTime());
  });

  it('a genuinely RECOVERED incident still restarts the counter and first_detected_at (the race fix must not blunt this)', async () => {
    const dedupKey = 'kds.station_offline:restart-1';
    await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'kds.station_offline',
      dedupKey,
      title: 'Offline',
    });
    const [row] = store
      ._table(schema.notificationEvents)
      .filter((r: any) => r.dedupKey === dedupKey);
    row.occurrenceCount = 9;
    const staleFirstDetectedAt = new Date('2026-01-01T09:00:00.000Z');
    row.firstDetectedAt = staleFirstDetectedAt;

    await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'kds.station_offline',
      dedupKey,
      title: 'Online',
      recovered: true,
    });
    expect(row.status).toBe('recovered');

    // The condition comes back: a NEW incident of a problem that had cleared,
    // so "how long has THIS problem been running" restarts from now.
    const again = await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'kds.station_offline',
      dedupKey,
      title: 'Offline again',
    });
    expect(again.isNewOccurrence).toBe(true);
    expect(row.status).toBe('active');
    expect(row.occurrenceCount).toBe(1);
    expect(row.recoveredAt).toBeNull();
    expect(row.firstDetectedAt.getTime()).toBeGreaterThan(staleFirstDetectedAt.getTime());
  });

  it('re-fires after the cooldown elapses while still active (does not suppress)', async () => {
    const dedupKey = 'kds.station_offline:station-2';
    await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'kds.station_offline',
      dedupKey,
      title: 'Kitchen offline',
    });
    const [eventRow] = store
      ._table(schema.notificationEvents)
      .filter((r: any) => r.dedupKey === dedupKey);
    eventRow.lastDetectedAt = new Date(Date.now() - 2 * 3600 * 1000); // far in the past, past the 900s cooldown

    const result = await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'kds.station_offline',
      dedupKey,
      title: 'Kitchen still offline',
    });
    expect(result.suppressed).toBe(false);
    expect(result.isNewOccurrence).toBe(false);
  });

  it('recovery: flips an ACTIVE event to RECOVERED and is a no-op if nothing is active', async () => {
    const dedupKey = 'kds.station_offline:station-3';
    await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'kds.station_offline',
      dedupKey,
      title: 'Offline',
    });

    const recovered = await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'kds.station_offline',
      dedupKey,
      title: 'Online',
      recovered: true,
    });
    expect(recovered.suppressed).toBe(false);
    expect(recovered.isRecovery).toBe(true);
    const [eventRow] = store
      ._table(schema.notificationEvents)
      .filter((r: any) => r.dedupKey === dedupKey);
    expect(eventRow.status).toBe('recovered');
    expect(eventRow.recoveredAt).toBeTruthy();

    const noop = await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'kds.station_offline',
      dedupKey,
      title: 'Online',
      recovered: true,
    });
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
      ])
    );
  });
});

describe('NotificationDispatchService', () => {
  let store: any;
  let engine: NotificationRuleEngineService;

  const buildDispatch = (queueProvider: NotificationQueueProvider) =>
    new NotificationDispatchService(store, queueProvider);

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
      {
        tenantId: TENANT,
        eventType: 'subscription.entitlement_changed',
        dedupKey: 'x',
        title: 'x',
      },
      evaluation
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
      {
        tenantId: TENANT,
        eventType: 'subscription.entitlement_changed',
        dedupKey: 'y',
        title: 'x',
      },
      evaluation
    );

    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].employeeId).toBe(EMPLOYEE_B);
  });

  it('locked rules bypass preference opt-out entirely (§26)', async () => {
    const dispatch = buildDispatch(new NoopNotificationQueueProvider());
    store._seed(schema.notificationPreferences, [
      {
        id: 'pref-2',
        tenantId: TENANT,
        employeeId: EMPLOYEE_A,
        eventType: '*',
        channel: 'in_app',
        enabled: false,
        minSeverity: 'info',
      },
      {
        id: 'pref-3',
        tenantId: TENANT,
        employeeId: EMPLOYEE_B,
        eventType: '*',
        channel: 'in_app',
        enabled: false,
        minSeverity: 'info',
      },
    ]);

    const evaluation = await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'fiscalization.error', // isLocked: true in the catalog
      dedupKey: 'fiscalization.error:z',
      title: 'Fiscal error',
    });
    const outcomes = await dispatch.dispatch(
      { tenantId: TENANT, eventType: 'fiscalization.error', dedupKey: 'z', title: 'Fiscal error' },
      evaluation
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
      {
        tenantId: TENANT,
        eventType: 'kds.ticket_late',
        dedupKey: 't9',
        title: 'x',
        recipientEmployeeIds: [EMPLOYEE_A],
      },
      evaluation
    );
    const pushOutcome = outcomes.find((o) => o.channel === 'push');
    expect(pushOutcome?.status).toBe('failed');
    expect(pushOutcome?.error).toMatch(/no active push token/i);
  });

  it('push with a registered token but no queue configured fails with a clear "queue not configured" reason', async () => {
    const dispatch = buildDispatch(new NoopNotificationQueueProvider());
    store._seed(schema.pushTokens, [
      {
        id: 'tok-1',
        tenantId: TENANT,
        employeeId: EMPLOYEE_A,
        token: 'abc',
        platform: 'android',
        revokedAt: null,
      },
    ]);
    const evaluation = await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'kds.ticket_late',
      dedupKey: 'kds.ticket_late:t10',
      title: 'Ticket kasni',
      recipientEmployeeIds: [EMPLOYEE_A],
    });
    const outcomes = await dispatch.dispatch(
      {
        tenantId: TENANT,
        eventType: 'kds.ticket_late',
        dedupKey: 't10',
        title: 'x',
        recipientEmployeeIds: [EMPLOYEE_A],
      },
      evaluation
    );
    const pushOutcome = outcomes.find((o) => o.channel === 'push');
    expect(pushOutcome?.status).toBe('failed');
    expect(pushOutcome?.error).toMatch(/not configured/i);
  });

  it('push with a token and a configured queue provider queues successfully', async () => {
    const fakeProvider: NotificationQueueProvider = {
      isConfigured: () => true,
      enqueue: jest.fn(async (job: NotificationQueueJob) => ({
        queued: true,
        jobId: `job-${job.notificationDeliveryId}`,
      })),
      close: async () => {},
    };
    const dispatch = buildDispatch(fakeProvider);
    store._seed(schema.pushTokens, [
      {
        id: 'tok-2',
        tenantId: TENANT,
        employeeId: EMPLOYEE_A,
        token: 'xyz',
        platform: 'ios',
        revokedAt: null,
      },
    ]);
    const evaluation = await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'kds.ticket_late',
      dedupKey: 'kds.ticket_late:t11',
      title: 'Ticket kasni',
      recipientEmployeeIds: [EMPLOYEE_A],
    });
    const outcomes = await dispatch.dispatch(
      {
        tenantId: TENANT,
        eventType: 'kds.ticket_late',
        dedupKey: 't11',
        title: 'x',
        recipientEmployeeIds: [EMPLOYEE_A],
      },
      evaluation
    );
    const pushOutcome = outcomes.find((o) => o.channel === 'push');
    expect(pushOutcome?.status).toBe('queued');
    expect(fakeProvider.enqueue).toHaveBeenCalledTimes(1);
  });

  it('email with no address on file fails with an honest, visible reason and does not enqueue', async () => {
    const fakeProvider: NotificationQueueProvider = {
      isConfigured: () => true,
      enqueue: jest.fn(async () => ({ queued: true, jobId: 'should-not-happen' })),
      close: async () => {},
    };
    const dispatch = buildDispatch(fakeProvider);
    await engine.ensureRule(TENANT, 'sales.revenue_below_threshold');
    const [rule] = store._table(schema.notificationRules);
    rule.channels = ['email'];

    const evaluation = await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'sales.revenue_below_threshold',
      dedupKey: 'sales.revenue_below_threshold:d1',
      title: 'Low revenue',
      recipientEmployeeIds: [EMPLOYEE_A], // EMPLOYEE_A was seeded with no email
    });
    const outcomes = await dispatch.dispatch(
      {
        tenantId: TENANT,
        eventType: 'sales.revenue_below_threshold',
        dedupKey: 'd1',
        title: 'x',
        recipientEmployeeIds: [EMPLOYEE_A],
      },
      evaluation
    );
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ channel: 'email', status: 'failed' });
    expect(outcomes[0].error).toMatch(/no email address/i);
    expect(fakeProvider.enqueue).not.toHaveBeenCalled();
  });

  it('email with an address enqueues onto notification:email and reports the job shape on the wire', async () => {
    store._seed(schema.employees, [
      { id: EMPLOYEE_A, tenantId: TENANT, isActive: true, email: 'a@example.com' },
      { id: EMPLOYEE_B, tenantId: TENANT, isActive: true, email: null },
    ]);
    let capturedJob: NotificationQueueJob | undefined;
    const fakeProvider: NotificationQueueProvider = {
      isConfigured: () => true,
      enqueue: jest.fn(async (job: NotificationQueueJob) => {
        capturedJob = job;
        return { queued: true, jobId: `job-${job.notificationDeliveryId}` };
      }),
      close: async () => {},
    };
    const dispatch = buildDispatch(fakeProvider);
    await engine.ensureRule(TENANT, 'sales.revenue_below_threshold');
    const [rule] = store._table(schema.notificationRules);
    rule.channels = ['email'];

    const evaluation = await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'sales.revenue_below_threshold',
      dedupKey: 'sales.revenue_below_threshold:d2',
      title: 'Low revenue',
      recipientEmployeeIds: [EMPLOYEE_A],
    });
    const outcomes = await dispatch.dispatch(
      {
        tenantId: TENANT,
        eventType: 'sales.revenue_below_threshold',
        dedupKey: 'd2',
        title: 'Low revenue',
        recipientEmployeeIds: [EMPLOYEE_A],
      },
      evaluation
    );

    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ channel: 'email', status: 'queued' });
    expect(fakeProvider.enqueue).toHaveBeenCalledTimes(1);
    expect(capturedJob).toMatchObject({ channel: 'email', to: 'a@example.com' });
  });

  it('a failed enqueue (queued: false) marks the email delivery failed and carries the error', async () => {
    store._seed(schema.employees, [
      { id: EMPLOYEE_A, tenantId: TENANT, isActive: true, email: 'a@example.com' },
    ]);
    const fakeProvider: NotificationQueueProvider = {
      isConfigured: () => true,
      enqueue: jest.fn(async () => ({ queued: false, error: 'SMTP relay unreachable' })),
      close: async () => {},
    };
    const dispatch = buildDispatch(fakeProvider);
    await engine.ensureRule(TENANT, 'sales.revenue_below_threshold');
    const [rule] = store._table(schema.notificationRules);
    rule.channels = ['email'];

    const evaluation = await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'sales.revenue_below_threshold',
      dedupKey: 'sales.revenue_below_threshold:d3',
      title: 'Low revenue',
      recipientEmployeeIds: [EMPLOYEE_A],
    });
    const outcomes = await dispatch.dispatch(
      {
        tenantId: TENANT,
        eventType: 'sales.revenue_below_threshold',
        dedupKey: 'd3',
        title: 'x',
        recipientEmployeeIds: [EMPLOYEE_A],
      },
      evaluation
    );

    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({
      channel: 'email',
      status: 'failed',
      error: 'SMTP relay unreachable',
    });
  });

  it('the address lookup is tenant-scoped — an employee with the same id in another tenant is never read', async () => {
    const OTHER_TENANT = 'tenant-2';
    // Same employee id in two tenants, each with a DIFFERENT real address.
    // Both rows being deliverable is what makes this test load-bearing: an
    // employeeId-only filter would happily return either row and still
    // enqueue *something*, so the assertion below is on WHICH address was
    // enqueued, not merely on whether the dispatch succeeded.
    // The OTHER tenant's row is seeded FIRST on purpose: the lookup takes the
    // first match (`const [employee] = await ...`), so dropping the tenantId
    // predicate would return cross-tenant@example.com and the final assertion
    // below would fail. Seeded the other way round the test would pass even
    // with the predicate deleted.
    store._seed(schema.employees, [
      { id: EMPLOYEE_A, tenantId: OTHER_TENANT, isActive: true, email: 'cross-tenant@example.com' },
      { id: EMPLOYEE_A, tenantId: TENANT, isActive: true, email: 'own-tenant@example.com' },
    ]);
    const fakeProvider: NotificationQueueProvider = {
      isConfigured: () => true,
      enqueue: jest.fn(async (job: NotificationQueueJob) => ({
        queued: true,
        jobId: `job-${job.notificationDeliveryId}`,
      })),
      close: async () => {},
    };
    const dispatch = buildDispatch(fakeProvider);
    await engine.ensureRule(TENANT, 'sales.revenue_below_threshold');
    const [rule] = store._table(schema.notificationRules);
    rule.channels = ['email'];

    const evaluation = await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'sales.revenue_below_threshold',
      dedupKey: 'sales.revenue_below_threshold:d4',
      title: 'Low revenue',
      recipientEmployeeIds: [EMPLOYEE_A],
    });
    const outcomes = await dispatch.dispatch(
      {
        tenantId: TENANT,
        eventType: 'sales.revenue_below_threshold',
        dedupKey: 'd4',
        title: 'x',
        recipientEmployeeIds: [EMPLOYEE_A],
      },
      evaluation
    );

    // The job must carry THIS tenant's address, never the other tenant's.
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ channel: 'email', status: 'queued' });
    expect(fakeProvider.enqueue).toHaveBeenCalledTimes(1);
    const enqueued = (fakeProvider.enqueue as jest.Mock).mock.calls[0][0];
    expect(enqueued.to).toBe('own-tenant@example.com');
    expect(enqueued.to).not.toBe('cross-tenant@example.com');
  });

  // --- webhook -------------------------------------------------------------
  // Webhook is the one channel addressed to the tenant's system rather than to
  // a person, so these tests are mostly about it NOT behaving like the others.

  it('webhook fires exactly ONCE for an event, however many employees the rule matched', async () => {
    store._seed(schema.employees, [
      { id: EMPLOYEE_A, tenantId: TENANT, isActive: true, email: 'a@example.com' },
      { id: EMPLOYEE_B, tenantId: TENANT, isActive: true, email: 'b@example.com' },
    ]);
    store._seed(schema.notificationWebhookEndpoints, [
      {
        id: 'wh-1',
        tenantId: TENANT,
        url: 'https://tenant.example/hook',
        secret: 's3cr3t',
        enabled: true,
      },
    ]);
    const fakeProvider: NotificationQueueProvider = {
      isConfigured: () => true,
      enqueue: jest.fn(async (job: NotificationQueueJob) => ({
        queued: true,
        jobId: `job-${job.notificationDeliveryId}`,
      })),
      close: async () => {},
    };
    const dispatch = buildDispatch(fakeProvider);
    await engine.ensureRule(TENANT, 'sales.revenue_below_threshold');
    const [rule] = store._table(schema.notificationRules);
    rule.channels = ['webhook'];

    const evaluation = await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'sales.revenue_below_threshold',
      dedupKey: 'sales.revenue_below_threshold:w1',
      title: 'Low revenue',
      recipientEmployeeIds: [EMPLOYEE_A, EMPLOYEE_B],
    });
    const outcomes = await dispatch.dispatch(
      {
        tenantId: TENANT,
        eventType: 'sales.revenue_below_threshold',
        dedupKey: 'w1',
        title: 'Low revenue',
        recipientEmployeeIds: [EMPLOYEE_A, EMPLOYEE_B],
      },
      evaluation
    );

    // The point of the whole channel shape: two matched employees, ONE POST.
    // Delivered per employee this would be duplicate delivery to one endpoint.
    expect(fakeProvider.enqueue).toHaveBeenCalledTimes(1);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ channel: 'webhook', status: 'queued' });
    // No recipient employee, by design — not an empty string.
    expect(outcomes[0].employeeId).toBeUndefined();

    const enqueued = (fakeProvider.enqueue as jest.Mock).mock.calls[0][0];
    expect(enqueued).toMatchObject({
      channel: 'webhook',
      url: 'https://tenant.example/hook',
      secret: 's3cr3t',
    });

    // The row itself must record no employee, which is what makes it a
    // tenant-level delivery rather than one person's.
    const rows = store._table(schema.notificationDeliveries);
    expect(rows).toHaveLength(1);
    expect(rows[0].employeeId).toBeNull();
    expect(rows[0].channel).toBe('webhook');
  });

  it('a disabled endpoint is not delivered to, and writes no delivery row at all', async () => {
    store._seed(schema.employees, [
      { id: EMPLOYEE_A, tenantId: TENANT, isActive: true, email: 'a@example.com' },
    ]);
    store._seed(schema.notificationWebhookEndpoints, [
      {
        id: 'wh-1',
        tenantId: TENANT,
        url: 'https://tenant.example/hook',
        secret: 's',
        enabled: false,
      },
    ]);
    const fakeProvider: NotificationQueueProvider = {
      isConfigured: () => true,
      enqueue: jest.fn(async () => ({ queued: true, jobId: 'j' })),
      close: async () => {},
    };
    const dispatch = buildDispatch(fakeProvider);
    await engine.ensureRule(TENANT, 'sales.revenue_below_threshold');
    const [rule] = store._table(schema.notificationRules);
    rule.channels = ['webhook'];

    const evaluation = await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'sales.revenue_below_threshold',
      dedupKey: 'sales.revenue_below_threshold:w2',
      title: 'Low revenue',
      recipientEmployeeIds: [EMPLOYEE_A],
    });
    const outcomes = await dispatch.dispatch(
      {
        tenantId: TENANT,
        eventType: 'sales.revenue_below_threshold',
        dedupKey: 'w2',
        title: 'Low revenue',
        recipientEmployeeIds: [EMPLOYEE_A],
      },
      evaluation
    );

    expect(fakeProvider.enqueue).not.toHaveBeenCalled();
    expect(outcomes).toHaveLength(0);
    // Deliberately NO failed row: a tenant that switched the integration off
    // has not failed to receive anything. Writing one per event would bury the
    // failures that are real.
    expect(store._table(schema.notificationDeliveries)).toHaveLength(0);
  });

  it('the endpoint lookup is tenant-scoped, so another tenant endpoint is never used', async () => {
    const OTHER_TENANT = 'tenant-2';
    store._seed(schema.employees, [
      { id: EMPLOYEE_A, tenantId: TENANT, isActive: true, email: 'a@example.com' },
    ]);
    // Load-bearing seeding order: the OTHER tenant's endpoint is inserted
    // FIRST, because the lookup destructures the first match. With the own
    // tenant's row first, a predicate missing its tenant filter would still
    // return the right row and this test would pass with the scoping deleted.
    store._seed(schema.notificationWebhookEndpoints, [
      {
        id: 'wh-other',
        tenantId: OTHER_TENANT,
        url: 'https://cross-tenant.example/hook',
        secret: 'x',
        enabled: true,
      },
      {
        id: 'wh-own',
        tenantId: TENANT,
        url: 'https://own-tenant.example/hook',
        secret: 'y',
        enabled: true,
      },
    ]);
    const fakeProvider: NotificationQueueProvider = {
      isConfigured: () => true,
      enqueue: jest.fn(async () => ({ queued: true, jobId: 'j' })),
      close: async () => {},
    };
    const dispatch = buildDispatch(fakeProvider);
    await engine.ensureRule(TENANT, 'sales.revenue_below_threshold');
    const [rule] = store._table(schema.notificationRules);
    rule.channels = ['webhook'];

    const evaluation = await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'sales.revenue_below_threshold',
      dedupKey: 'sales.revenue_below_threshold:w3',
      title: 'Low revenue',
      recipientEmployeeIds: [EMPLOYEE_A],
    });
    await dispatch.dispatch(
      {
        tenantId: TENANT,
        eventType: 'sales.revenue_below_threshold',
        dedupKey: 'w3',
        title: 'Low revenue',
        recipientEmployeeIds: [EMPLOYEE_A],
      },
      evaluation
    );

    expect(fakeProvider.enqueue).toHaveBeenCalledTimes(1);
    const enqueued = (fakeProvider.enqueue as jest.Mock).mock.calls[0][0];
    // An endpoint is where a restaurant's own order data is sent. Resolving
    // one from the wrong tenant would deliver one tenant's takings to another
    // tenant's server.
    expect(enqueued.url).toBe('https://own-tenant.example/hook');
    expect(enqueued.url).not.toBe('https://cross-tenant.example/hook');
  });

  it('a failed enqueue marks the webhook delivery failed and carries the error', async () => {
    store._seed(schema.employees, [
      { id: EMPLOYEE_A, tenantId: TENANT, isActive: true, email: 'a@example.com' },
    ]);
    store._seed(schema.notificationWebhookEndpoints, [
      {
        id: 'wh-1',
        tenantId: TENANT,
        url: 'https://tenant.example/hook',
        secret: 's',
        enabled: true,
      },
    ]);
    const fakeProvider: NotificationQueueProvider = {
      isConfigured: () => true,
      enqueue: jest.fn(async () => ({ queued: false, error: 'Redis unreachable' })),
      close: async () => {},
    };
    const dispatch = buildDispatch(fakeProvider);
    await engine.ensureRule(TENANT, 'sales.revenue_below_threshold');
    const [rule] = store._table(schema.notificationRules);
    rule.channels = ['webhook'];

    const evaluation = await engine.evaluateEvent({
      tenantId: TENANT,
      eventType: 'sales.revenue_below_threshold',
      dedupKey: 'sales.revenue_below_threshold:w4',
      title: 'Low revenue',
      recipientEmployeeIds: [EMPLOYEE_A],
    });
    const outcomes = await dispatch.dispatch(
      {
        tenantId: TENANT,
        eventType: 'sales.revenue_below_threshold',
        dedupKey: 'w4',
        title: 'Low revenue',
        recipientEmployeeIds: [EMPLOYEE_A],
      },
      evaluation
    );

    // A tenant that HAS an endpoint and could not be delivered to always gets
    // a row — the silence in the disabled case above is not silence here.
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ channel: 'webhook', status: 'failed' });
    expect(outcomes[0].error).toContain('Redis unreachable');

    const rows = store._table(schema.notificationDeliveries);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('failed');
    expect(rows[0].failedAt).toBeInstanceOf(Date);
  });
});

describe('NotificationsService.listForEmployee (pagination + SQL-side filtering)', () => {
  let store: any;
  let service: NotificationsService;

  const EVENT_COUNT = 120;
  const LOCATION_A = 'loc-a';
  const LOCATION_B = 'loc-b';

  beforeEach(() => {
    store = createNotificationsTestStore();
    const engine = new NotificationRuleEngineService(store);
    const dispatch = new NotificationDispatchService(store, new NoopNotificationQueueProvider());
    service = new NotificationsService(store, engine, dispatch);

    const events: any[] = [];
    const deliveries: any[] = [];
    for (let i = 0; i < EVENT_COUNT; i += 1) {
      events.push({
        id: `evt-${i}`,
        tenantId: TENANT,
        locationId: i % 2 === 0 ? LOCATION_A : LOCATION_B,
        eventType: 'kds.station_offline',
        dedupKey: `kds.station_offline:${i}`,
        severity: i % 4 === 0 ? 'critical' : 'info',
        status: i % 3 === 0 ? 'recovered' : 'active',
        title: `Event ${i}`,
        body: null,
        payload: {},
        firstDetectedAt: new Date(),
        lastDetectedAt: new Date(),
        recoveredAt: null,
        occurrenceCount: 1,
      });
      deliveries.push({
        id: `del-${i}`,
        tenantId: TENANT,
        notificationEventId: `evt-${i}`,
        employeeId: EMPLOYEE_A,
        channel: 'in_app',
        status: 'delivered',
        deliveredAt: new Date(),
      });
    }
    store._seed(schema.notificationEvents, events);
    store._seed(schema.notificationDeliveries, deliveries);
  });

  it('applies a default page size instead of returning the whole history', async () => {
    const rows = await service.listForEmployee(TENANT, EMPLOYEE_A, {});
    expect(rows).toHaveLength(50); // DEFAULT_PAGE_SIZE, not all 120
  });

  it('honours an explicit page/pageSize and pages without overlap', async () => {
    const page1 = await service.listForEmployee(TENANT, EMPLOYEE_A, { page: 1, pageSize: 10 });
    const page2 = await service.listForEmployee(TENANT, EMPLOYEE_A, { page: 2, pageSize: 10 });
    expect(page1).toHaveLength(10);
    expect(page2).toHaveLength(10);
    const ids1 = page1.map((r) => r.deliveryId);
    expect(page2.some((r) => ids1.includes(r.deliveryId))).toBe(false);
  });

  it('clamps an absurd pageSize to the maximum', async () => {
    const rows = await service.listForEmployee(TENANT, EMPLOYEE_A, { pageSize: 10_000 });
    expect(rows.length).toBeLessThanOrEqual(200); // MAX_PAGE_SIZE
  });

  it('pushes the status filter into SQL — the page is filled with matching rows, not filtered after the fact', async () => {
    const rows = await service.listForEmployee(TENANT, EMPLOYEE_A, {
      status: 'recovered',
      pageSize: 10,
    });
    expect(rows).toHaveLength(10);
    expect(rows.every((r) => r.status === 'recovered')).toBe(true);

    const total = await service.countForEmployee(TENANT, EMPLOYEE_A, { status: 'recovered' });
    expect(total).toBe(
      store._table(schema.notificationEvents).filter((e: any) => e.status === 'recovered').length
    );
  });

  it('pushes the locationId filter into SQL', async () => {
    const rows = await service.listForEmployee(TENANT, EMPLOYEE_A, {
      locationId: LOCATION_B,
      pageSize: 200,
    });
    expect(rows.length).toBeGreaterThan(0);
    const total = await service.countForEmployee(TENANT, EMPLOYEE_A, { locationId: LOCATION_B });
    expect(total).toBe(EVENT_COUNT / 2);
  });

  it('pushes minSeverity into SQL as a severity-set membership test', async () => {
    const total = await service.countForEmployee(TENANT, EMPLOYEE_A, { minSeverity: 'warning' });
    // Only the 'critical' rows (every 4th) rank at or above 'warning'.
    expect(total).toBe(EVENT_COUNT / 4);

    const rows = await service.listForEmployee(TENANT, EMPLOYEE_A, {
      minSeverity: 'warning',
      pageSize: 200,
    });
    expect(rows.every((r) => r.severity === 'critical')).toBe(true);

    // 'info' is the floor — every row qualifies.
    expect(await service.countForEmployee(TENANT, EMPLOYEE_A, { minSeverity: 'info' })).toBe(
      EVENT_COUNT
    );
  });

  it('countForEmployee reports the full matching total, independent of the page', async () => {
    const page = await service.listForEmployee(TENANT, EMPLOYEE_A, { pageSize: 5 });
    const total = await service.countForEmployee(TENANT, EMPLOYEE_A, {});
    expect(page).toHaveLength(5);
    expect(total).toBe(EVENT_COUNT);
  });

  it("never returns another employee's deliveries", async () => {
    const rows = await service.listForEmployee(TENANT, EMPLOYEE_B, { pageSize: 200 });
    expect(rows).toHaveLength(0);
  });
});
