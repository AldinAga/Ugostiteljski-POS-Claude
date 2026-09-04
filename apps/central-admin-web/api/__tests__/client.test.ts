import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ApiError } from '@/lib/api-error';

/**
 * `vi.resetModules()` gives each test a fresh module graph, so the `ApiError` class the
 * client throws is a *different* class object from a statically imported one. Pull the
 * class out of the same graph the client under test was loaded from.
 */
async function loadClient() {
  const [{ centralApiClient }, { ApiError }] = await Promise.all([
    import('@/api/client'),
    import('@/lib/api-error'),
  ]);
  return { centralApiClient, ApiError };
}

const ORIGINAL_FLAG = process.env.NEXT_PUBLIC_USE_MOCK_API;

/**
 * Contract of the API client, from the operator's point of view:
 *
 *  - a failure must arrive at the UI with its HTTP status intact, because that status is
 *    the only thing that distinguishes "sign in again" from "retry" from "never";
 *  - a route that does not exist server-side must not be requested at all.
 */
describe('CentralApiClient', () => {
  beforeEach(() => {
    vi.resetModules();
    // Real-API mode: mocks are opt-in now, so simply not setting the flag is enough.
    delete process.env.NEXT_PUBLIC_USE_MOCK_API;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (ORIGINAL_FLAG === undefined) delete process.env.NEXT_PUBLIC_USE_MOCK_API;
    else process.env.NEXT_PUBLIC_USE_MOCK_API = ORIGINAL_FLAG;
  });

  it('preserves the HTTP status on a failed response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        json: async () => ({ message: 'Forbidden' }),
      })
    );

    const { centralApiClient, ApiError } = await loadClient();
    const error = await centralApiClient.listTenants().catch((e) => e);

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(403);
    expect((error as ApiError).endpoint).toMatch(/^\/tenants/);
  });

  it('reports a rejected fetch as a network failure with no status, not as a 500', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));

    const { centralApiClient, ApiError } = await loadClient();
    const error = await centralApiClient.listTenants().catch((e) => e);

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBeNull();
  });

  it('never requests the non-existent support routes against a real API', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const { centralApiClient } = await import('@/api/client');

    await expect(centralApiClient.listSupportTickets()).resolves.toMatchObject({
      data: [],
      total: 0,
    });
    await expect(centralApiClient.listSupportNotes()).resolves.toEqual([]);
    await expect(centralApiClient.listNotifications()).resolves.toMatchObject({
      data: [],
      total: 0,
    });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('serves demo fixtures for those routes only when mock mode is explicitly opted into', async () => {
    process.env.NEXT_PUBLIC_USE_MOCK_API = 'true';
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const { centralApiClient } = await import('@/api/client');
    const tickets = await centralApiClient.listSupportTickets();

    expect(tickets.total).toBeGreaterThan(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('attaches cookie capability, credentials, and the in-memory CSRF value to mutations', async () => {
    const [{ centralApiClient }, sessionAuth] = await Promise.all([
      import('@/api/client'),
      import('@/utils/sessionAuth'),
    ]);
    sessionAuth.acceptSession('central-csrf', {
      id: 'central-1',
      email: 'admin@central.pos',
      displayName: 'Admin',
      role: 'super_admin',
      csrfToken: 'central-csrf',
    });
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
    vi.stubGlobal('fetch', fetchMock);

    await centralApiClient.patch('/tenants/tenant-1/status', { technicalStatus: 'ACTIVE' });

    const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = new Headers(options.headers);
    expect(url).toBe('/api/backend/tenants/tenant-1/status');
    expect(options.credentials).toBe('include');
    expect(headers.get('x-client-cookie-capable')).toBe('1');
    expect(headers.get('x-csrf-token')).toBe('central-csrf');
    expect(headers.has('authorization')).toBe(false);
  });
});
