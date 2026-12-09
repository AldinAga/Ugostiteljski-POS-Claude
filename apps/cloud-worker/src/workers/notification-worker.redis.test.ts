import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import IORedis from 'ioredis';
import { Queue, Worker } from 'bullmq';
import { NotificationWorker, type NotificationPayload } from './NotificationWorker.js';
import {
  FakeDeliveryStore,
  ScriptedEmailProvider,
  silentLogger,
} from '../notifications/test-support.js';
import type { JobData, JobMetadata, JobResult } from '../types/jobs.js';

/**
 * Real-Redis tier for cloud-worker, mirroring apps/cloud-api/test/postgres/'s
 * shape: skip cleanly when Redis is unreachable, but if it is reachable, run
 * for real rather than against mocks.
 *
 * Every other NotificationWorker spec (NotificationWorker.test.ts) mocks
 * BullMQ and never opens a socket. That proves the routing/reconciliation
 * logic, but not the thing this tier exists for: whether a job actually
 * survives a real Redis round trip, whether BullMQ's own attempts/backoff
 * fire the way createWorker() in queue/index.ts assumes, and whether an
 * UnrecoverableError really stops retries at attempt 1 rather than 3 -- none
 * of which a mocked Queue/Worker pair can misrepresent, because a mock does
 * exactly what the test tells it to.
 *
 * Uses a throwaway queue name per test file run (not QUEUE_NAMES.NOTIFICATION)
 * so this tier can run alongside a real worker process without stealing its
 * jobs, and needs no DATABASE_URL: NotificationWorker's `store` is a
 * FakeDeliveryStore here, exactly as the mocked spec already does -- this
 * tier's job is to prove the QUEUE mechanics, not the SQL ones (real-Postgres
 * coverage of notification_deliveries lives in
 * apps/cloud-api/test/postgres/notification-invariants.postgres.spec.ts).
 */

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
const QUEUE_NAME = `test-notification-${process.pid}-${Date.now()}`;

let redisAvailable = false;
let probeConn: IORedis | undefined;

beforeAll(async () => {
  probeConn = new IORedis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
  try {
    await probeConn.connect();
    await probeConn.ping();
    redisAvailable = true;
  } catch {
    redisAvailable = false;
  }
});

afterAll(async () => {
  await probeConn?.quit().catch(() => undefined);
});

function skipUnlessRedis(ctx: { skip: () => void }): boolean {
  if (!redisAvailable) {
    ctx.skip();
    return false;
  }
  return true;
}

function basePayload(overrides: Partial<NotificationPayload> = {}): NotificationPayload {
  return {
    channel: 'email',
    recipient_id: 'emp-1',
    tenant_id: 'tenant-1',
    template_id: 'event-1',
    variables: { title: 'Naslov', body: 'Telo poruke' },
    transport: { to: 'test@example.com', notificationDeliveryId: 'delivery-1' },
    ...overrides,
  };
}

function baseMetadata(
  overrides: Partial<
    Omit<JobMetadata, 'attempt' | 'last_error' | 'started_at' | 'completed_at'>
  > = {}
) {
  return {
    job_id: 'delivery-1',
    max_attempts: 2,
    backoff: { type: 'fixed' as const, delay: 25 },
    correlation_id: 'corr-1',
    created_at: new Date().toISOString(),
    ...overrides,
  };
}

/**
 * Builds a real BullMQ Queue + Worker pair against the live Redis, wired to
 * a NotificationWorker instance with the given (fake) providers/store. Not
 * reusing createQueue()/createWorker() from queue/index.ts on purpose: those
 * import the module-level `redis` singleton and QUEUE_NAMES.NOTIFICATION,
 * which would collide with a real worker process consuming the same queue.
 * This tier needs its own isolated queue/connection per run, not the shared
 * production ones.
 */
function buildHarness(processor: NotificationWorker) {
  const connection = new IORedis(REDIS_URL, { maxRetriesPerRequest: null, lazyConnect: false });
  const queue = new Queue<JobData<NotificationPayload>>(QUEUE_NAME, { connection });
  const worker = new Worker<JobData<NotificationPayload>, JobResult>(
    QUEUE_NAME,
    async (job) => {
      const { payload, metadata } = job.data;
      const attemptMetadata: JobMetadata = { ...metadata, attempt: job.attemptsMade + 1 };
      const result = await processor.process(payload, attemptMetadata);
      return {
        success: true,
        data: result,
        processed_at: new Date().toISOString(),
        duration_ms: 0,
      };
    },
    { connection, concurrency: 1 }
  );
  return { connection, queue, worker };
}

async function closeHarness(h: ReturnType<typeof buildHarness>) {
  await h.worker.close();
  await h.queue.close();
  h.connection.disconnect();
}

/**
 * BullMQ's Worker emits 'failed' on EVERY failed attempt, not only the last
 * one -- a job with attempts:2 that fails once and then succeeds still fires
 * 'failed' after attempt 1, moments before BullMQ schedules attempt 2. And
 * attemptsMade vs opts.attempts cannot tell a mid-flight retry apart from a
 * TRUE final failure either: UnrecoverableError stops retries at attempt 1
 * of 3, so attemptsMade (1) never reaches opts.attempts (3) even though the
 * job is definitely done. The one thing that is unambiguous either way is
 * the job's own state: 'failed' is terminal, 'delayed'/'waiting' means
 * another attempt is still coming.
 */
