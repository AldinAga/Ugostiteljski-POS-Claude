import { describe, expect, it, vi } from 'vitest';
import { runParentLinkTask } from './parent-link.js';

describe('runParentLinkTask', () => {
  it('reports configured:false instead of pretending to sync when the internal link is unset', async () => {
    const fetchImpl = vi.fn();
    const out = await runParentLinkTask({ apiUrl: '', token: 't' }, 'feed', fetchImpl as any);
    expect(out.configured).toBe(false);
    expect(
      (await runParentLinkTask({ apiUrl: 'http://x', token: '' }, 'sweep', fetchImpl as any))
        .configured
    ).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('posts the feed trigger and the sweep trigger to their own internal routes', async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ configured: true, processed: 2 }), { status: 200 })
    );
    const out = await runParentLinkTask(
      { apiUrl: 'http://cloud-api:3000/', token: 't0k' },
      'feed',
      fetchImpl as any
    );
    expect(out).toEqual({ configured: true, processed: 2 });
    expect(fetchImpl).toHaveBeenLastCalledWith(
      'http://cloud-api:3000/api/v1/internal/jobs/parent-feed',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ 'x-internal-job-token': 't0k' }),
      })
    );
    await runParentLinkTask(
      { apiUrl: 'http://cloud-api:3000', token: 't0k' },
      'sweep',
      fetchImpl as any
    );
    expect(fetchImpl).toHaveBeenLastCalledWith(
      'http://cloud-api:3000/api/v1/internal/jobs/parent-licence-sweep',
      expect.anything()
    );
  });

  it('fails the job when a sweep answered 200 but could not check some restaurants', async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ configured: true, refreshed: 4, failed: 1 }), { status: 200 })
    );
    await expect(
      runParentLinkTask({ apiUrl: 'http://x', token: 't' }, 'sweep', fetchImpl as any)
    ).rejects.toThrow(/1 failed/);
    const withStatus = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ configured: true, refreshed: 4, failed: 1, lastStatus: 403 }),
          {
            status: 200,
          }
        )
    );
    await expect(
      runParentLinkTask({ apiUrl: 'http://x', token: 't' }, 'sweep', withStatus as any)
    ).rejects.toThrow(/HTTP 403/);
  });

  it('throws on a non-2xx answer so a parent outage (503) is a failed, retried job', async () => {
    const fetchImpl = vi.fn(async () => new Response('down', { status: 503 }));
    await expect(
      runParentLinkTask({ apiUrl: 'http://x', token: 't' }, 'feed', fetchImpl as any)
    ).rejects.toThrow(/503/);
  });
});
