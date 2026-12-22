import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../client';
import { setLicenceLocked } from '@/lib/licenceLock';

afterEach(() => {
  setLicenceLocked(false);
  vi.unstubAllGlobals();
});

describe('apiClient with an expired licence', () => {
  it.each([
    ['post', () => apiClient.post('/items', {})],
    ['put', () => apiClient.put('/items/1', {})],
    ['patch', () => apiClient.patch('/items/1', {})],
    ['delete', () => apiClient.delete('/items/1')],
    ['postFile', () => apiClient.postFile('/items/1/photo', new File(['x'], 'a.png'))],
  ])('%s is refused with subscription_expired and no network call', async (_n, call) => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    setLicenceLocked(true);
    await expect(call()).rejects.toMatchObject({
      code: 'subscription_expired',
      status: 402,
      message: expect.stringMatching(/Licenca je istekla ili je suspendovana/),
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('still reads and still allows logout', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
    vi.stubGlobal('fetch', fetchMock);
    setLicenceLocked(true);
    await apiClient.get('/items');
    await apiClient.post('/auth/logout', undefined);
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('does not block when not locked', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
    vi.stubGlobal('fetch', fetchMock);
    await apiClient.patch('/items/1', {});
    expect(fetchMock).toHaveBeenCalled();
  });
});
