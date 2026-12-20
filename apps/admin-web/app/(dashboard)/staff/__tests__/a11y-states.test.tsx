/** @author Ald1n <https://ald1n.com> */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const state = vi.hoisted(() => ({
  employees: { isLoading: false, isError: true, error: new Error('x'), data: [] as unknown[] },
  assigned: { data: [], isLoading: false, isError: false },
}));
const idle = { mutateAsync: vi.fn(), isPending: false };

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (s: (x: unknown) => unknown) => s({ user: { tenantId: 't' } }),
}));
vi.mock('@/components/PermissionGate', () => ({
  usePermission: () => true,
  PermissionRequired: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/hooks', () => ({
  useEmployees: () => state.employees,
  useLocations: () => ({ data: [] }),
  useCreateEmployee: () => idle,
  useUpdateEmployee: () => idle,
  useDeactivateEmployee: () => idle,
  useSetEmployeePin: () => idle,
  useAssignEmployeeRole: () => idle,
  useRevokeEmployeeRole: () => idle,
  useEmployeeRoles: () => state.assigned,
  useRoles: () => ({ data: [{ id: 'r1', name: 'Konobar' }], isLoading: false }),
}));

import StaffPage from '../page';

describe('Zaposleni: stanja', () => {
  it('load error has a dark-theme red', () => {
    render(<StaffPage />);
    expect(screen.getByRole('alert').className).toContain('dark:text-red-400');
  });

  it('empty list is announced as status and readable on dark', () => {
    state.employees = { isLoading: false, isError: false, error: new Error(), data: [] };
    render(<StaffPage />);
    const empty = screen.getByText(/Nema zaposlenika/);
    expect(empty.getAttribute('role')).toBe('status');
    expect(empty.className).toContain('dark:text-gray-400');
  });

  it('a failed assigned-roles query is an error, not a list of unassigned roles', () => {
    state.employees = {
      isLoading: false,
      isError: false,
      error: new Error(),
      data: [{ id: 'a1', firstName: 'Ana', lastName: 'A', isActive: true }],
    };
    state.assigned = { data: [], isLoading: false, isError: true };
    render(<StaffPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Uloge' }));
    expect(screen.getByRole('alert').textContent).toContain('Nije moguće učitati uloge');
    expect(screen.queryByRole('button', { name: 'Dodeli' })).toBeNull();
  });
});
