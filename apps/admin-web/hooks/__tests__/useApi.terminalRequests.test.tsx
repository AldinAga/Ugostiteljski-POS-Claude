import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import {
  useApproveTerminalRequest,
  useRejectTerminalRequest,
  useTerminalRequests,
} from '../useApi';
import { apiClient } from '@/api/client';

vi.mock('@/api/client', () => ({
  apiClient: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}));

function wrapper({ children }: { children: ReactNode }) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

const get = () => apiClient.get as ReturnType<typeof vi.fn>;
const post = () => apiClient.post as ReturnType<typeof vi.fn>;

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe('terminal request hooks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('asks for the waiting requests of one location', async () => {
    get().mockResolvedValue([]);
    const { result } = renderHook(() => useTerminalRequests('loc-1'), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(apiClient.get).toHaveBeenCalledWith('/devices/terminal-requests?locationId=loc-1');
  });

  // The card is dropped by the refreshed list; if the mutation settled before that list arrived,
  // the card would be clickable again for a moment and a second click would hit a 409.
  it.each([
    ['approve', (h: Hooks) => h.approve.mutateAsync({ id: 'req-1', name: 'Kasa 1' })],
    ['reject', (h: Hooks) => h.reject.mutateAsync('req-1')],
  ])('%s resolves only after the waiting list has been fetched again', async (_, call) => {
    const refreshed = deferred<unknown[]>();
    get()
      .mockResolvedValueOnce([{ id: 'req-1' }])
      .mockReturnValueOnce(refreshed.promise);
    post().mockResolvedValue({ terminalDeviceId: 'term-1' });
    const { result } = renderHook(
      () => ({
        list: useTerminalRequests('loc-1'),
        approve: useApproveTerminalRequest(),
        reject: useRejectTerminalRequest(),
      }),
      { wrapper }
    );
    await waitFor(() => expect(result.current.list.isSuccess).toBe(true));

    let settled = false;
    let pending!: Promise<unknown>;
    act(() => {
      pending = call(result.current).then(() => (settled = true));
    });
    await waitFor(() => expect(apiClient.get).toHaveBeenCalledTimes(2));
    expect(settled).toBe(false);

    await act(async () => {
      refreshed.resolve([]);
      await pending;
    });
    expect(settled).toBe(true);
  });
});

type Hooks = {
  approve: ReturnType<typeof useApproveTerminalRequest>;
  reject: ReturnType<typeof useRejectTerminalRequest>;
};
