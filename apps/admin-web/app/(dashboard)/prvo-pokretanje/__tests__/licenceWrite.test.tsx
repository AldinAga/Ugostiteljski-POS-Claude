import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import {
  WRITE_STATES,
  applyLicenceState,
  resetLicenceState,
  isOff,
} from '@/lib/__tests__/licenceStates';

const stepCall = vi.fn();

vi.mock('@/hooks', () => ({
  useOnboardingProgress: () => ({
    data: {
      steps: ['location', 'stations', 'owner_pin', 'menu', 'tables', 'connect'].map((key) => ({
        key,
        status: 'pending',
        completedAt: null,
      })),
      locationId: null,
      complete: false,
    },
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
  useLocations: () => ({ data: [] }),
  useOnboardingPrefill: () => ({ data: { name: 'Konoba Test', address: 'Ulica 1' } }),
  useOnboardingStep: () => ({ mutateAsync: stepCall, isPending: false }),
  useSkipOnboardingStep: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) => selector({ user: { tenantId: 'tenant-1' } }),
}));
vi.mock('@/components/PermissionGate', () => ({ usePermission: () => true }));

import PrvoPokretanjePage from '../page';

afterEach(() => {
  cleanup();
  resetLicenceState();
  stepCall.mockClear();
});

describe('first run: current step per licence state', () => {
  it.each(WRITE_STATES)('$name', ({ status, text }) => {
    applyLicenceState(status);
    render(<PrvoPokretanjePage />);
    expect(isOff(screen.getByRole('button', { name: 'Preskoči' }))).toBe(text !== null);
    if (text) expect(screen.getByTestId('write-lock-notice').textContent).toMatch(text);
    else expect(screen.queryByTestId('write-lock-notice')).toBeNull();
  });
});
