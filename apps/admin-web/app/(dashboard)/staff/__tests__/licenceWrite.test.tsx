import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import {
  WRITE_STATES,
  applyLicenceState,
  resetLicenceState,
  isOff,
} from '@/lib/__tests__/licenceStates';

const setPin = vi.fn(async () => {
  const { assertWritable } = await import('@/lib/licenceLock');
  assertWritable('/employees/e1/pin');
  return { updated: true };
});

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({ user: { tenantId: 'tenant-1', permissions: ['*'] } }),
}));
vi.mock('@/components/PermissionGate', () => ({
  usePermission: () => false,
  PermissionRequired: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/hooks', () => ({
  useEmployees: () => ({
    isLoading: false,
    isError: false,
    data: [
      {
        id: 'e1',
        firstName: 'Ana',
        lastName: 'Anić',
        employeeCode: 'EMP002',
        email: null,
        phone: null,
        isActive: true,
        locationId: null,
      },
    ],
  }),
  useLocations: () => ({ data: [] }),
  useCreateEmployee: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useUpdateEmployee: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useDeactivateEmployee: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useSetEmployeePin: () => ({ mutateAsync: setPin, isPending: false }),
  useAssignEmployeeRole: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useRevokeEmployeeRole: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useEmployeeRoles: () => ({ data: [], isLoading: false }),
  useRoles: () => ({ data: [], isLoading: false }),
}));

import StaffPage from '../page';

afterEach(() => {
  resetLicenceState();
  setPin.mockClear();
});

describe('staff: setting a PIN per licence state', () => {
  it.each(WRITE_STATES)('$name', async ({ status, text }) => {
    applyLicenceState(status);
    render(<StaffPage />);
    const row = screen.getByRole('row', { name: /Ana/ });
    const pinButton = within(row).getByRole('button', { name: 'Postavi PIN' });
    if (text) {
      // Locked: every change is off and the reason is on screen before any click.
      expect(isOff(pinButton)).toBe(true);
      expect(isOff(within(row).getByRole('button', { name: 'Uredi' }))).toBe(true);
      expect(isOff(within(row).getByRole('button', { name: 'Deaktiviraj' }))).toBe(true);
      expect(isOff(screen.getByRole('button', { name: 'Novi radnik' }))).toBe(true);
      expect(screen.getByTestId('write-lock-notice').textContent).toMatch(text);
      // Reading stays usable: the filter is not part of the lock.
      expect(isOff(screen.getByLabelText('Prikaži samo aktivne'))).toBe(false);
      return;
    }
    fireEvent.click(pinButton);
    fireEvent.change(await screen.findByLabelText('Novi PIN za Ana Anić'), {
      target: { value: '4821' },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Sačuvaj PIN' }));
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('status').textContent).toContain('PIN je postavljen');
    expect(setPin).toHaveBeenCalledOnce();
  });

  it('open forms can still be closed after the licence lapses', async () => {
    render(<StaffPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Novi radnik' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Postavi PIN' })[0]);
    await screen.findByLabelText('Novi PIN za Ana Anić');
    act(() => applyLicenceState({ state: 'EXPIRED', reason: 'expired' }));
    expect(isOff(screen.getByRole('button', { name: 'Sačuvaj PIN' }))).toBe(true);
    expect(isOff(screen.getByLabelText('Novi PIN za Ana Anić'))).toBe(true);
    const cancel = screen.getByRole('button', { name: 'Otkaži' });
    expect(isOff(cancel)).toBe(false);
    fireEvent.click(cancel);
    expect(screen.queryByLabelText('Novi PIN za Ana Anić')).toBeNull();
    const close = screen.getByRole('button', { name: 'Zatvori' });
    expect(isOff(close)).toBe(false);
    fireEvent.click(close);
    expect(screen.queryByRole('form', { name: 'Novi radnik' })).toBeNull();
  });
});
