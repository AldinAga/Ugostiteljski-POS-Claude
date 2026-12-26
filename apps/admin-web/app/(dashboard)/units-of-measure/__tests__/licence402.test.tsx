import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { http } from '@/lib/__tests__/httpError';

let err: Error = http(402, 'licence_blocked');
vi.mock('@/hooks', () => {
  const mut = () => ({ mutateAsync: vi.fn(), isPending: false });
  return {
    useUnitsOfMeasure: () => ({ data: undefined, isLoading: false, isError: true, error: err }),
    useCreateUnitOfMeasure: mut,
    useUpdateUnitOfMeasure: mut,
    useDeleteUnitOfMeasure: mut,
  };
});
vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { tenantId: 't' } }),
}));
vi.mock('@/components/PermissionGate', () => ({ usePermission: () => true }));

import UnitsOfMeasurePage from '../page';

describe('units of measure on a refused read', () => {
  beforeEach(() => {
    err = http(402, 'licence_blocked');
  });

  it('shows the block message, not "Nema jedinica mere"', () => {
    render(<UnitsOfMeasurePage />);
    expect(screen.getByRole('alert').textContent).toMatch(/Licenca je blokirana/);
    expect(screen.queryByText(/Nema jedinica mere/)).toBeNull();
  });

  it('keeps the generic text for other errors', () => {
    err = http(500);
    render(<UnitsOfMeasurePage />);
    expect(screen.getByRole('alert').textContent).not.toMatch(/Licenca/);
  });
});
