import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';

const get = vi.fn();
vi.mock('@/api/client', () => ({ apiClient: { get: (...a: unknown[]) => get(...a) } }));
import { useLicenceStatus } from '../useLicenceStatus';
import { assertWritable, setLicenceLocked } from '@/lib/licenceLock';

const wrap = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    {children}
  </QueryClientProvider>
);
afterEach(() => setLicenceLocked(false));

describe('useLicenceStatus feeds the write lock', () => {
  it('EXPIRED locks writes', async () => {
    get.mockResolvedValue({ state: 'EXPIRED' });
    const { result } = renderHook(() => useLicenceStatus(), { wrapper: wrap });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(() => assertWritable('/items')).toThrow(/Licenca je istekla/);
  });
  it('a failed fetch does not lock', async () => {
    get.mockRejectedValue(Object.assign(new Error('boom'), { status: 404 }));
    const { result } = renderHook(() => useLicenceStatus(), { wrapper: wrap });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(() => assertWritable('/items')).not.toThrow();
  });
});
