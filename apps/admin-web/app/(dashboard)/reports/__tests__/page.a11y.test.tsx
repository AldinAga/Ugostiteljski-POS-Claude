/** @author Ald1n <https://ald1n.com> */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const idle = { data: undefined, isLoading: false, isError: false };
const over = vi.hoisted(() => ({
  cash: undefined as unknown,
  margin: undefined as unknown,
  item: undefined as unknown,
}));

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
  useItemSalesReport: () => (over.item ? { ...idle, data: over.item } : idle),
  useEmployeeSalesReport: () => idle,
  useMarginByItemReport: () => (over.margin ? { ...idle, data: over.margin } : idle),
  usePurchasePriceVarianceReport: () => idle,
  useLaborSummaryReport: () => idle,
  useCashSessionsReport: () => (over.cash ? { ...idle, data: over.cash } : idle),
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
    expect(screen.getByRole('button', { name: 'Poslednjih 7 dana' }).className).toContain(
      'min-h-10'
    );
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

  it('inactive tabs do not point aria-controls at a panel that is not rendered', () => {
    render(<ReportsPage />);
    expect(
      screen.getByRole('tab', { name: 'KDS performanse' }).getAttribute('aria-controls')
    ).toBeNull();
    expect(screen.getByRole('tab', { selected: true }).getAttribute('aria-controls')).toMatch(
      /^reports-panel-/
    );
  });

  it('cash tab: an unknown closing count and variance is a dash, never 0,00', () => {
    over.cash = {
      rows: [
        {
          sessionId: 's1',
          status: 'open',
          openedAt: '2026-12-01T08:00:00Z',
          closedAt: null,
          openingFloatMinor: 10000,
          closingCountMinor: null,
          expectedCashMinor: null,
          varianceMinor: null,
        },
      ],
    };
    render(<ReportsPage />);
    fireEvent.click(screen.getByRole('tab', { name: 'Gotovinska rekonsilijacija' }));
    const cells = screen.getAllByRole('row')[1].querySelectorAll('td');
    expect(cells[6].textContent).toBe('— nepoznato');
    expect(cells[7].textContent).toBe('— nepoznato');
    expect(cells[8].textContent).toBe('— nepoznato');
    over.cash = undefined;
  });

  it('margin tab: a negative margin is red, keeps the minus and says gubitak; unknown says nepoznato', () => {
    over.margin = {
      rows: [
        {
          productId: 'p1',
          productName: 'Kafa',
          quantitySold: 2,
          revenueMinor: 1000,
          cogsMinor: 1500,
          marginMinor: -500,
        },
        {
          productId: 'p2',
          productName: 'Čaj',
          quantitySold: 1,
          revenueMinor: 500,
          cogsMinor: null,
          marginMinor: null,
          costUnknownReason: 'no_recipe',
        },
      ],
      coverage: {
        itemsWithKnownCost: 1,
        itemsWithUnknownCost: 1,
        revenueWithKnownCostMinor: 1000,
        totalRevenueMinor: 1500,
      },
    };
    render(<ReportsPage />);
    fireEvent.click(screen.getByRole('tab', { name: 'Margina i nabavna varijansa' }));
    const rows = screen.getAllByRole('row');
    const neg = rows[1].querySelectorAll('td')[4];
    expect(neg.textContent).toBe('-5,00 (gubitak)');
    expect(neg.querySelector('.text-red-700')).not.toBeNull();
    expect(rows[2].querySelectorAll('td')[4].textContent).toBe('— nepoznato');
    over.margin = undefined;
  });

  it('tab Po artiklu: zaglavlje je srpsko „Artikal“, prihod ide kroz isti formatter', () => {
    over.item = {
      rows: [{ productId: 'p1', productName: 'Kafa', quantitySold: 3, revenueMinor: 123450 }],
    };
    render(<ReportsPage />);
    fireEvent.click(screen.getByRole('tab', { name: 'Po artiklu' }));
    expect(screen.getByRole('columnheader', { name: 'Artikal' })).toBeTruthy();
    expect(screen.queryByRole('columnheader', { name: 'Artikl' })).toBeNull();
    expect(screen.getByText('1.234,50')).toBeTruthy();
    over.item = undefined;
  });
});
