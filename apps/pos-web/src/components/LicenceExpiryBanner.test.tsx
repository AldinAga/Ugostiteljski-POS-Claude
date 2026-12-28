import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const gateway = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/api/gatewayClient', () => ({ gatewayClient: gateway }));

import { LicenceExpiryBanner } from './LicenceExpiryBanner';
import { useAuthStore, usePairingStore } from '@/stores';
import { useLicenceLockStore } from '@/stores/licenceLock';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

const banner = () => host.querySelector('[data-testid="licence-expiry-banner"]');

async function mount() {
  await act(async () => {
    root.render(<LicenceExpiryBanner />);
  });
}

const refused423 = {
  isAxiosError: true,
  response: { status: 423, data: { error: 'Locked', reasonCode: 'ENTITLEMENT_SUSPENDED' } },
};

beforeEach(() => {
  gateway.get.mockReset();
  usePairingStore.setState({ isPaired: true } as never);
  useAuthStore.setState({ isAuthenticated: true } as never);
  useLicenceLockStore.getState().clear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  useLicenceLockStore.getState().clear();
});

describe('LicenceExpiryBanner', () => {
  it('shows the date when the gateway says the licence ends soon', async () => {
    gateway.get.mockResolvedValue({
      warning: 'Licenca ističe 5. 1. 2099.; obnovite pretplatu u Centralnom adminu.',
      expiresAt: '2099-01-05T10:00:00.000Z',
    });
    await mount();

    expect(gateway.get).toHaveBeenCalledWith('/api/hard-lock/status');
    expect(banner()?.textContent).toBe(
      'Licenca ističe 5. 1. 2099. Obratite se menadžeru da je obnovi.'
    );
  });

  it('builds the text itself: the gateway wording is never rendered', async () => {
    gateway.get.mockResolvedValue({
      warning: '<b>kliknite ovde</b>',
      expiresAt: '2099-01-05T10:00:00.000Z',
    });
    await mount();

    expect(banner()?.textContent).not.toContain('kliknite');
    expect(banner()?.querySelector('b')).toBeNull();
  });

  it('says the licence ends soon without a date when the date is unreadable', async () => {
    gateway.get.mockResolvedValue({ warning: 'x', expiresAt: 'not a date' });
    await mount();

    expect(banner()?.textContent).toBe(
      'Licenca uskoro ističe. Obratite se menadžeru da je obnovi.'
    );
  });

  it('says nothing when the gateway sends no warning', async () => {
    gateway.get.mockResolvedValue({ isLocked: false, reason: 'OK' });
    await mount();

    expect(banner()).toBeNull();
  });

  it('says nothing when the gateway cannot be reached', async () => {
    gateway.get.mockRejectedValue(new Error('network'));
    await mount();

    expect(banner()).toBeNull();
  });

  it('shows nothing while a lock is active, even with a warning', async () => {
    useLicenceLockStore.getState().report(refused423);
    gateway.get.mockResolvedValue({ warning: 'x', expiresAt: '2099-01-05T10:00:00.000Z' });
    await mount();

    expect(banner()).toBeNull();
  });

  it('does not ask the gateway before the till is paired and a cashier signed in', async () => {
    usePairingStore.setState({ isPaired: false } as never);
    await mount();
    expect(gateway.get).not.toHaveBeenCalled();

    usePairingStore.setState({ isPaired: true } as never);
    useAuthStore.setState({ isAuthenticated: false } as never);
    await act(async () => {
      root.render(<LicenceExpiryBanner />);
    });
    expect(gateway.get).not.toHaveBeenCalled();
  });

  it('asks again every ten minutes and drops the warning once the gateway stops sending it', async () => {
    vi.useFakeTimers();
    gateway.get.mockResolvedValueOnce({ warning: 'x', expiresAt: '2099-01-05T10:00:00.000Z' });
    gateway.get.mockResolvedValue({ isLocked: false, reason: 'OK' });
    await mount();
    expect(banner()).not.toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    });

    expect(gateway.get).toHaveBeenCalledTimes(2);
    expect(banner()).toBeNull();
  });
});
