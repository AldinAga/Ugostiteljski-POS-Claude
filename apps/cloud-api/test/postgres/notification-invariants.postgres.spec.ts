import { and, eq, isNotNull, sql } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { NotificationDispatchService } from '../../src/modules/notifications/notification-dispatch.service';
import { NoopNotificationQueueProvider } from '../../src/modules/notifications/providers/noop-queue.provider';
import type {
  NotificationQueueEnqueueResult,
  NotificationQueueJob,
  NotificationQueueProvider,
} from '../../src/modules/notifications/providers/queue-provider.interface';
import type {
  BusinessEvent,
  RuleEvaluationResult,
} from '../../src/modules/notifications/notification-rule-engine.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

/**
 * Delivery invariants, asserted against rows rather than against doubles.
 *
 * WHAT WAS COVERED BEFORE AND WHY IT WAS NOT ENOUGH:
 *
 * Both sides of the queue already have unit tests — the dispatcher against a
 * fake db, the worker against a fake provider. Neither can see a
 * notification_deliveries row, and every rule below is a statement about that
 * row: how many exist, what employee_id they carry, and which timestamps may
 * coexist on one. A fake db returns what its fixture says; it cannot fail an
 * assertion about what the dispatcher actually wrote.
 *
 * The webhook count is the sharpest of them. `deliverWebhook` sits OUTSIDE the
 * per-employee loop for one reason: inside it, a rule matching eight staff
 * would POST the same order to the same integration endpoint eight times. No
 * unit test can distinguish "called once" from "called once per recipient"
 * unless the recipient list has more than one entry and the rows are counted.
 */
