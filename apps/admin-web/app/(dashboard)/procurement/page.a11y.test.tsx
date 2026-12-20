/** @author Ald1n <https://ald1n.com> */
import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import ProcurementPage from './page';

const idle = { data: undefined };
vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: { tenantId: 'tenant' } }),
}));
vi.mock('@/components/PermissionGate', () => ({ usePermission: () => true }));
vi.mock('@/hooks', () => ({
  usePurchaseOrders: () => idle,
  useSuppliers: () => idle,
  useWarehouses: () => idle,
  useInventoryProducts: () => ({ data: { data: [{ id: 'product', name: 'Brašno' }] } }),
  useStockReceipts: () => idle,
  useStockCounts: () => idle,
  useReorderReport: () => idle,
  useCreatePurchaseOrder: () => ({ mutateAsync: vi.fn() }),
  useSubmitPurchaseOrder: () => idle,
  useReceivePurchaseOrder: () => idle,
  useCancelPurchaseOrder: () => idle,
  useCreateStockCount: () => idle,
}));

it('every order form control has an accessible name', () => {
  render(<ProcurementPage />);
  for (const name of [
    'Dobavljač',
    'Skladište',
    'Artikal, stavka 1',
    'Količina, stavka 1',
    'Cena po jedinici (minor), stavka 1',
    'Napomena',
    'Filter po statusu',
  ]) {
    expect(screen.getByLabelText(name)).toBeTruthy();
  }
});

it('tabs expose the selected state and have 40px targets', () => {
  render(<ProcurementPage />);
  const tab = screen.getByRole('button', { name: 'Narudžbenice' });
  expect(tab.getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByRole('button', { name: 'Prijemnice' }).getAttribute('aria-pressed')).toBe(
    'false'
  );
  expect(tab.className).toContain('min-h-10');
  expect(screen.getByRole('button', { name: 'Dodaj stavku' }).className).toContain('min-h-10');
});
