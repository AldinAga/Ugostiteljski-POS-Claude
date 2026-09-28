import { describe, expect, it, vi } from 'vitest';
import { UnrecoverableError } from 'bullmq';
import { runDailySummary } from './daily-summary.js';

describe('runDailySummary', () => {
  it('fails loudly (unrecoverable) when not configured - never a silent success', async () => {
    const fetchImpl = vi.fn();
    await expect(
      runDailySummary({ apiUrl: '', token: 'x' }, fetchImpl as any)
    ).rejects.toBeInstanceOf(UnrecoverableError);
    await expect(
      runDailySummary({ apiUrl: 'http://cloud-api:3000', token: '' }, fetchImpl as any)
    ).rejects.toBeInstanceOf(UnrecoverableError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('posts to the internal route with the token header and returns the counts', async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ raised: 3, skipped: 0 }), { status: 200 })
    );
    const out = await runDailySummary(
      { apiUrl: 'http://cloud-api:3000', token: 't0k' },
      fetchImpl as any
    );
    expect(out).toEqual({ raised: 3, skipped: 0 });
    expect(fetchImpl).toHaveBeenCalledWith(
      'http://cloud-api:3000/api/v1/internal/jobs/daily-summary',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ 'x-internal-job-token': 't0k' }),
      })
    );
  });

  it('throws (retryable) on a non-2xx answer', async () => {
    const fetchImpl = vi.fn(async () => new Response('nope', { status: 503 }));
    await expect(
      runDailySummary({ apiUrl: 'http://x', token: 't' }, fetchImpl as any)
    ).rejects.toThrow(/503/);
  });
});
