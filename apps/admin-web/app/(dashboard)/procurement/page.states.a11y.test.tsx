/** @author Ald1n <https://ald1n.com> */
import { render, screen, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import ProcurementPage from './page';

const state = vi.hoisted(() => ({
  orders: { isLoading: false, isError: false, data: [] as unknown[] },
}));
const idle = { data: undefined };
vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (select: (s: unknown) => unknown) => select({ user: { tenantId: 'tenant' } }),
}));
vi.mock('@/components/PermissionGate', () => ({ usePermission: () => true }));
vi.mock('@/hooks', () => ({
  usePurchaseOrders: () => state.orders,
  useSuppliers: () => idle,
  useWarehouses: () => idle,
  useInventoryProducts: () => idle,
  useStockReceipts: () => idle,
  useStockCounts: () => idle,
  useReorderReport: () => idle,
  useCreatePurchaseOrder: () => ({ mutateAsync: vi.fn() }),
  useSubmitPurchaseOrder: () => idle,
  useReceivePurchaseOrder: () => idle,
  useCancelPurchaseOrder: () => idle,
  useCreateStockCount: () => idle,
}));

beforeEach(() => {
  state.orders = { isLoading: false, isError: false, data: [] };
});

it('a failed orders query is an alert, not "Nema narudžbenica."', () => {
  state.orders = { isLoading: false, isError: true, data: [] };
  render(<ProcurementPage />);
  expect(screen.getByRole('alert').textContent).toContain('Nije moguće učitati narudžbenice');
  expect(screen.queryByText('Nema narudžbenica.')).toBeNull();
});

it('empty and loading orders are announced as status with a dark variant', () => {
  render(<ProcurementPage />);
  const empty = screen.getByText('Nema narudžbenica.');
  expect(empty.getAttribute('role')).toBe('status');
  expect(empty.className).toContain('dark:text-gray-400');
});

it('orders table has caption, column scopes, a named actions column, scroll wrapper and focus rings', () => {
  state.orders = {
    isLoading: false,
    isError: false,
    data: [{ id: 'o1', orderNumber: 7, status: 'draft', totalMinor: 100, supplier: null }],
  };
  render(<ProcurementPage />);
  const table = screen.getByRole('table', { name: 'Narudžbenice' });
  expect(table.parentElement!.className).toContain('overflow-x-auto');
  expect(screen.getAllByRole('columnheader').map((h) => h.getAttribute('scope'))).toEqual(
    Array(5).fill('col')
  );
  expect(screen.getByRole('columnheader', { name: 'Akcije' })).toBeTruthy();
  const row = screen.getByRole('row', { name: /#7/ });
  for (const button of within(row).getAllByRole('button')) {
    expect(button.className).toContain('focus-visible:ring-2');
    expect(button.className).toContain('min-h-10');
  }
  expect(within(row).getByRole('button', { name: /Otkaži/ }).className).toContain(
    'dark:text-red-400'
  );
});

it('tabs are a named group and the status filter has a 40px target', () => {
  render(<ProcurementPage />);
  expect(screen.getByRole('group', { name: 'Odeljci nabave' })).toBeTruthy();
  expect(screen.getByLabelText('Filter po statusu').className).toContain('min-h-10');
});
