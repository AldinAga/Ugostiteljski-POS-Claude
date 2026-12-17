/** @author Ald1n <https://ald1n.com> */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';

const EMPLOYEES = [
  {
    id: 'a1',
    firstName: 'Ana',
    lastName: 'Anić',
    employeeCode: 'E2',
    email: null,
    phone: null,
    isActive: true,
    locationId: null,
  },
];
const idle = { mutateAsync: vi.fn(), isPending: false };

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (s: (x: unknown) => unknown) => s({ user: { tenantId: 't' } }),
}));
vi.mock('@/components/PermissionGate', () => ({
  usePermission: () => true,
  PermissionRequired: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/hooks', () => ({
  useEmployees: () => ({ isLoading: false, isError: false, data: EMPLOYEES }),
  useLocations: () => ({ data: [] }),
  useCreateEmployee: () => idle,
  useUpdateEmployee: () => idle,
  useDeactivateEmployee: () => idle,
  useSetEmployeePin: () => idle,
  useAssignEmployeeRole: () => idle,
  useRevokeEmployeeRole: () => idle,
  useEmployeeRoles: () => ({ data: [], isLoading: false }),
  useRoles: () => ({
    data: [{ id: 'r1', name: 'Konobar', isSystem: true }],
    isLoading: false,
  }),
}));

import StaffPage from '../page';

describe('Zaposleni: pristupačnost', () => {
  it('row actions, cancel and filter have 40px touch targets and a visible focus ring', () => {
    render(<StaffPage />);
    const row = screen.getByRole('row', { name: /Ana/ });
    for (const name of ['Uredi', 'Postavi PIN', 'Uloge', 'Deaktiviraj']) {
      const cls = within(row).getByRole('button', { name }).className;
      expect(cls).toContain('min-h-10');
      expect(cls).toContain('focus-visible:ring-2');
    }
    expect(screen.getByLabelText('Prikaži samo aktivne').closest('label')!.className).toContain(
      'min-h-10'
    );
    fireEvent.click(within(row).getByRole('button', { name: 'Postavi PIN' }));
    expect(screen.getByRole('button', { name: 'Otkaži' }).className).toContain('min-h-10');
  });

  it('role panel close and toggle have 40px targets, system hint is not gray-400', () => {
    render(<StaffPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Uloge' }));
    expect(screen.getByRole('button', { name: 'Zatvori uloge' }).className).toContain('min-h-10');
    expect(screen.getByRole('button', { name: 'Dodeli' }).className).toContain('min-h-10');
    const hint = screen.getByText('(sistemska)');
    expect(hint.classList.contains('text-gray-400')).toBe(false);
  });
});
