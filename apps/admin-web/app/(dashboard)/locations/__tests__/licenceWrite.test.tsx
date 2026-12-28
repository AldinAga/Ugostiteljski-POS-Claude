import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import {
  WRITE_STATES,
  applyLicenceState,
  resetLicenceState,
  isOff,
} from '@/lib/__tests__/licenceStates';

vi.mock('@/hooks', () => ({
  useLocations: () => ({
    data: [
      {
        id: 'l1',
        name: 'Lokal',
        code: 'L1',
        type: 'restaurant',
        currency: 'RSD',
        isActive: true,
        address: {},
      },
    ],
    isLoading: false,
    isError: false,
  }),
  useLegalEntities: () => ({ data: [] }),
  useCreateLocation: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useUpdateLocation: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useDeactivateLocation: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ user: { tenantId: 't' } }),
}));
vi.mock('@/components/PermissionGate', () => ({ usePermission: () => true }));

import LocationsPage from '../page';

afterEach(resetLicenceState);

describe('locations: changing a location per licence state', () => {
  it.each(WRITE_STATES)('$name', ({ status, text }) => {
    applyLicenceState(status);
    render(<LocationsPage />);
    const row = screen.getByRole('row', { name: /Lokal/ });
    const buttons = [
      screen.getByRole('button', { name: 'Nova lokacija' }),
      within(row).getByRole('button', { name: /Uredi lokaciju/ }),
      within(row).getByRole('button', { name: /Deaktiviraj lokaciju/ }),
    ];
    if (text) {
      buttons.forEach((b) => expect(isOff(b)).toBe(true));
      expect(screen.getByTestId('write-lock-notice').textContent).toMatch(text);
      // Reading stays usable: the filter is not part of the lock.
      expect(isOff(screen.getByLabelText('Prikaži samo aktivne'))).toBe(false);
    } else {
      buttons.forEach((b) => expect(isOff(b)).toBe(false));
      expect(screen.queryByTestId('write-lock-notice')).toBeNull();
    }
  });
});
