import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Wiring of the four recurring jobs in buildWorkerRegistry(). schedules.test.ts proves what
 * registerSchedule() does; this proves buildWorkerRegistry() calls it with the right queue, id,
 * pattern, job name and retention for each job, and that a failed registration stops startup.
 * Everything below the registry is mocked, so no Redis or database is touched.
 */

const registerSchedule = vi.hoisted(() => vi.fn());
const events = vi.hoisted(() => [] as string[]);
const workerCalls = vi.hoisted(
  () => [] as Array<{ queue: string; schedulerIds?: ReadonlySet<string> }>
);

vi.mock('../queue/schedules.js', () => ({ registerSchedule }));
vi.mock('../queue/index.js', () => ({
  createQueue: (name: string) => ({ name, close: vi.fn() }),
  createWorker: (queue: string, _processor: unknown, options?: { schedulerIds?: Set<string> }) => {
    workerCalls.push({ queue, schedulerIds: options?.schedulerIds });
    return {
      close: vi.fn(),
      run: vi.fn(async () => {
        events.push(`run:${queue}`);
      }),
    };
  },
  getDeadLetterQueue: () => ({ name: 'dead-letter', close: vi.fn() }),
  createJobMetadata: () => ({ job_id: 'meta' }),
}));
vi.mock('../config/index.js', () => ({
  QUEUE_NAMES: {
    OUTBOX_PUBLISHER: 'q-outbox',
    SYNC: 'q-sync',
    PARENT_FEED: 'q-parent-feed',
    NOTIFICATION: 'q-notification',
    NOTIFICATION_RECEIPTS: 'q-receipts',
    ANALYTICS: 'q-analytics',
    CRASH_REPORT_PRUNE: 'q-crash-prune',
    DAILY_SUMMARY: 'q-daily-summary',
  },
  JOB_TYPES: {
    CRASH_REPORT_PRUNE: 'crash-report:prune',
    DAILY_SUMMARY: 'owner:daily-summary',
    PARENT_FEED_POLL: 'parent-link:feed',
    PARENT_LICENCE_SWEEP: 'parent-link:licence-sweep',
  },
}));
vi.mock('../config/logger.js', () => ({ logger: { error: vi.fn(), info: vi.fn() } }));
vi.mock('../db/index.js', () => ({ closeDb: vi.fn() }));
vi.mock('../notifications/index.js', () => ({ BullMqReceiptScheduler: class {} }));
vi.mock('./OutboxPublisherWorker.js', () => ({ OutboxPublisherWorker: class {} }));
vi.mock('./SyncWorker.js', () => ({ SyncWorker: class {} }));
vi.mock('./ParentFeedWorker.js', () => ({ ParentFeedWorker: class {} }));
vi.mock('./NotificationWorker.js', () => ({ NotificationWorker: class {} }));
vi.mock('./NotificationReceiptWorker.js', () => ({ NotificationReceiptWorker: class {} }));
vi.mock('./AnalyticsWorker.js', () => ({ AnalyticsWorker: class {} }));
vi.mock('./CrashReportPruneWorker.js', () => ({ CrashReportPruneWorker: class {} }));
vi.mock('./DailySummaryWorker.js', () => ({ DailySummaryWorker: class {} }));

import { buildWorkerRegistry } from './index.js';

type Call = [{ name: string }, { id: string; pattern: string; name: string; opts?: unknown }];

beforeEach(() => {
  registerSchedule.mockReset();
  registerSchedule.mockImplementation(async (queue: { name: string }, spec: { id: string }) => {
    events.push(`register:${queue.name}:${spec.id}`);
  });
  events.length = 0;
  workerCalls.length = 0;
});

describe('buildWorkerRegistry schedules', () => {
  it('registers exactly the four recurring jobs, each on its own queue', async () => {
    await buildWorkerRegistry();

    const calls = registerSchedule.mock.calls as Call[];
    const summary = calls.map(([queue, spec]) => ({
      queue: queue.name,
      id: spec.id,
      pattern: spec.pattern,
      name: spec.name,
      opts: spec.opts,
    }));

    expect(summary).toEqual([
      {
        queue: 'q-crash-prune',
        id: 'crash-report-prune-daily',
        pattern: '0 3 * * *',
        name: 'crash-report:prune',
        opts: undefined,
      },
      {
        queue: 'q-daily-summary',
        id: 'owner-daily-summary',
        pattern: '*/15 * * * *',
        name: 'owner:daily-summary',
        opts: undefined,
      },
      {
        queue: 'q-parent-feed',
        id: 'parent-feed-poll',
        pattern: '* * * * *',
        name: 'parent-link:feed',
        opts: { removeOnComplete: true, removeOnFail: 100 },
      },
      {
        queue: 'q-parent-feed',
        id: 'parent-licence-sweep',
        pattern: '0 * * * *',
        name: 'parent-link:licence-sweep',
        opts: { removeOnComplete: true, removeOnFail: 100 },
      },
    ]);
  });

  it('fails startup when a registration fails, so the process crash-loops', async () => {
    registerSchedule.mockRejectedValueOnce(new Error('redis down'));

    await expect(buildWorkerRegistry()).rejects.toThrow('redis down');
  });

  it('gives each scheduled queue a worker that only accepts the ids registered on that queue', async () => {
    await buildWorkerRegistry();

    const registered = new Map<string, Set<string>>();
    for (const [queue, spec] of registerSchedule.mock.calls as Call[]) {
      registered.set(queue.name, (registered.get(queue.name) ?? new Set()).add(spec.id));
    }
    const guarded = new Map(
      workerCalls.filter((w) => w.schedulerIds).map((w) => [w.queue, w.schedulerIds])
    );

    expect(guarded).toEqual(registered);
    // Queues without a schedule keep their plain worker.
    expect(workerCalls.filter((w) => !w.schedulerIds).map((w) => w.queue)).not.toContain(
      'q-parent-feed'
    );
  });

  it('starts the guarded workers only after every schedule is registered', async () => {
    await buildWorkerRegistry();

    const lastRegister = events.map((e) => e.startsWith('register:')).lastIndexOf(true);
    const firstRun = events.findIndex((e) => e.startsWith('run:'));
    expect(lastRegister).toBeGreaterThanOrEqual(0);
    expect(firstRun).toBeGreaterThan(lastRegister);
    expect(events.filter((e) => e.startsWith('run:')).sort()).toEqual([
      'run:q-crash-prune',
      'run:q-daily-summary',
      'run:q-parent-feed',
    ]);
  });

  it('never starts a guarded worker when a registration failed', async () => {
    registerSchedule.mockRejectedValueOnce(new Error('redis down'));

    await expect(buildWorkerRegistry()).rejects.toThrow('redis down');
    expect(events.some((e) => e.startsWith('run:'))).toBe(false);
  });
});
