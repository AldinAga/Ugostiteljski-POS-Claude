import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useDailySalesReport, buildAnalyticsQuery, buildAnalyticsExportUrl } from '../useApi';
import { apiClient } from '@/api/client';

vi.mock('@/api/client', () => ({
  apiClient: { get: vi.fn() },
}));

function wrapper({ children }: { children: ReactNode }) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

describe('buildAnalyticsQuery', () => {
  it('builds a query string from provided params, omitting missing ones', () => {
    expect(buildAnalyticsQuery({ locationId: 'loc-1', from: '2026-08-01', to: '2026-08-07' })).toBe(
      'locationId=loc-1&from=2026-08-01&to=2026-08-07'
    );
    expect(buildAnalyticsQuery({})).toBe('');
  });
});

describe('buildAnalyticsExportUrl', () => {
  it('builds the CSV export URL including the report type', () => {
    const url = buildAnalyticsExportUrl('http://localhost:3000/api/v1', 'by-item', {
      locationId: 'loc-1',
      from: '2026-08-01',
      to: '2026-08-07',
    });
    expect(url).toBe(
      'http://localhost:3000/api/v1/analytics/export/csv?report=by-item&locationId=loc-1&from=2026-08-01&to=2026-08-07'
    );
  });
});

describe('useDailySalesReport', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // cloud-api's AnalyticsController wraps rows in an envelope:
  // { locationId, from, to, rows }, not a bare array.
  it('fetches the daily sales report with locationId/from/to query params and unwraps rows via .rows', async () => {
    const envelope = {
      locationId: 'loc-1',
      from: '2026-08-01',
      to: '2026-08-07',
      rows: [
        {
          businessDate: '2026-08-01',
          orderCount: 3,
          grossRevenueMinor: 1000,
          taxMinor: 100,
          discountMinor: 0,
          tipMinor: 50,
        },
      ],
    };
    (apiClient.get as ReturnType<typeof vi.fn>).mockResolvedValue(envelope);

    const { result } = renderHook(
      () =>
        useDailySalesReport('tenant-1', {
          locationId: 'loc-1',
          from: '2026-08-01',
          to: '2026-08-07',
        }),
      { wrapper }
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(apiClient.get).toHaveBeenCalledWith(
      '/analytics/sales/daily?locationId=loc-1&from=2026-08-01&to=2026-08-07'
    );
    expect(result.current.data).toEqual(envelope);
    expect(result.current.data?.rows).toHaveLength(1);
  });

  it('does not fetch when tenantId is empty', () => {
    renderHook(
      () => useDailySalesReport('', { locationId: 'loc-1', from: '2026-08-01', to: '2026-08-07' }),
      { wrapper }
    );
    expect(apiClient.get).not.toHaveBeenCalled();
  });

  it('does not fetch when locationId is missing (required by the cloud-api contract)', () => {
    renderHook(
      () =>
        useDailySalesReport('tenant-1', { locationId: '', from: '2026-08-01', to: '2026-08-07' }),
      {
        wrapper,
      }
    );
    expect(apiClient.get).not.toHaveBeenCalled();
  });
});
