/** @author Ald1n <https://ald1n.com> */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import ProcurementPage from './page';

const createOrder = vi.fn();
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
  useCreatePurchaseOrder: () => ({ mutateAsync: createOrder }),
  useSubmitPurchaseOrder: () => idle,
  useReceivePurchaseOrder: () => idle,
  useCancelPurchaseOrder: () => idle,
  useCreateStockCount: () => idle,
}));

beforeEach(() => {
  createOrder.mockReset();
});

function renderOrderForm() {
  render(<ProcurementPage />);
  fireEvent.change(screen.getByRole('option', { name: 'Brašno' }).closest('select')!, {
    target: { value: 'product' },
  });
  return {
    date: screen.getByLabelText<HTMLInputElement>('Očekivana isporuka'),
    submit: screen.getByRole('button', { name: 'Kreiraj nacrt' }),
  };
}

it('blocks the order form and retains an invalid date even before blur', () => {
  const { date, submit } = renderOrderForm();
  fireEvent.change(date, { target: { value: '31.02.2026.' } });
  fireEvent.click(submit);
  expect(createOrder).not.toHaveBeenCalled();
  expect(date.value).toBe('31.02.2026.');
  expect(screen.getByRole('alert').textContent).toMatch(
    /^Unesite datum kao \d{2}\.\d{2}\.\d{4}\.$/
  );
});

it('submits the order with no delivery date after the optional field is cleared', async () => {
  const { date, submit } = renderOrderForm();
  fireEvent.change(date, { target: { value: '13.11.2026.' } });
  fireEvent.change(date, { target: { value: '31.02.2026.' } });
  fireEvent.change(date, { target: { value: '' } });
  fireEvent.click(submit);
  await waitFor(() =>
    expect(createOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedDeliveryDate: undefined,
      })
    )
  );
});
