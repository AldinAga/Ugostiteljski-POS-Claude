import { and, eq } from 'drizzle-orm';
import * as schema from '../../src/database/schema';
import { NotificationDispatchService } from '../../src/modules/notifications/notification-dispatch.service';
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
 * A demo tenant (tenants.is_demo) must never reach a real push, webhook or e-mail
 * provider, decided by the flag in the database for the event's tenant. A non-demo tenant
 * on the same database keeps today's behaviour. Asserted against the jobs handed to the
 * queue and the delivery rows, not against doubles of the service.
 */
describe('Demo tenant external-effect block — real Postgres', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  const savedAllowlist = process.env.DEMO_MAIL_ALLOWLIST;

  class RecordingQueueProvider implements NotificationQueueProvider {
    readonly jobs: NotificationQueueJob[] = [];
    isConfigured(): boolean {
      return true;
    }
    async enqueue(job: NotificationQueueJob): Promise<NotificationQueueEnqueueResult> {
      this.jobs.push(job);
      return { queued: true, jobId: `job-${this.jobs.length}` };
    }
    async close(): Promise<void> {}
  }

  interface Seeded {
    tenantId: string;
    eventId: string;
    emails: string[];
  }

  async function seed(label: string, isDemo: boolean): Promise<Seeded> {
    const suffix = `${label}-${Date.now()}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `DemoFx ${label}`, slug: `demofx-${suffix}`, isDemo })
      .returning();
    const emails = [1, 2, 3].map((n) => `radnik${n}-${suffix}@example.test`);
    const employees = await db
      .insert(schema.employees)
      .values(
        emails.map((email, i) => ({
          tenantId: tenant.id,
          firstName: `Radnik${i + 1}`,
          lastName: label,
          email,
          employeeCode: `emp${i + 1}-${suffix}`,
          isActive: true,
        }))
      )
      .returning();
    await db.insert(schema.pushTokens).values(
      employees.map((e) => ({
        tenantId: tenant.id,
        employeeId: e.id,
        token: `ExponentPushToken[${e.id}]`,
        platform: 'ios' as const,
      }))
    );
    await db.insert(schema.notificationWebhookEndpoints).values({
      tenantId: tenant.id,
      url: `https://${label}.example.test/hook`,
      secret: `secret-${suffix}`,
      enabled: true,
    });
    const [event] = await db
      .insert(schema.notificationEvents)
      .values({
        tenantId: tenant.id,
        eventType: 'test.demo',
        dedupKey: `dedup-${suffix}`,
        title: 'Naslov',
      })
      .returning();
    return { tenantId: tenant.id, eventId: event.id, emails };
  }

  function event(t: Seeded): BusinessEvent {
    return {
      tenantId: t.tenantId,
      eventType: 'test.demo',
      dedupKey: `d-${t.eventId}`,
      title: 'Naslov',
      body: 'Telo',
    };
  }

  const evaluation = (t: Seeded): RuleEvaluationResult => ({
    matched: true,
    suppressed: false,
    isNewOccurrence: true,
    isRecovery: false,
    notificationEventId: t.eventId,
    severity: 'warning',
    channels: ['in_app', 'push', 'email', 'webhook'],
    isLocked: true,
  });

  const rowsFor = (t: Seeded) =>
    db
      .select()
      .from(schema.notificationDeliveries)
      .where(
        and(
          eq(schema.notificationDeliveries.tenantId, t.tenantId),
          eq(schema.notificationDeliveries.notificationEventId, t.eventId)
        )
      );

  beforeAll(async () => {
    db = await getPostgresTestDb();
  });
  beforeEach(() => {
    delete process.env.DEMO_MAIL_ALLOWLIST;
  });
  afterAll(async () => {
    if (savedAllowlist === undefined) delete process.env.DEMO_MAIL_ALLOWLIST;
    else process.env.DEMO_MAIL_ALLOWLIST = savedAllowlist;
    await closePostgresTestDb();
  });

  it('control: a non-demo tenant still enqueues push, e-mail and webhook', async () => {
    const live = await seed('live', false);
    const queue = new RecordingQueueProvider();
    await new NotificationDispatchService(db as never, queue).dispatch(
      event(live),
      evaluation(live)
    );

    const count = (c: string) => queue.jobs.filter((j) => j.channel === c).length;
    expect(count('webhook')).toBe(1);
    expect(count('email')).toBe(3);
    expect(count('push')).toBe(3);
    expect((await rowsFor(live)).filter((r) => r.status === 'failed')).toEqual([]);
  });

  it('demo tenant: nothing is enqueued, every external delivery is an honest failed row', async () => {
    const demo = await seed('demo', true);
    const queue = new RecordingQueueProvider();
    const outcomes = await new NotificationDispatchService(db as never, queue).dispatch(
      event(demo),
      evaluation(demo)
    );

    expect(queue.jobs).toEqual([]);
    const rows = await rowsFor(demo);
    const external = rows.filter((r) => r.channel !== 'in_app');
    // 3 push + 3 email + 1 webhook: the block is not vacuous (they would exist if sent).
    expect(external).toHaveLength(7);
    for (const r of external) {
      expect(r.status).toBe('failed');
      expect(r.failedAt).not.toBeNull();
      expect(r.sentAt).toBeNull();
      expect(r.error).toMatch(/Demo tenant/);
    }
    // in_app has no external effect and still works.
    expect(rows.filter((r) => r.channel === 'in_app' && r.status === 'delivered')).toHaveLength(3);
    expect(outcomes.filter((o) => o.channel !== 'in_app').every((o) => o.status === 'failed')).toBe(
      true
    );
  });

  it('demo tenant: e-mail goes out only to the single DEMO_MAIL_ALLOWLIST address', async () => {
    const demo = await seed('demomail', true);
    process.env.DEMO_MAIL_ALLOWLIST = demo.emails[1].toUpperCase();
    const queue = new RecordingQueueProvider();
    await new NotificationDispatchService(db as never, queue).dispatch(
      event(demo),
      evaluation(demo)
    );

    expect(queue.jobs.filter((j) => j.channel === 'push' || j.channel === 'webhook')).toEqual([]);
    const mails = queue.jobs.filter((j) => j.channel === 'email');
    expect(mails).toHaveLength(1);
    expect((mails[0] as { to: string }).to).toBe(demo.emails[1]);
    const blocked = (await rowsFor(demo)).filter(
      (r) => r.channel === 'email' && r.status === 'failed'
    );
    expect(blocked).toHaveLength(2);
  });

  it('demo tenant: a comma list in DEMO_MAIL_ALLOWLIST widens nothing', async () => {
    const demo = await seed('democomma', true);
    process.env.DEMO_MAIL_ALLOWLIST = `${demo.emails[0]},${demo.emails[1]}`;
    const queue = new RecordingQueueProvider();
    await new NotificationDispatchService(db as never, queue).dispatch(
      event(demo),
      evaluation(demo)
    );
    expect(queue.jobs).toEqual([]);
  });
});
