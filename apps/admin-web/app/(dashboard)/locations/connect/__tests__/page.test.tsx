import { describe, expect, it, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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

  describe('Kopiraj kod', () => {
    function env(clipboard: unknown, secure: boolean) {
      Object.defineProperty(navigator, 'clipboard', { value: clipboard, configurable: true });
      Object.defineProperty(window, 'isSecureContext', { value: secure, configurable: true });
    }
    const copy = async () => {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /Kopiraj kod/ }));
      });
    };

    it('copies through the Clipboard API in a secure context and says so', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      env({ writeText }, true);
      render(<ConnectRestaurantPage />);
      await issueCode();
      await copy();
      expect(writeText).toHaveBeenCalledWith('K7QM4XP2RA');
      expect(screen.getByRole('button', { name: /Kopirano/ })).toBeTruthy();
    });

    it('still copies on plain http (no navigator.clipboard) through the textarea fallback', async () => {
      env(undefined, false);
      document.execCommand = vi.fn(() => true);
      render(<ConnectRestaurantPage />);
      await issueCode();
      await copy();
      expect(document.execCommand).toHaveBeenCalledWith('copy');
      expect(screen.getByRole('button', { name: /Kopirano/ })).toBeTruthy();
    });

    it('reports failure honestly and selects the code so Ctrl+C works', async () => {
      env(undefined, false);
      document.execCommand = vi.fn(() => false);
      render(<ConnectRestaurantPage />);
      await issueCode();
      await copy();
      expect(screen.queryByRole('button', { name: /Kopirano/ })).toBeNull();
      expect(screen.getByText(/Kopiranje nije uspelo/)).toBeTruthy();
      expect(window.getSelection()?.toString()).toBe('K7QM4 XP2RA');
    });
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

    expect(screen.getByRole('heading', { name: 'Provera veze' })).toBeTruthy();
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

  // The wizard steps are one page component, so the shipped copy is checked at its source: a step
  // the test never reaches (empty locations, a quiet gateway) cannot hide an ijekavian word.
  it('connect page copy is ekavian', () => {
    const source = readFileSync(join(__dirname, '..', 'page.tsx'), 'utf8');
    expect(source).not.toMatch(/Provjer|ovdje|iskorišten/);
    expect(source).toContain('Provera veze');
    expect(source).toContain('pa se vratite ovde');
    expect(source).toContain('Kod je iskorišćen');
    expect(source).toContain('Proverite da je ponovo pokrenut');
  });
});
