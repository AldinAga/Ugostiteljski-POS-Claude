import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useLicenceStatus } from '../useLicenceStatus';
import { setLicenceLockLevel } from '@/lib/licenceLock';

afterEach(() => {
  setLicenceLockLevel('none');
  vi.unstubAllGlobals();
});

const setup = async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ state: 'VALID' }) })
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['orders', 'list'], [{ id: 'o1' }]);
  client.setQueryData(['products'], [{ id: 'p1' }]);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const r = renderHook(() => useLicenceStatus(), { wrapper });
  await waitFor(() => expect(r.result.current.isSuccess).toBe(true));
  return client;
};

describe('full block clears the query cache', () => {
  it('drops every cached answer except the licence status', async () => {
    const client = await setup();
    act(() => setLicenceLockLevel('full'));
    expect(client.getQueryData(['orders', 'list'])).toBeUndefined();
    expect(client.getQueryData(['products'])).toBeUndefined();
    expect(client.getQueriesData({ queryKey: ['licence-status'] }).length).toBe(1);
  });

  it('a real expiry (writes only) keeps the cache, reading still works', async () => {
    const client = await setup();
    act(() => setLicenceLockLevel('writes'));
    expect(client.getQueryData(['orders', 'list'])).toBeDefined();
    expect(client.getQueryData(['products'])).toBeDefined();
  });
});
