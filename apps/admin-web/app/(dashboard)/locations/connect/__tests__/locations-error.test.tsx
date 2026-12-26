import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { http } from '@/lib/__tests__/httpError';

let locations: { data?: unknown; isLoading: boolean; isError: boolean; error?: unknown };

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({ user: { tenantId: 'tenant-1', permissions: ['*'] } }),
}));
vi.mock('@/components/PermissionGate', () => ({ usePermission: () => true }));
vi.mock('@/hooks', () => {
  const mut = () => ({ mutateAsync: vi.fn(), isPending: false });
  return {
    useLocations: () => locations,
    useGeneratePairingCode: mut,
    usePairingCodeStatus: () => ({ data: undefined }),
    useLocationDevices: () => ({ data: undefined, isError: false, dataUpdatedAt: undefined }),
    useTerminalRequests: () => ({
      data: [],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    }),
    useApproveTerminalRequest: mut,
    useRejectTerminalRequest: mut,
    useRevokeDevice: mut,
    useReplaceGateway: mut,
    useKitchenStations: () => ({ data: [] }),
    useGatewayCandidates: mut,
    useSelectGateway: mut,
    useClaimGateway: mut,
  };
});

import ConnectRestaurantPage from '../page';

const OWN = 'Nije moguće učitati lokacije.';
const EMPTY = /Još nema aktivnih lokacija/;

function open(error: unknown) {
  locations = { data: undefined, isLoading: false, isError: true, error };
  render(<ConnectRestaurantPage />);
}

describe('device connect: location picker on a failed read', () => {
  beforeEach(() => {
    locations = { data: [], isLoading: false, isError: false };
  });

  it('402 subscription_expired shows the licence text, not the empty state', () => {
    open(http(402, 'subscription_expired'));
    expect(screen.getByRole('alert').textContent).toMatch(/Licenca je istekla/);
    expect(screen.getByRole('link', { name: 'Licenca' }).getAttribute('href')).toBe('/pretplata');
    expect(screen.queryByText(OWN)).toBeNull();
    expect(screen.queryByText(EMPTY)).toBeNull();
  });

  it('402 licence_blocked shows the block text', () => {
    open(http(402, 'licence_blocked'));
    expect(screen.getByRole('alert').textContent).toMatch(/Licenca je blokirana/);
    expect(screen.getByRole('alert').textContent).not.toMatch(/istekla/);
    expect(screen.queryByText(EMPTY)).toBeNull();
  });

  it.each([
    ['500', http(500)],
    ['an error with no status', new Error('boom')],
  ])('%s keeps its own text, never the empty state', (_n, err) => {
    open(err);
    expect(screen.getByRole('alert').textContent).toBe(OWN);
    expect(screen.queryByRole('link', { name: 'Licenca' })).toBeNull();
    expect(screen.queryByText(EMPTY)).toBeNull();
  });
});