describe('Notification delivery invariants — real Postgres', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;

  /** Records what was handed to the queue, and can be told to refuse. */
  class RecordingQueueProvider implements NotificationQueueProvider {
    readonly jobs: NotificationQueueJob[] = [];
    constructor(private readonly result: NotificationQueueEnqueueResult) {}
    isConfigured(): boolean {
      return true;
    }
    async enqueue(job: NotificationQueueJob): Promise<NotificationQueueEnqueueResult> {
      this.jobs.push(job);
      return this.result;
    }
    async close(): Promise<void> {}
  }

  interface SeededTenant {
    tenantId: string;
    employeeIds: string[];
    eventId: string;
    endpointUrl: string;
  }

  let own: SeededTenant;
  let other: SeededTenant;

  /**
   * A tenant with THREE active employees, so a per-event delivery is
   * distinguishable from a per-recipient one, plus one notification event to
   * dispatch and optionally an enabled webhook endpoint.
   */
  async function seedTenant(label: string, withEndpoint: boolean): Promise<SeededTenant> {
    const suffix = `${label}-${Date.now()}`;

    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `Notif ${label}`, slug: `notif-${suffix}` })
      .returning();

    const employees = await db
      .insert(schema.employees)
      .values(
        [1, 2, 3].map((n) => ({
          tenantId: tenant.id,
          firstName: `Radnik${n}`,
          lastName: label,
          email: `radnik${n}-${suffix}@example.test`,
          employeeCode: `emp${n}-${suffix}`,
          isActive: true,
        }))
      )
      .returning();

    const [event] = await db
      .insert(schema.notificationEvents)
      .values({
        tenantId: tenant.id,
        eventType: 'test.invariants',
        dedupKey: `dedup-${suffix}`,
        title: `Događaj ${label}`,
      })
      .returning();

    const endpointUrl = `https://${label}.example.test/hook`;
    if (withEndpoint) {
      await db.insert(schema.notificationWebhookEndpoints).values({
        tenantId: tenant.id,
        url: endpointUrl,
        secret: `secret-${suffix}`,
        enabled: true,
      });
    }

    return {
      tenantId: tenant.id,
      employeeIds: employees.map((e) => e.id),
      eventId: event.id,
      endpointUrl,
    };
  }

  function eventFor(t: SeededTenant): BusinessEvent {
    return {
      tenantId: t.tenantId,
      eventType: 'test.invariants',
      dedupKey: `dispatch-${t.eventId}`,
      title: 'Naslov',
      body: 'Telo',
    };
  }

  function evaluationFor(
    t: SeededTenant,
    channels: Array<'in_app' | 'webhook' | 'email' | 'push'>
  ): RuleEvaluationResult {
    return {
      matched: true,
      suppressed: false,
      isNewOccurrence: true,
      isRecovery: false,
      notificationEventId: t.eventId,
      severity: 'warning',
      channels,
      isLocked: true,
    };
  }

  /** Every delivery row written for one tenant's event. */
  async function deliveriesFor(t: SeededTenant) {
    return db
      .select()
      .from(schema.notificationDeliveries)
      .where(
        and(
          eq(schema.notificationDeliveries.tenantId, t.tenantId),
          eq(schema.notificationDeliveries.notificationEventId, t.eventId)
        )
      );
  }

  beforeAll(async () => {
    db = await getPostgresTestDb();
    // The foreign tenant FIRST, and it is the one with an endpoint in the
    // scoping test below, so an unscoped lookup finds a row rather than none.
    other = await seedTenant('other', true);
    own = await seedTenant('own', true);
  });

  afterAll(async () => {
    await closePostgresTestDb();
  });

  it('seeds a recipient list long enough to tell one delivery from three', () => {
    // Non-vacuity for the count assertions: with one employee, "exactly one
    // webhook row" holds whether the call is per-event or per-recipient.
    expect(own.employeeIds).toHaveLength(3);
    expect(own.tenantId).not.toBe(other.tenantId);
  });

  it('writes ONE webhook delivery per event while writing one in_app row per employee', async () => {
    const queue = new RecordingQueueProvider({ queued: true, jobId: 'job-1' });
    const service = new NotificationDispatchService(db as never, queue);

    await service.dispatch(eventFor(own), evaluationFor(own, ['webhook', 'in_app']));

    const rows = await deliveriesFor(own);
    const webhook = rows.filter((r) => r.channel === 'webhook');
    const inApp = rows.filter((r) => r.channel === 'in_app');

    // The fan-out really happened — otherwise the line below is trivially true.
    expect(inApp).toHaveLength(3);
    expect(webhook).toHaveLength(1);
  });

  it('leaves employee_id NULL on the webhook row, since it addresses a system', async () => {
    const rows = await deliveriesFor(own);
    const webhook = rows.filter((r) => r.channel === 'webhook');

    expect(webhook).toHaveLength(1);
    expect(webhook[0].employeeId).toBeNull();
    // And the in_app rows DO carry one, so the column is not simply unused.
    expect(rows.filter((r) => r.channel === 'in_app').every((r) => r.employeeId !== null)).toBe(
      true
    );
  });

  it('resolves the endpoint of the dispatching tenant, not another tenant', async () => {
    // THE MUTATION TARGET. Both tenants have an enabled endpoint, with
    // different URLs, and the foreign one was inserted first — so a lookup with
    // the tenant predicate deleted returns the foreign row (LIMIT 1 with no
    // ORDER BY, on rows inserted in that order) and the job carries the wrong
    // URL. One tenant's takings posted to another's server is what the
    // predicate exists to prevent.
    const queue = new RecordingQueueProvider({ queued: true, jobId: 'job-2' });
    const service = new NotificationDispatchService(db as never, queue);

    await service.dispatch(eventFor(own), evaluationFor(own, ['webhook']));

    const webhookJobs = queue.jobs.filter((j) => j.channel === 'webhook');
    expect(webhookJobs).toHaveLength(1);
    expect((webhookJobs[0] as { url: string }).url).toBe(own.endpointUrl);
    expect((webhookJobs[0] as { url: string }).url).not.toBe(other.endpointUrl);
  });

  it('does not deliver, and does not invent a failure row, when the tenant has no endpoint', async () => {
    // A tenant that never configured an integration has not FAILED to receive
    // anything — there was nothing to receive. A `failed` row per event for
    // every such tenant would bury the failures that are real.
    const endpointless = await seedTenant('endpointless', false);
    const queue = new RecordingQueueProvider({ queued: true, jobId: 'job-3' });
    const service = new NotificationDispatchService(db as never, queue);

    const outcomes = await service.dispatch(
      eventFor(endpointless),
      evaluationFor(endpointless, ['webhook'])
    );

    expect(outcomes).toEqual([]);
    expect(await deliveriesFor(endpointless)).toEqual([]);
    expect(queue.jobs).toEqual([]);
  });

  it('does not resolve a disabled endpoint', async () => {
    // `enabled` is this channel's on/off switch — notification_preferences is
    // keyed by (employee, channel) and cannot express a tenant-level one.
    const disabled = await seedTenant('disabled', false);
    await db.insert(schema.notificationWebhookEndpoints).values({
      tenantId: disabled.tenantId,
      url: disabled.endpointUrl,
      secret: 'secret-disabled',
      enabled: false,
    });

    const queue = new RecordingQueueProvider({ queued: true, jobId: 'job-4' });
    const service = new NotificationDispatchService(db as never, queue);

    await service.dispatch(eventFor(disabled), evaluationFor(disabled, ['webhook']));

    expect(await deliveriesFor(disabled)).toEqual([]);
    expect(queue.jobs).toEqual([]);
  });

  it('records an honest failure with a reason when the queue is not configured', async () => {
    // The real NoopNotificationQueueProvider, not a stand-in: this is the
    // provider the app uses whenever REDIS_URL is unset, so its behaviour is
    // production behaviour on every deployment without Redis.
    const failing = await seedTenant('noop', true);
    const service = new NotificationDispatchService(
      db as never,
      new NoopNotificationQueueProvider()
    );

    await service.dispatch(eventFor(failing), evaluationFor(failing, ['webhook']));

    const rows = await deliveriesFor(failing);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('failed');
    expect(rows[0].failedAt).not.toBeNull();
    // A reason a human can act on, not merely a failed flag.
    expect(rows[0].error).toMatch(/REDIS_URL/);
  });

  it('never leaves a row carrying both a success and a failure timestamp', async () => {
    // The reconciliation rule from CLAUDE.md, asserted against rows for the
    // first time. Every dispatch this suite performed contributes; the count is
    // over the whole table rather than one tenant on purpose, since the rule is
    // universal and a violation anywhere is a violation.
    const [row] = await db
      .execute(
        sql`
      select count(*)::int as bad
        from notification_deliveries
       where failed_at is not null
         and (sent_at is not null or delivered_at is not null)
    `
      )
      .then((r) => r.rows as Array<{ bad: number }>);

    expect(Number(row.bad)).toBe(0);
  });

  it('gives every failed row a failedAt and every delivered row a deliveredAt', async () => {
    // The mirror of the rule above: a terminal status without its timestamp is
    // a row that reports an outcome it cannot evidence.
    const rows = await db
      .select()
      .from(schema.notificationDeliveries)
      .where(isNotNull(schema.notificationDeliveries.id));

    // Non-vacuity: this suite has produced rows in both terminal states, and an
    // empty table would satisfy every `every()` below.
    expect(rows.some((r) => r.status === 'failed')).toBe(true);
    expect(rows.some((r) => r.status === 'delivered')).toBe(true);

    expect(rows.filter((r) => r.status === 'failed').every((r) => r.failedAt !== null)).toBe(true);
    expect(rows.filter((r) => r.status === 'delivered').every((r) => r.deliveredAt !== null)).toBe(
      true
    );
  });

  it('never reports a row as queued without something having actually queued it', async () => {
    // `queued` is the one non-terminal status the dispatcher may leave behind,
    // and it is only honest if the provider accepted the job. A queued row with
    // no provider message id is the shape of a silent drop: the worker will
    // never pick it up, and nothing says so.
    const rows = await db
      .select()
      .from(schema.notificationDeliveries)
      .where(eq(schema.notificationDeliveries.status, 'queued'));

    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.providerMessageId !== null)).toBe(true);
  });
});
