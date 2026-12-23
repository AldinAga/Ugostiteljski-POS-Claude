import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../client';
import { addLicenceRefusedHandler, isLicenceLocked, setLicenceLocked } from '@/lib/licenceLock';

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
      message: expect.stringMatching(/Licenca je istekla. Ova radnja nije dostupna/),
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('still reads', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
    vi.stubGlobal('fetch', fetchMock);
    setLicenceLocked(true);
    await apiClient.get('/items');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not block when not locked', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
    vi.stubGlobal('fetch', fetchMock);
    await apiClient.patch('/items/1', {});
    expect(fetchMock).toHaveBeenCalled();
  });
});

describe('/auth routes', () => {
  it.each(['/auth/login', '/auth/owner-activation', '/auth/logout'])(
    '%s stays allowed',
    async (r) => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
      vi.stubGlobal('fetch', fetchMock);
      setLicenceLocked(true);
      await apiClient.post(r, {});
      expect(fetchMock).toHaveBeenCalled();
    }
  );
  it.each(['/auth/pin-verify', '/auth/change-password', '/auth/anything'])(
    '%s is blocked',
    async (r) => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      setLicenceLocked(true);
      await expect(apiClient.post(r, {})).rejects.toMatchObject({ code: 'subscription_expired' });
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );
});

describe('server 402', () => {
  const stub402 = (code?: string) =>
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 402, json: async () => ({ code }) })
    );
  it.each(['subscription_expired', 'no_entitlement', 'something_new', undefined])(
    'code %s locks, refetches status, and keeps code/status',
    async (code) => {
      const h = vi.fn();
      const off = addLicenceRefusedHandler(h);
      stub402(code);
      await expect(apiClient.patch('/x', {})).rejects.toMatchObject({ status: 402, code });
      expect(isLicenceLocked()).toBe(true);
      expect(h).toHaveBeenCalledTimes(1);
      off();
    }
  );
  it('postFile 402 has code/status, locks and notifies like other calls', async () => {
    const h = vi.fn();
    const off = addLicenceRefusedHandler(h);
    stub402('subscription_expired');
    await expect(apiClient.postFile('/p/1/photo', new File(['x'], 'a.png'))).rejects.toMatchObject({
      status: 402,
      code: 'subscription_expired',
    });
    expect(isLicenceLocked()).toBe(true);
    expect(h).toHaveBeenCalledTimes(1);
    off();
  });
  it('a 500 does not lock', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 500, json: async () => ({}) })
    );
    await expect(apiClient.patch('/x', {})).rejects.toBeTruthy();
    expect(isLicenceLocked()).toBe(false);
  });
});

describe('local refusal', () => {
  it('notifies every registered instance; one unmounting leaves the other', async () => {
    const a = vi.fn();
    const b = vi.fn();
    const offA = addLicenceRefusedHandler(a);
    const offB = addLicenceRefusedHandler(b);
    setLicenceLocked(true);
    await expect(apiClient.patch('/x', {})).rejects.toBeTruthy();
    expect([a.mock.calls.length, b.mock.calls.length]).toEqual([1, 1]);
    offA();
    await expect(apiClient.patch('/x', {})).rejects.toBeTruthy();
    expect([a.mock.calls.length, b.mock.calls.length]).toEqual([1, 2]);
    offB();
  });
});
