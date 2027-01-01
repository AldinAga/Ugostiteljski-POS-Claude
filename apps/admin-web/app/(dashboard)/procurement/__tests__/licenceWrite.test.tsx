import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import {
  WRITE_STATES,
  applyLicenceState,
  resetLicenceState,
  isOff,
} from '@/lib/__tests__/licenceStates';

const idle = { data: undefined };
const mutation = { mutateAsync: vi.fn(), isPending: false };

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
  useCreatePurchaseOrder: () => mutation,
  useSubmitPurchaseOrder: () => mutation,
  useReceivePurchaseOrder: () => mutation,
  useCancelPurchaseOrder: () => mutation,
  useCreateStockCount: () => mutation,
}));

import ProcurementPage from '../page';

afterEach(() => {
  cleanup();
  resetLicenceState();
});

describe('procurement: order form per licence state', () => {
  it.each(WRITE_STATES)('$name', ({ status, text }) => {
    applyLicenceState(status);
    render(<ProcurementPage />);
    const create = screen.getByRole('button', { name: 'Kreiraj nacrt' });
    const date = screen.getByLabelText('Očekivana isporuka');
    if (text) {
      expect(isOff(create)).toBe(true);
      expect(isOff(date)).toBe(true);
      expect(screen.getByTestId('write-lock-notice').textContent).toMatch(text);
    } else {
      expect(isOff(create)).toBe(false);
      expect(isOff(date)).toBe(false);
      expect(screen.queryByTestId('write-lock-notice')).toBeNull();
    }
  });
});
