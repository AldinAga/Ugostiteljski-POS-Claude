import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useLicenceStatus } from '../useLicenceStatus';
import { getLicenceLockLevel, setLicenceLockLevel } from '@/lib/licenceLock';

const wrap = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    {children}
  </QueryClientProvider>
);

afterEach(() => {
  setLicenceLockLevel('none');
  vi.unstubAllGlobals();
});

const levelFor = async (body: Record<string, unknown>) => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body })
  );
  const r = renderHook(() => useLicenceStatus(), { wrapper: wrap });
  await waitFor(() => expect(r.result.current.isSuccess).toBe(true));
  return getLicenceLockLevel();
};

describe('status to lock level', () => {
  it.each([
    [{ state: 'EXPIRED', reason: 'expired' }, 'writes'],
    [{ state: 'EXPIRED', reason: 'suspended' }, 'full'],
    [{ state: 'EXPIRED', reason: 'revoked' }, 'full'],
    [{ state: 'EXPIRED', reason: 'cancelled' }, 'full'],
    [{ state: 'EXPIRED', reason: 'unknown' }, 'full'],
    [{ state: 'EXPIRED', reason: 'new_value' }, 'full'],
    [{ state: 'EXPIRED', reason: null }, 'full'],
    [{ state: 'EXPIRED' }, 'full'],
    [{ state: 'VALID', reason: null }, 'none'],
    [{ state: 'GRACE', reason: null }, 'none'],
    [{ state: 'NONE', reason: null }, 'none'],
  ] as const)('%j -> %s', async (body, level) => {
    setLicenceLockLevel('full');
    expect(await levelFor(body)).toBe(level);
  });
});
