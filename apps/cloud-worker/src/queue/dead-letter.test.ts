import { UnrecoverableError } from 'bullmq';
import type { Job } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import { moveToDeadLetterQueue, terminalFailureReason } from './index.js';
import type { JobData } from '../types/jobs.js';

/**
 * Regression tests for permanent push failures bypassing the dead letter queue.
 *
 * The DLQ used to be reached only via `attempt >= max_attempts`. That test alone
 * MISSES every permanent failure: NotificationWorker converts a
 * PermanentPushError (an Expo `DeviceNotRegistered`, a malformed token) into
 * BullMQ's UnrecoverableError, which stops retries at attempt 1 of 3 — so
 * `1 >= 3` is false and the job died without ever appearing in the DLQ. The
 * notification_deliveries row was still reconciled to `failed`, so this was
 * observability loss rather than data loss, but "no DLQ entries" read as "no
 * permanently failed pushes", which was untrue.
 *
 * terminalFailureReason() is pure and exported precisely so this is testable
 * without a live Redis — constructing a real BullMQ Worker opens a connection.
 */
describe('terminalFailureReason', () => {
  it('returns null while another attempt is still coming', () => {
    expect(terminalFailureReason(new Error('timeout'), 1, 3)).toBeNull();
    expect(terminalFailureReason(new Error('timeout'), 2, 3)).toBeNull();
  });

  it('returns attempts_exhausted once the last configured attempt has failed', () => {
    expect(terminalFailureReason(new Error('timeout'), 3, 3)).toBe('attempts_exhausted');
  });

  it('returns unrecoverable for an UnrecoverableError thrown at attempt 1 of 3', () => {
    // The whole point: BullMQ schedules no further attempts, so the
    // attempt-count test would have said "not dead yet" and skipped the DLQ.
    expect(terminalFailureReason(new UnrecoverableError('DeviceNotRegistered'), 1, 3)).toBe(
      'unrecoverable'
    );
  });

  it('prefers unrecoverable over attempts_exhausted when both hold', () => {
    expect(terminalFailureReason(new UnrecoverableError('bad token'), 3, 3)).toBe('unrecoverable');
  });

  it('is not fooled by a plain Error whose message mentions unrecoverable', () => {
    expect(terminalFailureReason(new Error('unrecoverable-ish'), 1, 3)).toBeNull();
  });

  it('handles a non-Error throwable', () => {
    expect(terminalFailureReason('boom', 1, 3)).toBeNull();
    expect(terminalFailureReason('boom', 3, 3)).toBe('attempts_exhausted');
  });
});

function fakeJob(): Job<JobData<unknown>> {
  return {
    id: 'job-abc',
    queueName: 'notification',
    data: {
      type: 'notification.push',
      payload: { deliveryId: 'del-1' },
      metadata: {
        job_id: 'jid-1',
        correlation_id: 'corr-1',
        max_attempts: 3,
        attempt: 1,
        created_at: '2026-01-01T00:00:00.000Z',
      },
    },
  } as unknown as Job<JobData<unknown>>;
}

describe('moveToDeadLetterQueue', () => {
  it('records a permanently failed job with terminal_reason unrecoverable', async () => {
    const dlq = { add: vi.fn().mockResolvedValue(undefined) };

    await moveToDeadLetterQueue(
      fakeJob(),
      new UnrecoverableError('DeviceNotRegistered'),
      'unrecoverable',
      dlq as any
    );

    expect(dlq.add).toHaveBeenCalledTimes(1);
    const [name, entry] = dlq.add.mock.calls[0];
    expect(name).toBe('dead-letter');
    expect(entry).toMatchObject({
      terminal_reason: 'unrecoverable',
      original_queue: 'notification',
      original_id: 'job-abc',
    });
    expect(entry.error.message).toBe('DeviceNotRegistered');
    expect(entry.original_job.metadata.correlation_id).toBe('corr-1');
  });

  it('distinguishes the two ways of dying, which attempt count alone cannot', async () => {
    const dlq = { add: vi.fn().mockResolvedValue(undefined) };

    await moveToDeadLetterQueue(
      fakeJob(),
      new Error('gateway 503'),
      'attempts_exhausted',
      dlq as any
    );

    expect(dlq.add.mock.calls[0][1]).toMatchObject({ terminal_reason: 'attempts_exhausted' });
  });

  it('swallows a DLQ write failure rather than masking the original job error', async () => {
    const dlq = { add: vi.fn().mockRejectedValue(new Error('redis down')) };

    await expect(
      moveToDeadLetterQueue(fakeJob(), new Error('original'), 'unrecoverable', dlq as any)
    ).resolves.toBeUndefined();
  });
});
