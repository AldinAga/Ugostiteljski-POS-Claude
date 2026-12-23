import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { http } from '@/lib/__tests__/httpError';

let err: Error = http(402, 'subscription_expired');
vi.mock('@/hooks', () => {
  const mut = () => ({ mutateAsync: vi.fn(), isPending: false });
  return {
    useInventoryProducts: () => ({ data: undefined, isLoading: false, isError: true, error: err }),
    useUnitsOfMeasure: () => ({ data: [], isLoading: false, isError: false }),
    useCreateInventoryProduct: mut,
    useUpdateInventoryProduct: mut,
  };
});
vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { tenantId: 't' } }),
}));
vi.mock('@/components/PermissionGate', () => ({ usePermission: () => true }));

import ItemsPage from '../page';

describe('items on a refused read', () => {
  beforeEach(() => {
    err = http(402, 'subscription_expired');
  });

  it('shows the licence message on 402', () => {
    render(<ItemsPage />);
    expect(screen.getByRole('alert').textContent).toMatch(/Licenca je istekla/);
    expect(screen.getByRole('link', { name: 'Licenca' }).getAttribute('href')).toBe('/pretplata');
  });

  it('keeps the generic text for other errors', () => {
    err = http(500);
    render(<ItemsPage />);
    expect(screen.getByRole('alert').textContent).toMatch(/Nije moguće učitati artikle/);
  });
});
