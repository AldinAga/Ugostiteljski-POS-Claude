import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useClaimGateway } from '../useApi';
import { apiClient } from '@/api/client';

vi.mock('@/api/client', () => ({
  apiClient: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}));

function wrapper({ children }: { children: ReactNode }) {
  const queryClient = new QueryClient();
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

describe('useClaimGateway', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('posts the code and location to the gateway-claims route and returns the answer', async () => {
    const answer = { hostname: 'pos-gw-7', lanUrls: ['http://192.168.1.50:3100'] };
    (apiClient.post as ReturnType<typeof vi.fn>).mockResolvedValue(answer);
    const { result } = renderHook(() => useClaimGateway(), { wrapper });
    let returned: unknown;
    await act(async () => {
      returned = await result.current.mutateAsync({ code: 'ABCDEFGH', locationId: 'loc-1' });
    });
    expect(apiClient.post).toHaveBeenCalledWith('/devices/gateway-claims', {
      code: 'ABCDEFGH',
      locationId: 'loc-1',
    });
    expect(returned).toEqual(answer);
  });
});
