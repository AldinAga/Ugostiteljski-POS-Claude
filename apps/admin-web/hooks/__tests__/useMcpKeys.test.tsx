import { describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';

vi.mock('@/api/client', () => ({
  apiClient: { get: vi.fn(), post: vi.fn(), delete: vi.fn() },
}));

import { apiClient } from '@/api/client';
import { useCreateMcpKey } from '../useMcpKeys';

// Built at runtime and low-entropy on purpose: a literal key-shaped string trips the gitleaks scan.
const SECRET = 'mk_' + 'z'.repeat(43);

describe('useCreateMcpKey', () => {
  it('leaves no trace of the key in the mutation cache once the caller reset it', async () => {
    (apiClient.post as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 'k1',
      key: SECRET,
      keyPrefix: 'TESTSECR',
      scope: 'read',
      expiresAt: '2099-01-01T00:00:00Z',
    });
    const qc = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useCreateMcpKey(), { wrapper });

    let created: { key: string } | undefined;
    await act(async () => {
      created = await result.current.mutateAsync({ name: 'x', scope: 'read' });
    });
    expect(created?.key).toBe(SECRET);

    // Same sequence as the page: keep the key in own state, then drop the mutation result.
    act(() => result.current.reset());
    await waitFor(() => expect(qc.getMutationCache().getAll()).toHaveLength(0));
    expect(
      JSON.stringify(
        qc
          .getMutationCache()
          .getAll()
          .map((m) => m.state)
      )
    ).not.toContain(SECRET);
  });
});
