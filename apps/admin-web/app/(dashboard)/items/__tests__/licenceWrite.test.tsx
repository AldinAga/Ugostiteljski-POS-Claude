import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import {
  WRITE_STATES,
  applyLicenceState,
  resetLicenceState,
  isOff,
} from '@/lib/__tests__/licenceStates';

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
    const open = screen.getByRole('button', { name: 'Novi artikal' });
    if (text) {
      // Locked: the button is off and the reason is on screen before any click.
      expect(isOff(open)).toBe(true);
      expect(screen.getByTestId('write-lock-notice').textContent).toMatch(text);
      return;
    }
    fireEvent.click(open);
    fireEvent.change(screen.getByLabelText('Naziv'), { target: { value: 'Brašno' } });
    fireEvent.change(screen.getByLabelText('Jedinica mere'), { target: { value: 'u1' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Kreiraj artikal' }));
    });
    // GRACE and VALID lock nothing: no refusal, the form closes after the save.
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Kreiraj artikal' })).toBeNull();
    expect(screen.queryByTestId('write-lock-notice')).toBeNull();
  });

  it('the open form can still be closed after the licence lapses', () => {
    render(<ItemsPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Novi artikal' }));
    act(() => applyLicenceState({ state: 'EXPIRED', reason: 'expired' }));
    expect(isOff(screen.getByLabelText('Naziv'))).toBe(true);
    const close = screen.getByRole('button', { name: 'Zatvori' });
    expect(isOff(close)).toBe(false);
    fireEvent.click(close);
    expect(screen.queryByLabelText('Naziv')).toBeNull();
  });
});
