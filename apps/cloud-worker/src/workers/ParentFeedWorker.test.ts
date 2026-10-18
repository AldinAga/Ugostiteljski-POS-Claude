import { describe, expect, it, vi } from 'vitest';
import { ParentFeedWorker } from './ParentFeedWorker.js';
import type { ParentLinkResult } from '../jobs/parent-link.js';
import type { JobMetadata } from '../types/jobs.js';

function metadata(): JobMetadata {
  return {
    job_id: 'job-1',
    attempt: 1,
    max_attempts: 3,
    backoff: { type: 'exponential', delay: 1000 },
    correlation_id: 'corr-1',
    created_at: new Date().toISOString(),
  };
}

const workerWith = (result: ParentLinkResult) => new ParentFeedWorker(vi.fn(async () => result));

describe('ParentFeedWorker', () => {
  it('completes a clean poll and returns the result', async () => {
    const result = { configured: true, processed: 3 };
    await expect(workerWith(result).process({ task: 'feed' }, metadata())).resolves.toEqual(result);
  });

  it('completes when the link is unconfigured (a dev stack has no parent), without failing', async () => {
    const result = { configured: false, reason: 'nije podešeno' };
    await expect(workerWith(result).process({ task: 'feed' }, metadata())).resolves.toEqual(result);
  });

  it('FAILS the job when a feed row is stuck, naming the row and why', async () => {
    const worker = workerWith({
      configured: true,
      processed: 0,
      stuck: { seq: 42, clientId: 'c-9', kind: 'created', attempts: 2, code: 'client_not_found' },
    });
    // cloud-api answers 200 for a stuck row (the state is still useful), so without this the
    // BullMQ job would be recorded as completed every minute while a restaurant waits.
    const err = await worker.process({ task: 'feed' }, metadata()).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/seq=42/);
    expect((err as Error).message).toMatch(/client_not_found/);
    expect((err as Error).message).toMatch(/c-9/);
  });
});
