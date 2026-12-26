/** @author Ald1n <https://ald1n.com> */
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

let hasDevices = true;
const idle = { mutateAsync: vi.fn(), isPending: false };
const future = () => new Date(Date.now() + 600_000).toISOString();

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (s: (x: unknown) => unknown) =>
    s({ user: { tenantId: 'tenant-1', permissions: ['*'] } }),
}));
vi.mock('@/components/PermissionGate', () => ({ usePermission: () => true }));
vi.mock('@/hooks', () => ({
  useLocations: () => ({
    isLoading: false,
    data: [{ id: 'loc-2', name: 'Bašta', code: 'BAS' }],
  }),
  useGeneratePairingCode: () => ({
    mutateAsync: vi.fn().mockResolvedValue({
      pairingCodeId: 'pc-1',
      code: 'K7QM3XPA',
      displayCode: 'K7QM 3XPA',
      deviceType: 'site_gateway',
      expiresAt: future(),
    }),
    isPending: false,
  }),
  usePairingCodeStatus: () => ({ data: undefined }),
  useLocationDevices: () => ({
    data: !hasDevices
      ? undefined
      : {
          gateway: {
            id: 'gw',
            name: 'Gateway',
            deviceType: 'site_gateway',
            status: 'online',
            lastSeenAt: new Date().toISOString(),
            stationName: null,
            pairedOffline: false,
            lanUrls: ['http://192.168.1.50:3100'],
          },
          terminals: [
            {
              id: 'd1',
              name: 'Kasa 1',
              deviceType: 'pos',
              status: 'linked',
              lastSeenAt: null,
              stationName: null,
              pairedOffline: false,
            },
          ],
          legacyTerminalCount: 0,
        },
    isError: false,
    dataUpdatedAt: Date.now(),
  }),
  useTerminalRequests: () => ({ data: [], isLoading: false, isError: false, refetch: vi.fn() }),
  useApproveTerminalRequest: () => idle,
  useRejectTerminalRequest: () => idle,
  useRevokeDevice: () => idle,
  useReplaceGateway: () => idle,
  useKitchenStations: () => ({ data: [] }),
  useGatewayCandidates: () => idle,
  useSelectGateway: () => idle,
  useClaimGateway: () => idle,
}));

import ConnectRestaurantPage from '../page';

describe('Povezivanje restorana: pristupačnost', () => {
  it('inactive step labels use a readable gray', () => {
    const { container } = render(<ConnectRestaurantPage />);
    const steps = container.querySelectorAll('ol[aria-label="Koraci"] li div.flex.items-center');
    expect(steps.length).toBeGreaterThan(1);
    for (const el of steps) expect(el.className).not.toContain('text-gray-400 dark:text-gray-500');
    expect(steps[steps.length - 1].className).toContain('text-gray-500 dark:text-gray-400');
  });

  it('device removal names the device and has a 40px target', async () => {
    render(<ConnectRestaurantPage />);
    fireEvent.click(screen.getByRole('radio', { name: /Bašta/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Dalje: uređaji/ }));
    });
    const remove = screen.getByRole('button', { name: 'Ukloni uređaj Kasa 1' });
    expect(remove.className).toContain('min-h-11');
    expect(remove.className).toContain('dark:text-red-400');
    // Device captions are muted text: readable in dark theme (icon tiles are not text).
    const muted = Array.from(document.querySelectorAll('[class*="text-gray-500"]')).filter(
      (el) => !el.className.includes('dark:bg-white/10')
    );
    expect(muted.length).toBeGreaterThan(0);
    for (const el of muted) expect(el.className).toContain('dark:text-gray-400');
    fireEvent.click(remove);
    for (const name of ['Otkaži', 'Potvrdi']) {
      expect(screen.getByRole('button', { name }).className).toContain('min-h-11');
    }
    expect(screen.getByRole('button', { name: 'Poveži još jedan restoran' }).className).toContain(
      'min-h-11'
    );
  });

  it('copying the code is announced and the buttons have 40px targets', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    });
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
    hasDevices = false;
    render(<ConnectRestaurantPage />);
    fireEvent.click(screen.getByRole('radio', { name: /Bašta/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Dalje: kod/ }));
    });
    const link = screen.getByRole('button', { name: 'Gateway ne prikazuje kod?' });
    expect(link.className).toContain('min-h-11');
    await act(async () => {
      fireEvent.click(link);
    });
    const copy = screen.getByRole('button', { name: /Kopiraj kod/ });
    expect(copy.className).toContain('min-h-11');
    await act(async () => {
      fireEvent.click(copy);
    });
    expect(screen.getByText('Kod je kopiran.').textContent).toContain('Kod je kopiran.');
  });
});
