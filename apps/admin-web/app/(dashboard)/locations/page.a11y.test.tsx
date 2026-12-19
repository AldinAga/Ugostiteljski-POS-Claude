/** @author Ald1n <https://ald1n.com> */
import { expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

const idle = { mutateAsync: vi.fn(), isPending: false };
vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (s: (x: unknown) => unknown) => s({ user: { tenantId: 't' } }),
}));
vi.mock('@/components/PermissionGate', () => ({ usePermission: () => true }));
vi.mock('@/components/PageHeader', () => ({ PageHeader: () => null }));
vi.mock('@/hooks', () => ({
  useLocations: () => ({
    isLoading: false,
    isError: false,
    data: [
      { id: 'l1', name: 'Centar', code: 'C1', type: 'restaurant', currency: 'RSD', isActive: true },
      { id: 'l2', name: 'Bašta', code: 'B1', type: 'restaurant', currency: 'RSD', isActive: false },
    ],
  }),
  useLegalEntities: () => ({ data: [] }),
  useCreateLocation: () => idle,
  useUpdateLocation: () => idle,
  useDeactivateLocation: () => idle,
}));

import LocationsPage from './page';

it('row actions say which location they act on', () => {
  render(<LocationsPage />);
  expect(screen.getByRole('button', { name: 'Uredi lokaciju Centar' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Deaktiviraj lokaciju Centar' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Aktiviraj lokaciju Bašta' })).toBeTruthy();
});
