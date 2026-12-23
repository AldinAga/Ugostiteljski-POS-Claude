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

  it('keeps the server error code and status on the thrown error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 409,
        json: async () => ({ code: 'invite_used', message: 'Iskorišćena.' }),
      })
    );

    await expect(apiClient.post('/auth/owner-activation', {})).rejects.toMatchObject({
      message: 'Iskorišćena.',
      code: 'invite_used',
      status: 409,
    });
  });

  it.each([
    ['subscription_expired', /Licenca je istekla. Ova radnja nije dostupna/],
    ['no_entitlement', /Licenca je blokirana\. Obratite se podršci/],
  ])('turns a 402 %s into Serbian text and keeps code/status', async (code, text) => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 402,
        json: async () => ({ statusCode: 402, message: 'Payment Required', code }),
      })
    );
    await expect(apiClient.patch('/settings', {})).rejects.toMatchObject({
      message: expect.stringMatching(text),
      code,
      status: 402,
    });
  });

  it('shows the block text for a 402 with an unknown code, not the server text', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 402,
        json: async () => ({ message: 'Drugo', code: 'other' }),
      })
    );
    await expect(apiClient.patch('/settings', {})).rejects.toMatchObject({
      message: 'Licenca je blokirana. Obratite se podršci.',
    });
  });
});
