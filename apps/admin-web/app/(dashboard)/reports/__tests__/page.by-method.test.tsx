import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const idle = { data: undefined, isLoading: false, isError: false };
const paymentsQuery = vi.fn();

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
  usePaymentsByMethodReport: (...args: unknown[]) => paymentsQuery(...args),
}));

import ReportsPage from '../page';
import { apiClient } from '@/api/client';

describe('Reports page — „Po načinu plaćanja“ tab', () => {
  beforeEach(() => {
    paymentsQuery.mockReset();
    paymentsQuery.mockReturnValue({
      ...idle,
      data: {
        locationId: 'loc-1',
        from: '2026-09-23',
        to: '2026-09-29',
        rows: [
          { methodType: 'cash', paymentCount: 12, amountMinor: 123400 },
          { methodType: 'card', paymentCount: 5, amountMinor: 50000 },
        ],
      },
    });
  });

  it('adds the tab and renders Gotovina / Kartica rows with formatted amounts', () => {
    render(<ReportsPage />);
    fireEvent.click(screen.getByRole('tab', { name: 'Po načinu plaćanja' }));

    expect(screen.getAllByText('Gotovina').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Kartica').length).toBeGreaterThan(0);
    expect(screen.getAllByText('1.234,00 din.').length).toBeGreaterThan(0);
    expect(screen.getAllByText('500,00 din.').length).toBeGreaterThan(0);
  });

  it('only enables the query while the tab is open', () => {
    render(<ReportsPage />);
    const enabledOnFirstRender = paymentsQuery.mock.calls.at(-1)?.[2]?.enabled;
    expect(enabledOnFirstRender).toBe(false);

    fireEvent.click(screen.getByRole('tab', { name: 'Po načinu plaćanja' }));
    expect(paymentsQuery.mock.calls.at(-1)?.[2]?.enabled).toBe(true);
  });

  it('shows the error state instead of a table when the request fails', () => {
    paymentsQuery.mockReturnValue({ ...idle, isError: true });
    render(<ReportsPage />);
    fireEvent.click(screen.getByRole('tab', { name: 'Po načinu plaćanja' }));
    expect(screen.getByText('Nije moguće učitati izveštaj.')).toBeTruthy();
  });

  it('rejects an invalid report filter before starting the CSV request', () => {
    render(<ReportsPage />);
    const input = screen.getByLabelText<HTMLInputElement>('Od');
    fireEvent.change(input, { target: { value: '31.02.2026.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Izvezi CSV: Dnevna prodaja' }));

    expect(apiClient.getBlob).not.toHaveBeenCalled();
    expect(input.validationMessage).toMatch(/^Unesite datum kao \d{2}\.\d{2}\.\d{4}\.$/);
    expect(input.getAttribute('aria-invalid')).toBe('true');
  });
});
