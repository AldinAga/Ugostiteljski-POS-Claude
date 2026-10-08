import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { PairingCodeStatus } from '@/types';

const mutateAsync = vi.fn();
let status: PairingCodeStatus | undefined;
let canManage = true;

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (selector: (s: unknown) => unknown) =>
    selector({ user: { tenantId: 'tenant-1', permissions: ['*'] } }),
}));

vi.mock('@/components/PermissionGate', () => ({
  usePermission: () => canManage,
}));

vi.mock('@/hooks', () => ({
  useLocations: () => ({
    isLoading: false,
    data: [
      { id: 'loc-1', name: 'Pazarište', code: 'PAZ' },
      { id: 'loc-2', name: 'Bašta', code: 'BAS' },
    ],
  }),
  useGeneratePairingCode: () => ({ mutateAsync, isPending: false }),
  usePairingCodeStatus: (id: string | null) => ({ data: id ? status : undefined }),
}));

import ConnectRestaurantPage from '../page';

function statusWith(overrides: Partial<PairingCodeStatus>): PairingCodeStatus {
  return {
    pairingCodeId: 'pc-1',
    deviceType: 'site_gateway',
    locationId: 'loc-2',
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    expired: false,
    redeemedAt: null,
    device: null,
    heardFromSince: false,
    ...overrides,
  };
}

async function issueCode() {
  fireEvent.click(screen.getByRole('radio', { name: /Bašta/ }));
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /Napravi kod za gateway/ }));
  });
}

describe('Povezivanje restorana wizard', () => {
  beforeEach(() => {
    canManage = true;
    status = undefined;
    mutateAsync.mockReset();
    mutateAsync.mockResolvedValue({
      pairingCodeId: 'pc-1',
      code: 'K7QM4XP2RA',
      deviceType: 'site_gateway',
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
  });

  it('mints a gateway code for the chosen location and shows it readably', async () => {
    render(<ConnectRestaurantPage />);
    await issueCode();

    expect(mutateAsync).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      locationId: 'loc-2',
      deviceType: 'site_gateway',
    });
    expect(screen.getByTestId('pairing-code').textContent).toBe('K7QM4 XP2RA');
    // The gateway page is opened with the code already in it, so nobody retypes it.
    const href = screen.getByTestId('open-gateway').getAttribute('href')!;
    expect(href.startsWith('http://localhost:3100/admin#')).toBe(true);
    const sent = new URLSearchParams(href.split('#')[1]);
    expect(sent.get('code')).toBe('K7QM4XP2RA');
    expect(sent.get('location')).toBe('Bašta');
    expect(sent.get('return')).toBe(window.location.href);
    expect(screen.getByText(/Čekam da gateway iskoristi kod/)).toBeTruthy();
  });

  it('moves on by itself once the gateway redeems the code, and waits for its heartbeat', async () => {
    const { rerender } = render(<ConnectRestaurantPage />);
    await issueCode();

    status = statusWith({
      redeemedAt: new Date().toISOString(),
      device: {
        id: 'd1',
        name: 'Gateway sala',
        status: 'active',
        platform: 'linux',
        appVersion: null,
        lastSeenAt: null,
      },
    });
    rerender(<ConnectRestaurantPage />);

    expect(screen.getByRole('heading', { name: 'Provjera veze' })).toBeTruthy();
    expect(screen.getByText(/Gateway „Gateway sala”/)).toBeTruthy();
    const next = screen.getByRole('button', { name: /Dalje: kase i kuhinja/ }) as HTMLButtonElement;
    // Redemption alone is not proof the gateway runs with its new identity.
    expect(next.disabled).toBe(true);

    status = { ...status, heardFromSince: true };
    rerender(<ConnectRestaurantPage />);
    expect(screen.getByText('Gateway je na mreži')).toBeTruthy();
    expect(next.disabled).toBe(false);

    fireEvent.click(next);
    expect(screen.getByText(/Bašta je povezan sa oblakom/)).toBeTruthy();
  });

  it('offers a new code when the cloud reports the code expired', async () => {
    const { rerender } = render(<ConnectRestaurantPage />);
    await issueCode();
    status = statusWith({ expired: true });
    rerender(<ConnectRestaurantPage />);

    expect(screen.getByText('Kod je istekao.')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Novi kod/ })).toBeTruthy();
  });

  it('shows nothing actionable without settings.manage', () => {
    canManage = false;
    render(<ConnectRestaurantPage />);
    expect(screen.queryByRole('button', { name: /Napravi kod/ })).toBeNull();
    expect(screen.getByText(/dozvola za upravljanje postavkama/)).toBeTruthy();
  });
});
