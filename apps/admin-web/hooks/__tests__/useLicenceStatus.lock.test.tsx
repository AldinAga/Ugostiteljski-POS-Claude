import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';

import { LOCKED_REFETCH_MS, useLicenceStatus } from '../useLicenceStatus';
import { isLicenceLocked, notifyLicenceRefused, setLicenceLocked } from '@/lib/licenceLock';
import {
  acceptSession,
  clearSessionMemory,
  markSessionUnauthenticated,
  notifyUnauthorized,
} from '@/utils/sessionAuth';

// Real api client, stubbed fetch: the 402 -> lock rule lives in the client.
const fetchMock = vi.fn();
const ok = (state: string) => ({ ok: true, status: 200, json: async () => ({ state }) });
const fail = (status: number, code?: string) => ({
  ok: false,
  status,
  json: async () => ({ code }),
});
const mkClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
const wrapWith =
  (c: QueryClient) =>
  ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={c}>{children}</QueryClientProvider>
  );

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  setLicenceLocked(false);
  fetchMock.mockReset();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const settled = async (r: { result: { current: { isSuccess: boolean; isError: boolean } } }) =>
  waitFor(() => expect(r.result.current.isSuccess || r.result.current.isError).toBe(true), {
    timeout: 6000,
  });
const fetchOnce = async () => {
  const r = renderHook(() => useLicenceStatus(), { wrapper: wrapWith(mkClient()) });
  await settled(r);
  return r;
};

describe('useLicenceStatus feeds the write lock', () => {
  it('EXPIRED locks', async () => {
    fetchMock.mockResolvedValue(ok('EXPIRED'));
    await fetchOnce();
    expect(isLicenceLocked()).toBe(true);
  });
  it.each(['VALID', 'GRACE'])('%s after EXPIRED unlocks', async (state) => {
    setLicenceLocked(true);
    fetchMock.mockResolvedValue(ok(state));
    await fetchOnce();
    expect(isLicenceLocked()).toBe(false);
  });
  it('NONE keeps a full block (a 402 on the next write would otherwise loop with the status)', async () => {
    setLicenceLocked(true);
    fetchMock.mockResolvedValue(ok('NONE'));
    await fetchOnce();
    expect(isLicenceLocked()).toBe(true);
  });
  it.each([403, 404, 500])(
    'a failed fetch (%s) keeps a known lock',
    async (status) => {
      setLicenceLocked(true);
      fetchMock.mockResolvedValue(fail(status));
      await fetchOnce();
      expect(isLicenceLocked()).toBe(true);
    },
    15000
  );
  it.each([403, 404, 500, 401])(
    'a failed fetch (%s) never locks by itself',
    async (status) => {
      fetchMock.mockResolvedValue(fail(status));
      await fetchOnce();
      expect(isLicenceLocked()).toBe(false);
    },
    15000
  );
  it.each(['subscription_expired', 'no_entitlement', 'unknown_code', undefined])(
    'a 402 with code %s locks',
    async (code) => {
      fetchMock.mockResolvedValue(fail(402, code));
      await fetchOnce();
      expect(isLicenceLocked()).toBe(true);
    },
    15000
  );
  it('a refused write refetches the status', async () => {
    fetchMock.mockResolvedValue(ok('EXPIRED'));
    await fetchOnce();
    fetchMock.mockResolvedValue(ok('VALID'));
    notifyLicenceRefused();
    await waitFor(() => expect(isLicenceLocked()).toBe(false));
  });
  it('unmounting one of two instances keeps refusal refetch for the other', async () => {
    const c = mkClient();
    fetchMock.mockResolvedValue(ok('EXPIRED'));
    const a = renderHook(() => useLicenceStatus(), { wrapper: wrapWith(c) });
    const b = renderHook(() => useLicenceStatus(), { wrapper: wrapWith(c) });
    await settled(b);
    a.unmount();
    const calls = fetchMock.mock.calls.length;
    fetchMock.mockResolvedValue(ok('VALID'));
    notifyLicenceRefused();
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(calls));
    await waitFor(() => expect(isLicenceLocked()).toBe(false));
  });
});

describe('renewal is picked up while locked', () => {
  it('polls every minute while locked and stops after unlock', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fetchMock.mockResolvedValue(ok('EXPIRED'));
    const r = renderHook(() => useLicenceStatus(), { wrapper: wrapWith(mkClient()) });
    await settled(r);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockResolvedValue(ok('VALID'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOCKED_REFETCH_MS + 100);
    });
    await waitFor(() => expect(isLicenceLocked()).toBe(false));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOCKED_REFETCH_MS * 3);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it('does not poll when not locked', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fetchMock.mockResolvedValue(ok('VALID'));
    const r = renderHook(() => useLicenceStatus(), { wrapper: wrapWith(mkClient()) });
    await settled(r);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LOCKED_REFETCH_MS * 3);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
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
