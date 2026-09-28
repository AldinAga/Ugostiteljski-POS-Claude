import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/env', async (orig) => ({ ...(await orig<object>()), useMockApi: () => false }));
vi.mock('@/utils/sessionAuth', () => ({
  bootstrapSession: vi.fn().mockResolvedValue(null),
  COOKIE_CAPABLE_HEADER: 'X-Client-Cookie-Capable',
  CSRF_HEADER: 'X-CSRF-Token',
  getCsrfToken: () => 'csrf',
  notifyUnauthorized: vi.fn(),
  PROXIED_API_BASE: '/api/backend',
}));

import { centralApiClient } from '../client';

describe('demo tenant API client', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  it('GETs /demo-tenants', async () => {
    fetchMock.mockResolvedValue(new Response('[]', { status: 200 }));
    await expect(centralApiClient.listDemoTenants()).resolves.toEqual([]);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/backend/demo-tenants');
  });

  it('POSTs /demo-tenants with the name', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ tenantId: 't1' }), { status: 201 }));
    await centralApiClient.createDemoTenant('Kafana Test');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/backend/demo-tenants');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ name: 'Kafana Test' });
  });

  it('POSTs /demo-tenants/:id/reset and DELETEs /demo-tenants/:id', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await centralApiClient.resetDemoTenant('abc');
    await centralApiClient.deleteDemoTenant('abc');
    expect(fetchMock.mock.calls[0][0]).toBe('/api/backend/demo-tenants/abc/reset');
    expect(fetchMock.mock.calls[0][1].method).toBe('POST');
    expect(fetchMock.mock.calls[1][0]).toBe('/api/backend/demo-tenants/abc');
    expect(fetchMock.mock.calls[1][1].method).toBe('DELETE');
  });

  it('surfaces the server 409 message', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ message: 'Samo demo restoran može da se resetuje.' }), {
        status: 409,
      })
    );
    await expect(centralApiClient.resetDemoTenant('real')).rejects.toThrow(
      'Samo demo restoran može da se resetuje.'
    );
  });
});
