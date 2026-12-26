import { describe, expect, it, beforeEach } from 'vitest';
import { vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const flag = vi.hoisted(() => ({ on: false }));
vi.mock('@/lib/cogsFlag', () => ({
  get COGS_ENABLED() {
    return flag.on;
  },
}));

vi.mock('@/hooks/useMarginReport', () => ({
  useCogsReport: () => ({ status: 'loading' }),
}));

const idle = { data: undefined, isLoading: false, isError: false };

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({ user: { tenantId: 'tenant-1', permissions: ['*'] } }),
}));
vi.mock('@/components/PermissionGate', () => ({
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PermissionRequired: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/api/client', () => ({ apiClient: { getBlob: vi.fn() } }));
vi.mock('@/hooks', () => ({
  useLocations: () => ({
    ...idle,
    data: [{ id: 'loc-1', name: 'Centar', currency: 'RSD', timezone: 'Europe/Belgrade' }],
  }),
  useDailySalesReport: () => idle,
  useItemSalesReport: () => idle,
  useEmployeeSalesReport: () => idle,
  useMarginByItemReport: () => idle,
  usePurchasePriceVarianceReport: () => idle,
  useLaborSummaryReport: () => idle,
  useCashSessionsReport: () => idle,
  useCashTrendReport: () => idle,
  useKdsPerformanceReport: () => idle,
  useKdsSlaBreachReport: () => idle,
  useAnalyticsEmployees: () => idle,
  useAnalyticsKdsStations: () => idle,
  buildAnalyticsExportUrl: () => '',
  usePaymentsByMethodReport: () => idle,
}));

import ReportsPage from '../page';

describe('Reports page — "Marža" (COGS) tab behind the flag', () => {
  beforeEach(() => {
    flag.on = false;
  });

  it('is invisible and renders nothing while the flag is off', () => {
    render(<ReportsPage />);
    expect(screen.queryByRole('tab', { name: 'Marža' })).toBeNull();
    expect(document.getElementById('reports-panel-cogs')).toBeNull();
  });

  it('shows the tab with the panel when the flag is on', () => {
    flag.on = true;
    render(<ReportsPage />);
    fireEvent.click(screen.getByRole('tab', { name: 'Marža' }));
    expect(document.getElementById('reports-panel-cogs')).not.toBeNull();
    expect(screen.getByText('Učitavanje…')).toBeTruthy();
  });
});
