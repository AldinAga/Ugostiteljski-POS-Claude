/** @author Ald1n <https://ald1n.com> */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (s: (x: unknown) => unknown) =>
    s({ user: { tenantId: 't', name: 'Mira' }, permissionsError: null }),
}));
vi.mock('@/components/PermissionGate', () => ({ usePermission: () => true }));
vi.mock('@/components/PageHeader', () => ({ PageHeader: () => null }));
vi.mock('@/components/FirstRunCard', () => ({ default: () => null }));
vi.mock('@/components/charts/Sparkline', () => ({ Sparkline: () => null }));
vi.mock('@/components/charts/BarChart', () => ({ BarChart: () => null }));
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

let sales: ReturnType<typeof q>;
let items: ReturnType<typeof q>;
const q = (over: object) =>
  ({ isLoading: false, isError: false, data: undefined, error: undefined, ...over }) as any;
const locations = [
  { id: 'l1', name: 'Centar', currency: 'RSD', isActive: true },
  { id: 'l2', name: 'Bašta', currency: 'RSD', isActive: true },
];
vi.mock('@/hooks', () => ({
  useLocations: () => q({ data: locations }),
  useEmployees: () => q({ data: [] }),
  useDailySalesReport: () => sales,
  useItemSalesReport: () => items,
}));

import DashboardPage from './page';

function assertDarkReadable(container: HTMLElement) {
  const bare = Array.from(container.querySelectorAll('[class*="text-gray-500"]')).filter(
    (el) => !el.className.includes('dark:text-gray-400')
  );
  expect(bare.map((el) => el.outerHTML.slice(0, 80))).toEqual([]);
}

it('a failed sales report is a red alert readable in dark theme', () => {
  sales = q({ isError: true, error: new Error('server') });
  items = q({});
  const { container } = render(<DashboardPage />);
  expect(screen.getByLabelText('Lokacija').className).toContain('min-h-11');
  expect(screen.getByRole('alert').className).toContain('dark:text-red-400');
  assertDarkReadable(container);
});

it('loading sales is a status line readable in dark theme', () => {
  sales = q({ isLoading: true });
  items = q({});
  const { container } = render(<DashboardPage />);
  expect(
    within(screen.getByLabelText('Prodaja zadnjih 7 dana')).getByRole('status').className
  ).toContain('dark:text-gray-400');
  assertDarkReadable(container);
});

it('empty sales and a failed items report stay readable in dark theme', () => {
  sales = q({ data: { rows: [] } });
  items = q({ isError: true });
  const { container } = render(<DashboardPage />);
  expect(screen.getByText('Nema prodaje u zadnjih 7 dana.')).toBeTruthy();
  expect(screen.getByRole('alert').className).toContain('dark:text-red-400');
  assertDarkReadable(container);
});

it('items loading is a status line readable in dark theme', () => {
  sales = q({ data: { rows: [] } });
  items = q({ isLoading: true });
  const { container } = render(<DashboardPage />);
  expect(screen.getByRole('status').className).toContain('dark:text-gray-400');
  assertDarkReadable(container);
});

it('today revenue shows din. for RSD, never the raw currency code', () => {
  const today = new Date();
  const iso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  sales = q({
    data: { rows: [{ date: iso, grossRevenueMinor: 123450, discountMinor: 0, orderCount: 1 }] },
  });
  items = q({});
  const { container } = render(<DashboardPage />);
  expect(container.textContent).toContain('1.234,50 din.');
  expect(container.textContent).not.toContain('RSD');
});
