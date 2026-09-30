import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import {
  useDailySalesReport,
  usePaymentsByMethodReport,
  useCashSessionsReport,
  useKdsPerformanceReport,
  useAnalyticsEmployees,
  useAnalyticsKdsStations,
  buildAnalyticsQuery,
  buildAnalyticsExportUrl,
} from '../useApi';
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

describe('usePaymentsByMethodReport', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('fetches /analytics/payments/by-method with the range and unwraps the envelope', async () => {
    const envelope = {
      locationId: 'loc-1',
      from: '2026-08-01',
      to: '2026-08-07',
      rows: [
        { methodType: 'cash', paymentCount: 2, amountMinor: 3000 },
        { methodType: 'card', paymentCount: 1, amountMinor: 1000 },
      ],
    };
    (apiClient.get as ReturnType<typeof vi.fn>).mockResolvedValue(envelope);

    const { result } = renderHook(
      () =>
        usePaymentsByMethodReport('tenant-1', {
          locationId: 'loc-1',
          from: '2026-08-01',
          to: '2026-08-07',
        }),
      { wrapper }
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(apiClient.get).toHaveBeenCalledWith(
      '/analytics/payments/by-method?locationId=loc-1&from=2026-08-01&to=2026-08-07'
    );
    expect(result.current.data?.rows).toHaveLength(2);
  });

  it('does not fetch without a location (required by the cloud-api contract)', () => {
    renderHook(
      () =>
        usePaymentsByMethodReport('tenant-1', {
          locationId: '',
          from: '2026-08-01',
          to: '2026-08-07',
        }),
      { wrapper }
    );
    expect(apiClient.get).not.toHaveBeenCalled();
  });
});

describe('useCashSessionsReport', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('uključuje employeeId u query string kada je prosleđen', async () => {
    const envelope = { locationId: 'loc-1', from: '2026-08-01', to: '2026-08-07', rows: [] };
    (apiClient.get as ReturnType<typeof vi.fn>).mockResolvedValue(envelope);

    const { result } = renderHook(
      () =>
        useCashSessionsReport('tenant-1', {
          locationId: 'loc-1',
          from: '2026-08-01',
          to: '2026-08-07',
          employeeId: 'emp-1',
        }),
      { wrapper }
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(apiClient.get).toHaveBeenCalledWith(
      '/analytics/cash/sessions?locationId=loc-1&from=2026-08-01&to=2026-08-07&employeeId=emp-1'
    );
  });

  it('ne šalje zahtev dok to nedostaje (obavezan opseg za ovaj izveštaj)', () => {
    renderHook(
      () => useCashSessionsReport('tenant-1', { locationId: 'loc-1', from: '2026-08-01', to: '' }),
      { wrapper }
    );
    expect(apiClient.get).not.toHaveBeenCalled();
  });
});

describe('useKdsPerformanceReport', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('uključuje stationId u query string kada je prosleđen', async () => {
    const envelope = { locationId: 'loc-1', from: '2026-08-01', to: '2026-08-07', rows: [] };
    (apiClient.get as ReturnType<typeof vi.fn>).mockResolvedValue(envelope);

    const { result } = renderHook(
      () =>
        useKdsPerformanceReport('tenant-1', {
          locationId: 'loc-1',
          from: '2026-08-01',
          to: '2026-08-07',
          stationId: 'st-1',
        }),
      { wrapper }
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(apiClient.get).toHaveBeenCalledWith(
      '/analytics/kds/performance?locationId=loc-1&from=2026-08-01&to=2026-08-07&stationId=st-1'
    );
  });
});

describe('useAnalyticsEmployees / useAnalyticsKdsStations (filter-option endpoints)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('poziva /analytics/filters/employees bez lokacijskog filtera', async () => {
    (apiClient.get as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 'e1', name: 'Ana', isActive: true },
    ]);
    const { result } = renderHook(() => useAnalyticsEmployees('tenant-1'), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(apiClient.get).toHaveBeenCalledWith('/analytics/filters/employees');
  });

  it('poziva /analytics/filters/kds-stations sa locationId query paramom', async () => {
    (apiClient.get as ReturnType<typeof vi.fn>).mockResolvedValue([{ id: 's1', name: 'Roštilj' }]);
    const { result } = renderHook(() => useAnalyticsKdsStations('tenant-1', 'loc-1'), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(apiClient.get).toHaveBeenCalledWith('/analytics/filters/kds-stations?locationId=loc-1');
  });

  it('ne šalje zahtev za stanice dok locationId nedostaje', () => {
    renderHook(() => useAnalyticsKdsStations('tenant-1', ''), { wrapper });
    expect(apiClient.get).not.toHaveBeenCalled();
  });
});

describe('buildAnalyticsExportUrl — nova cash/KDS izvoz polja', () => {
  it('uključuje employeeId/stationId u export URL kada su prosleđeni', () => {
    const url = buildAnalyticsExportUrl('http://localhost:3000/api/v1', 'cash-sessions', {
      locationId: 'loc-1',
      from: '2026-08-01',
      to: '2026-08-07',
      employeeId: 'emp-1',
    });
    expect(url).toBe(
      'http://localhost:3000/api/v1/analytics/export/csv?report=cash-sessions&locationId=loc-1&from=2026-08-01&to=2026-08-07&employeeId=emp-1'
    );
  });
});
