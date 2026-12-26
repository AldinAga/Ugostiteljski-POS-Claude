import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { WRITE_STATES, applyLicenceState, resetLicenceState } from '@/lib/__tests__/licenceStates';

// The mutation runs the real pre-flight of api/client.ts (assertWritable) against the lock store.
const create = vi.fn(async () => {
  const { assertWritable } = await import('@/lib/licenceLock');
  assertWritable('/inventory/products');
});
vi.mock('@/hooks', () => ({
  useInventoryProducts: () => ({ data: { data: [] }, isLoading: false, isError: false }),
  useUnitsOfMeasure: () => ({
    data: [{ id: 'u1', name: 'Kilogram', abbreviation: 'kg' }],
    isLoading: false,
    isError: false,
  }),
  useCreateInventoryProduct: () => ({ mutateAsync: create, isPending: false }),
  useUpdateInventoryProduct: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { tenantId: 't' } }),
}));
vi.mock('@/components/PermissionGate', () => ({ usePermission: () => true }));

import ItemsPage from '../page';

afterEach(() => {
  resetLicenceState();
  create.mockClear();
});

describe('items: saving a product per licence state', () => {
  it.each(WRITE_STATES)('$name', async ({ status, text }) => {
    applyLicenceState(status);
    render(<ItemsPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Novi artikal' }));
    fireEvent.change(screen.getByLabelText('Naziv'), { target: { value: 'Brašno' } });
    fireEvent.change(screen.getByLabelText('Jedinica mere'), { target: { value: 'u1' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Kreiraj artikal' }));
    });
    if (text) {
      expect(screen.getByRole('alert').textContent).toMatch(text);
      expect(screen.getByRole('button', { name: 'Kreiraj artikal' })).toBeTruthy();
    } else {
      // GRACE and VALID lock nothing: no refusal, the form closes after the save.
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Kreiraj artikal' })).toBeNull();
    }
  });
});
