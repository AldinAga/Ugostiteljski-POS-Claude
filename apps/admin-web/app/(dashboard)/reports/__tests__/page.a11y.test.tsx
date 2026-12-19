/** @author Ald1n <https://ald1n.com> */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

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

describe('Izveštaji: pristupačnost', () => {
  it('export, reset and filter controls have 40px targets', () => {
    render(<ReportsPage />);
    expect(screen.getByRole('button', { name: 'Izvezi CSV: Dnevna prodaja' }).className).toContain(
      'min-h-10'
    );
    expect(screen.getByRole('button', { name: 'Zadnjih 7 dana' }).className).toContain('min-h-10');
    expect(screen.getByLabelText('Lokacija').className).toContain('min-h-10');
  });

  it('cash tab: aria-controls points at the real report panel, not at the filter', () => {
    render(<ReportsPage />);
    fireEvent.click(screen.getByRole('tab', { name: 'Gotovinska rekonsilijacija' }));
    const panel = document.getElementById('reports-panel-cash')!;
    expect(panel.getAttribute('role')).toBe('tabpanel');
    expect(panel.textContent).toContain('Gotovinske sesije (varijansa)');
    expect(screen.getAllByRole('tabpanel')).toHaveLength(1);
    expect(screen.getByLabelText('Zaposleni').className).toContain('min-h-10');
    expect(
      screen.getByRole('button', { name: 'Izvezi CSV: Gotovinske sesije' }).className
    ).toContain('min-h-10');
  });

  it('kds tab: the panel wraps the report and the station filter is 40px', () => {
    render(<ReportsPage />);
    fireEvent.click(screen.getByRole('tab', { name: 'KDS performanse' }));
    const panel = document.getElementById('reports-panel-kds')!;
    expect(panel.getAttribute('role')).toBe('tabpanel');
    expect(panel.textContent).toContain('KDS performanse (item-level ready-latency)');
    expect(screen.getAllByRole('tabpanel')).toHaveLength(1);
    expect(screen.getByLabelText('Stanica').className).toContain('min-h-10');
  });
});
