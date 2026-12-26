import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useCogsReport } from '../useMarginReport';
import { apiClient } from '@/api/client';

vi.mock('@/api/client', () => ({ apiClient: { get: vi.fn() } }));
vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { tenantId: 't1' } }),
}));

const get = apiClient.get as ReturnType<typeof vi.fn>;
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
);
const params = {
  locationId: 'loc-1',
  from: '2026-01-01',
  to: '2026-01-31',
  groupBy: 'period',
} as const;

const body = {
  groupBy: 'period',
  currency: 'RSD',
  from: '2026-01-01',
  to: '2026-01-31',
  rows: [
    {
      groupKey: '2026-01-02',
      groupLabel: '2026-01-02',
      revenueMinor: '10000',
      revenueWithCostMinor: '10000',
      cogsNetMinor: '4000',
      marginMinor: '6000',
      marginPctBps: 6000,
      costStatus: 'costed',
      estimatedShareBps: 0,
    },
  ],
  coverage: { items: 1, revenueMinor: '10000', byStatus: {} },
  coverageWarning: null,
  refundWriteOffMinor: '0',
  refunded: { items: 2, revenueMinor: '5000' },
};

describe('useCogsReport', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('calls /analytics/cogs-margin with location, range and grouping and returns parsed numbers', async () => {
    get.mockResolvedValue(body);
    const { result } = renderHook(() => useCogsReport(params), { wrapper });
    expect(result.current.status).toBe('loading');
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(get).toHaveBeenCalledWith(
      '/analytics/cogs-margin?locationId=loc-1&from=2026-01-01&to=2026-01-31&groupBy=period'
    );
    const s = result.current;
    if (s.status !== 'ready') throw new Error('not ready');
    expect(s.report.rows[0]).toMatchObject({ revenueMinor: 10000, marginMinor: 6000 });
    expect(s.report.refundWriteOffMinor).toBe(0);
    expect(s.report.refunded).toEqual({ items: 2, revenueMinor: 5000 });
  });

  it('does not fetch before the range is resolved', () => {
    renderHook(() => useCogsReport({ ...params, from: '' }), { wrapper });
    expect(get).not.toHaveBeenCalled();
  });

  it.each([
    [400, /više od jedne valute/],
    [403, /Nemaš dozvolu/],
    [500, /Nije moguće učitati/],
  ])('maps HTTP %i to a Serbian message', async (status, text) => {
    get.mockRejectedValue(Object.assign(new Error('x'), { status }));
    const { result } = renderHook(() => useCogsReport(params), { wrapper });
    await waitFor(() => expect(result.current.status).toBe('error'));
    expect((result.current as { message: string }).message).toMatch(text);
  });

  it('turns a corrupt amount into an error state, not a wrong figure', async () => {
    get.mockResolvedValue({ ...body, rows: [{ ...body.rows[0], revenueMinor: '1.5' }] });
    const { result } = renderHook(() => useCogsReport(params), { wrapper });
    await waitFor(() => expect(result.current.status).toBe('error'));
  });
});
