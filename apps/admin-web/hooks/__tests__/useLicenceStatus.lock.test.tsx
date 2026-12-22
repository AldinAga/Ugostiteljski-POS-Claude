import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';

const get = vi.fn();
vi.mock('@/api/client', () => ({ apiClient: { get: (...a: unknown[]) => get(...a) } }));
import { useLicenceStatus } from '../useLicenceStatus';
import { isLicenceLocked, notifyLicenceRefused, setLicenceLocked } from '@/lib/licenceLock';
import {
  acceptSession,
  clearSessionMemory,
  markSessionUnauthenticated,
  notifyUnauthorized,
} from '@/utils/sessionAuth';

const wrap = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    {children}
  </QueryClientProvider>
);
afterEach(() => {
  setLicenceLocked(false);
  get.mockReset();
});

const fetchOnce = async () => {
  const r = renderHook(() => useLicenceStatus(), { wrapper: wrap });
  await waitFor(() => expect(r.result.current.isSuccess || r.result.current.isError).toBe(true), {
    timeout: 6000,
  });
  return r;
};

describe('useLicenceStatus feeds the write lock', () => {
  it('EXPIRED locks', async () => {
    get.mockResolvedValue({ state: 'EXPIRED' });
    await fetchOnce();
    expect(isLicenceLocked()).toBe(true);
  });
  it.each(['VALID', 'GRACE', 'NONE'])('%s after EXPIRED unlocks', async (state) => {
    setLicenceLocked(true);
    get.mockResolvedValue({ state });
    await fetchOnce();
    expect(isLicenceLocked()).toBe(false);
  });
  it.each([401, 403, 404, 500, 402])(
    'a failed fetch (%s) never locks and clears a stale lock',
    async (status) => {
      get.mockRejectedValue(
        Object.assign(new Error('x'), { status, code: 'subscription_expired' })
      );
      setLicenceLocked(true);
      await fetchOnce();
      expect(isLicenceLocked()).toBe(false);
    },
    15000
  );
  it('a refused write refetches the status', async () => {
    get.mockResolvedValue({ state: 'EXPIRED' });
    await fetchOnce();
    get.mockResolvedValue({ state: 'VALID' });
    notifyLicenceRefused();
    await waitFor(() => expect(isLicenceLocked()).toBe(false));
  });
});

describe('every session end or change clears the lock', () => {
  it.each([
    ['clearSessionMemory', clearSessionMemory],
    ['markSessionUnauthenticated', markSessionUnauthenticated],
    ['notifyUnauthorized', notifyUnauthorized],
    ['acceptSession', () => acceptSession('c')],
  ])('%s', (_n, fn) => {
    setLicenceLocked(true);
    fn();
    expect(isLicenceLocked()).toBe(false);
  });
});