async function waitForOutcome(
  worker: Worker,
  jobId: string,
  timeoutMs = 5000
): Promise<'completed' | 'failed'> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Timed out waiting for job ${jobId}`)),
      timeoutMs
    );
    worker.on('completed', (job) => {
      if (job.id === jobId) {
        clearTimeout(timer);
        resolve('completed');
      }
    });
    worker.on('failed', (job) => {
      if (job?.id !== jobId) return;
      job
        .getState()
        .then((state) => {
          if (state === 'failed') {
            clearTimeout(timer);
            resolve('failed');
          }
          // else: 'delayed'/'waiting' -- a mid-flight retry, keep waiting.
        })
        .catch(reject);
    });
  });
}

describe('NotificationWorker against real Redis + BullMQ', () => {
  it('sends and reconciles an email job end to end over a real queue', async (ctx) => {
    if (!skipUnlessRedis(ctx)) return;

    const store = new FakeDeliveryStore({
      deliveryId: 'delivery-1',
      tenantId: 'tenant-1',
      employeeId: 'emp-1',
    });
    const emailProvider = new ScriptedEmailProvider(() => ({
      status: 'sent',
      providerMessageId: 'msg-1',
    }));
    const worker = new NotificationWorker({ store, emailProvider, logger: silentLogger });
    const harness = buildHarness(worker);

    try {
      const job = await harness.queue.add(
        'notification:email',
        { type: 'notification:email', payload: basePayload(), metadata: baseMetadata() },
        { jobId: 'happy-path' }
      );

      const outcome = await waitForOutcome(harness.worker, job.id!);
      expect(outcome).toBe('completed');
      expect(emailProvider.sent).toHaveLength(1);
      expect(
        await store.getDeliveryStatus({ deliveryId: 'delivery-1', tenantId: 'tenant-1' })
      ).toBe('sent');
    } finally {
      await closeHarness(harness);
    }
  });

  it('retries a transient failure via real BullMQ backoff, then succeeds', async (ctx) => {
    if (!skipUnlessRedis(ctx)) return;

    const store = new FakeDeliveryStore({
      deliveryId: 'delivery-2',
      tenantId: 'tenant-1',
      employeeId: 'emp-1',
    });
    let calls = 0;
    const emailProvider = new ScriptedEmailProvider(() => {
      calls += 1;
      if (calls === 1) {
        return { status: 'failed', error: 'upstream 503', retryable: true };
      }
      return { status: 'sent', providerMessageId: 'msg-2' };
    });
    const worker = new NotificationWorker({ store, emailProvider, logger: silentLogger });
    const harness = buildHarness(worker);

    try {
      const job = await harness.queue.add(
        'notification:email',
        {
          type: 'notification:email',
          payload: basePayload({
            transport: { to: 'x@example.com', notificationDeliveryId: 'delivery-2' },
          }),
          metadata: baseMetadata(),
        },
        { jobId: 'retry-then-succeed', attempts: 2, backoff: { type: 'fixed', delay: 25 } }
      );

      const outcome = await waitForOutcome(harness.worker, job.id!, 8000);
      expect(outcome).toBe('completed');
      // Proves this actually went through TWO separate BullMQ attempts, not
      // a single call that happened to be scripted with a counter — a mock
      // queue could never distinguish those two shapes from each other.
      expect(calls).toBe(2);
      expect(
        await store.getDeliveryStatus({ deliveryId: 'delivery-2', tenantId: 'tenant-1' })
      ).toBe('sent');
    } finally {
      await closeHarness(harness);
    }
  });

  it('stops at attempt 1 of 3 on a permanent failure, never retrying it', async (ctx) => {
    if (!skipUnlessRedis(ctx)) return;

    const store = new FakeDeliveryStore({
      deliveryId: 'delivery-3',
      tenantId: 'tenant-1',
      employeeId: 'emp-1',
    });
    const emailProvider = new ScriptedEmailProvider(() => ({
      status: 'failed',
      error: 'address rejected',
      retryable: false,
    }));
    const worker = new NotificationWorker({ store, emailProvider, logger: silentLogger });
    const harness = buildHarness(worker);

    try {
      const job = await harness.queue.add(
        'notification:email',
        {
          type: 'notification:email',
          payload: basePayload({
            transport: { to: 'x@example.com', notificationDeliveryId: 'delivery-3' },
          }),
          metadata: baseMetadata(),
        },
        // attempts: 3 -- if the worker retried on a permanent failure this
        // would still be short of exhausting them, so a false pass here
        // could only mean the UnrecoverableError -> single-attempt contract
        // actually held, not that we ran out of retries anyway.
        { jobId: 'permanent-failure', attempts: 3, backoff: { type: 'fixed', delay: 25 } }
      );

      const outcome = await waitForOutcome(harness.worker, job.id!, 8000);
      expect(outcome).toBe('failed');
      expect(emailProvider.sent).toHaveLength(1);
      expect(
        await store.getDeliveryStatus({ deliveryId: 'delivery-3', tenantId: 'tenant-1' })
      ).toBe('failed');
      const finished = await harness.queue.getJob(job.id!);
      expect(finished?.attemptsMade).toBe(1);
    } finally {
      await closeHarness(harness);
    }
  });
});
