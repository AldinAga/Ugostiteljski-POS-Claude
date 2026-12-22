import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { http } from '@/lib/__tests__/httpError';

let reorder: { data?: unknown; isLoading: boolean; isError: boolean; error?: unknown };

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: { tenantId: 'tenant' } }),
}));
vi.mock('@/components/PermissionGate', () => ({ usePermission: () => true }));
vi.mock('@/hooks', () => {
  const idle = { data: undefined };
  return {
    usePurchaseOrders: () => idle,
    useSuppliers: () => idle,
    useWarehouses: () => idle,
    useInventoryProducts: () => idle,
    useStockReceipts: () => idle,
    useStockCounts: () => idle,
    useReorderReport: () => reorder,
    useCreatePurchaseOrder: () => idle,
    useSubmitPurchaseOrder: () => idle,
    useReceivePurchaseOrder: () => idle,
    useCancelPurchaseOrder: () => idle,
    useCreateStockCount: () => idle,
  };
});

import ProcurementPage from '../page';

const OWN = 'Nije moguće učitati predloge za naručivanje.';
const EMPTY = /Nema artikala ispod minimalne zalihe/;

function open(error: unknown) {
  reorder = { data: undefined, isLoading: false, isError: true, error };
  render(<ProcurementPage />);
  fireEvent.click(screen.getByRole('button', { name: 'Ponovna nabava' }));
}

describe('reorder suggestions on a failed read', () => {
  beforeEach(() => {
    reorder = { data: undefined, isLoading: false, isError: false };
  });

  it('shows the licence text on 402 subscription_expired', () => {
    open(http(402, 'subscription_expired'));
    expect(screen.getByRole('alert').textContent).toMatch(/Licenca je istekla/);
    expect(screen.getByRole('link', { name: 'Licenca' }).getAttribute('href')).toBe('/pretplata');
    expect(screen.queryByText(OWN)).toBeNull();
    expect(screen.queryByText(EMPTY)).toBeNull();
  });

  it('shows the block text on 402 licence_blocked', () => {
    open(http(402, 'licence_blocked'));
    expect(screen.getByRole('alert').textContent).toMatch(/Licenca je blokirana/);
    expect(screen.getByRole('alert').textContent).not.toMatch(/istekla/);
    expect(screen.queryByText(EMPTY)).toBeNull();
  });

  it.each([
    ['500', http(500)],
    ['an error with no status', new Error('boom')],
  ])('keeps its own text on %s, never the empty state', (_n, err) => {
    open(err);
    expect(screen.getByRole('alert').textContent).toBe(OWN);
    expect(screen.queryByRole('link', { name: 'Licenca' })).toBeNull();
    expect(screen.queryByText(EMPTY)).toBeNull();
  });
});
