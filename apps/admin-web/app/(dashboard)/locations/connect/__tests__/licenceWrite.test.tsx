import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  WRITE_STATES,
  applyLicenceState,
  resetLicenceState,
  isOff,
} from '@/lib/__tests__/licenceStates';

const { mutation } = vi.hoisted(() => ({
  mutation: () => ({ mutateAsync: () => Promise.resolve(), isPending: false }),
}));

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({ user: { tenantId: 'tenant-1', permissions: ['*'] } }),
}));
vi.mock('@/components/PermissionGate', () => ({ usePermission: () => true }));
vi.mock('@/hooks', () => ({
  useLocations: () => ({
    isLoading: false,
    data: [{ id: 'loc-2', name: 'Bašta', code: 'BAS' }],
  }),
  useGeneratePairingCode: mutation,
  usePairingCodeStatus: () => ({ data: undefined }),
  useLocationDevices: () => ({ data: undefined, isError: false, dataUpdatedAt: undefined }),
  useTerminalRequests: () => ({ data: [], isLoading: false, isError: false, refetch: vi.fn() }),
  useApproveTerminalRequest: mutation,
  useRejectTerminalRequest: mutation,
  useRevokeDevice: mutation,
  useReplaceGateway: mutation,
  useKitchenStations: () => ({ data: [] }),
  useGatewayCandidates: mutation,
  useSelectGateway: mutation,
  useClaimGateway: mutation,
}));

import ConnectRestaurantPage from '../page';

afterEach(() => {
  cleanup();
  resetLicenceState();
});

async function toCodeStep() {
  fireEvent.click(screen.getByRole('radio', { name: /Bašta/ }));
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /Dalje: kod/ }));
  });
}

describe('connect restaurant per licence state', () => {
  it.each(WRITE_STATES)('$name', async ({ status, text }) => {
    applyLicenceState(status);
    render(<ConnectRestaurantPage />);
    await toCodeStep();
    expect(isOff(screen.getByRole('button', { name: 'Gateway ne prikazuje kod?' }))).toBe(
      text !== null
    );
    if (text) expect(screen.getByTestId('write-lock-notice').textContent).toMatch(text);
    else expect(screen.queryByTestId('write-lock-notice')).toBeNull();
  });
});
