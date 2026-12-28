import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import {
  WRITE_STATES,
  applyLicenceState,
  resetLicenceState,
  isOff,
} from '@/lib/__tests__/licenceStates';

const mutate = vi.fn();
vi.mock('@/hooks', () => ({
  useLocations: () => ({ data: [{ id: 'l1', name: 'Lokal' }], isLoading: false, isError: false }),
  useAreas: () => ({ data: [{ id: 'a1', name: 'Bašta' }], isLoading: false, isError: false }),
  useTables: () => ({
    data: [
      {
        id: 't1',
        number: 7,
        name: null,
        capacity: 4,
        status: 'available',
        isActive: true,
        position: { x: 100, y: 100 },
        settings: { shape: 'round' },
      },
    ],
    isLoading: false,
    isError: false,
  }),
  useCreateTable: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useUpdateTable: () => ({ mutate, mutateAsync: vi.fn(), isPending: false }),
  useDeactivateTable: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { tenantId: 't' } }),
}));
vi.mock('@/components/PermissionGate', () => ({ usePermission: () => true }));

import TablesLayoutPage from '../page';

afterEach(() => {
  resetLicenceState();
  mutate.mockClear();
});

describe('tables: editing the floor plan per licence state', () => {
  it.each(WRITE_STATES)('$name', ({ status, text }) => {
    applyLicenceState(status);
    render(<TablesLayoutPage />);
    const add = screen.getByRole('button', { name: '+ Novi sto' });
    const token = screen.getByRole('button', { name: /^Sto 7, 4 mesta/ });
    fireEvent.keyDown(token, { key: 'ArrowRight' });
    if (text) {
      // Locked: nothing is saved, the add button is off and the reason is on screen.
      expect(isOff(add)).toBe(true);
      expect(mutate).not.toHaveBeenCalled();
      expect(token.getAttribute('aria-label')).not.toContain('Strelicama');
      expect(screen.getByTestId('write-lock-notice').textContent).toMatch(text);
      // Reading stays usable: switching the room is not part of the lock.
      expect(isOff(screen.getByRole('button', { name: 'Bašta' }))).toBe(false);
      return;
    }
    expect(isOff(add)).toBe(false);
    expect(mutate).toHaveBeenCalledOnce();
    expect(screen.queryByTestId('write-lock-notice')).toBeNull();
  });

  it('the open table dialog can still be cancelled after the licence lapses', () => {
    render(<TablesLayoutPage />);
    fireEvent.click(screen.getByRole('button', { name: '+ Novi sto' }));
    act(() => applyLicenceState({ state: 'EXPIRED', reason: 'expired' }));
    expect(isOff(screen.getByRole('button', { name: 'Sačuvaj' }))).toBe(true);
    expect(isOff(screen.getByLabelText('Broj stola'))).toBe(true);
    const cancel = screen.getByRole('button', { name: 'Otkaži' });
    expect(isOff(cancel)).toBe(false);
    fireEvent.click(cancel);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
