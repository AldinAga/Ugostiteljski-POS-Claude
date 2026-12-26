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
 * A demo tenant (tenants.is_demo) must never reach a real push, webhook or e-mail provider,
 * decided by the flag in the database for the event's tenant. A non-demo tenant on the same
 * database keeps today's behaviour. An unknown tenant state (no row, failed lookup) blocks the
 * external channels but never in-app. Asserted against the jobs handed to the queue and the
 * delivery rows.
 */
describe('Demo tenant external-effect block — real Postgres', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;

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

  async function seed(label: string, isDemo: boolean, emails?: string[]): Promise<Seeded> {
    const suffix = `${label}-${Date.now()}`;
    const [tenant] = await db
      .insert(schema.tenants)
      .values({ name: `DemoFx ${label}`, slug: `demofx-${suffix}`, isDemo })
      .returning();
    const addresses = emails ?? [1, 2, 3].map((n) => `radnik${n}-${suffix}@example.test`);
    const employees = await db
      .insert(schema.employees)
      .values(
        addresses.map((email, i) => ({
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
    return { tenantId: tenant.id, eventId: event.id, emails: addresses };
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

  const evaluation = (
    t: Seeded,
    channels: Array<'in_app' | 'push' | 'email' | 'webhook'> = [
      'in_app',
      'push',
      'email',
      'webhook',
    ]
  ): RuleEvaluationResult => ({
    matched: true,
    suppressed: false,
    isNewOccurrence: true,
    isRecovery: false,
    notificationEventId: t.eventId,
    severity: 'warning',
    channels,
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

  /** A db whose is_demo lookup (the only select that names `isDemo`) is replaced. */
  function dbWithTenantLookup(lookup: () => unknown) {
    return new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'select') {
          return (fields?: Record<string, unknown>) =>
            fields && 'isDemo' in fields
              ? { from: lookup }
              : (target as never as { select: (f?: unknown) => unknown }).select(fields);
        }
        return Reflect.get(target, prop, receiver);
      },
    });
  }

  beforeAll(async () => {
    db = await getPostgresTestDb();
  });
  afterAll(async () => {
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
    expect(rows.filter((r) => r.channel === 'in_app' && r.status === 'delivered')).toHaveLength(3);
    expect(outcomes.filter((o) => o.channel !== 'in_app').every((o) => o.status === 'failed')).toBe(
      true
    );
  });

  it('demo tenant: e-mail goes only to the allowlist address, and the provider gets the canonical value', async () => {
    const demo = await seed('demomail', true);
    const queue = new RecordingQueueProvider();
    // Employee 2's stored address differs in case from the canonical allowlist value.
    const canonical = demo.emails[1].toLowerCase();
    await db
      .update(schema.employees)
      .set({ email: demo.emails[1].toUpperCase().replace('@EXAMPLE.TEST', '@Example.Test') })
      .where(
        and(
          eq(schema.employees.tenantId, demo.tenantId),
          eq(schema.employees.email, demo.emails[1])
        )
      );
    await new NotificationDispatchService(db as never, queue, canonical).dispatch(
      event(demo),
      evaluation(demo)
    );

    expect(queue.jobs.filter((j) => j.channel === 'push' || j.channel === 'webhook')).toEqual([]);
    const mails = queue.jobs.filter((j) => j.channel === 'email');
    expect(mails).toHaveLength(1);
    expect((mails[0] as { to: string }).to).toBe(canonical);
    const blocked = (await rowsFor(demo)).filter(
      (r) => r.channel === 'email' && r.status === 'failed'
    );
    expect(blocked).toHaveLength(2);
  });

  it('demo tenant: an address that only matches after trimming or case-folding Unicode is blocked', async () => {
    const real = 'kitchen-demo@example.test';
    const demo = await seed('demotrick', true, [
      `${real}\n`,
      `${real}\r\n`,
      real.replace('k', 'K'),
    ]);
    const queue = new RecordingQueueProvider();
    await new NotificationDispatchService(db as never, queue, real).dispatch(
      event(demo),
      evaluation(demo, ['email'])
    );
    expect(queue.jobs).toEqual([]);
    const rows = await rowsFor(demo);
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.status === 'failed')).toBe(true);
  });

  it('demo tenant: with no allowlist configured no e-mail is sent', async () => {
    const demo = await seed('demonolist', true);
    const queue = new RecordingQueueProvider();
    await new NotificationDispatchService(db as never, queue, null).dispatch(
      event(demo),
      evaluation(demo, ['email'])
    );
    expect(queue.jobs).toEqual([]);
  });

  it.each([
    ['tenant row missing', () => ({ where: () => ({ limit: async () => [] }) })],
    [
      'lookup throws',
      () => {
        throw new Error('db down');
      },
    ],
  ])(
    'unknown tenant state (%s): external channels blocked, in-app still delivered',
    async (_n, lookup) => {
      const live = await seed(`unknown-${_n.replace(/\W/g, '')}`, false);
      const queue = new RecordingQueueProvider();
      // An allowlist is set on purpose: an unknown state has no e-mail exception.
      await new NotificationDispatchService(
        dbWithTenantLookup(lookup) as never,
        queue,
        live.emails[0].toLowerCase()
      ).dispatch(event(live), evaluation(live));

      expect(queue.jobs).toEqual([]);
      const rows = await rowsFor(live);
      expect(rows.filter((r) => r.channel === 'in_app' && r.status === 'delivered')).toHaveLength(
        3
      );
      const external = rows.filter((r) => r.channel !== 'in_app');
      expect(external).toHaveLength(7);
      for (const r of external) {
        expect(r.status).toBe('failed');
        expect(r.error).toMatch(/could not be determined/);
      }
    }
  );

  it('in-app only: the is_demo lookup is not performed, so its failure cannot hide notifications', async () => {
    const live = await seed('inappfail', false);
    const queue = new RecordingQueueProvider();
    let lookups = 0;
    const outcomes = await new NotificationDispatchService(
      dbWithTenantLookup(() => {
        lookups += 1;
        throw new Error('db down');
      }) as never,
      queue
    ).dispatch(event(live), evaluation(live, ['in_app']));
    expect(lookups).toBe(0);
    expect(outcomes).toHaveLength(3);
    expect(outcomes.every((o) => o.status === 'delivered')).toBe(true);
  });
});
