import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../client';
import { acceptSession, clearSessionMemory } from '@/utils/sessionAuth';

const session = {
  id: 'emp-1',
  firstName: 'Ana',
  lastName: 'Anić',
  email: 'ana@pos.local',
  tenantId: 'tenant-1',
  permissions: [],
  csrfToken: 'csrf-1',
};

describe('admin ApiClient session headers', () => {
  beforeEach(() => {
    clearSessionMemory();
    acceptSession('csrf-1', session);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('uses the same-origin proxy, cookies, capability marker, and CSRF on mutations', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
    vi.stubGlobal('fetch', fetchMock);

    await apiClient.patch('/settings', { enabled: true });

    const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = new Headers(options.headers);
    expect(url).toBe('/api/backend/settings');
    expect(options.credentials).toBe('include');
    expect(headers.get('x-client-cookie-capable')).toBe('1');
    expect(headers.get('x-csrf-token')).toBe('csrf-1');
    expect(headers.has('authorization')).toBe(false);
  });
});
