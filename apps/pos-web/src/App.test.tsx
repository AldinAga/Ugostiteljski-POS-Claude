import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

// The shell only: every screen, hook and footer is stubbed, so this proves what App mounts around
// the routes, not how the screens behave.
vi.mock('@/routes', () => {
  const Stub = () => null;
  return {
    CustomerDisplayPage: Stub,
    FiscalProfilePage: Stub,
    LoginPage: Stub,
    OrdersPage: Stub,
    PairingPage: Stub,
    PaymentPage: Stub,
    RecentReceiptsPage: Stub,
    TablesPage: Stub,
    TestModePage: Stub,
  };
});
vi.mock('@/hooks', () => ({ useOrderReadyNotifications: () => {}, useTheme: () => {} }));
vi.mock('@/hooks/useGuestRequestsRefresh', () => ({ useGuestRequestsRefresh: () => {} }));
vi.mock('@/components', () => ({
  ErrorBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  OrderReadyToast: () => null,
}));
vi.mock('@/components/Footer', () => ({ Footer: () => null }));
vi.mock('@/components/MigrationBanner', () => ({ MigrationBanner: () => null }));
vi.mock('@/components/LicenceExpiryBanner', () => ({
  LicenceExpiryBanner: () => <div data-testid="expiry-banner" />,
}));

vi.mock('@/components/TrialBadge', () => ({ TrialBadge: () => <div data-testid="trial-badge" /> }));

import { App } from './App';
import { useAuthStore, usePairingStore } from '@/stores';
import { useUnfiscalizedStore } from '@/stores/unfiscalized';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('App shell', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useAuthStore.setState({ checkAuth: vi.fn(), isAuthenticated: true, isLoading: false } as never);
    // A paired, signed-in till on a normal screen: an unpaired one is sent to /pairing, where the
    // warning is (deliberately) hidden.
    usePairingStore.setState({ isPaired: true } as never);
    window.history.pushState({}, '', '/tables');
    useUnfiscalizedStore.setState({
      sales: [{ orderId: 'o1', message: 'Račun nije izdat.' }],
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    useUnfiscalizedStore.setState({ sales: [] });
  });

  it('mounts the unfiscalized-sale warning, so it shows on every screen', async () => {
    await act(async () => {
      root.render(<App />);
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('nema potvrđen fiskalni');
  });

  it.each([
    ['/tables', true],
    ['/customer-display', false],
    ['/pairing', false],
  ])('shows the licence expiry banner on %s: %s', async (path, shown) => {
    window.history.pushState({}, '', path);
    await act(async () => {
      root.render(<App />);
    });
    expect(host.querySelector('[data-testid="expiry-banner"]') !== null).toBe(shown);
    // The trial mark shares the slot: on the till's screens, never on the guest mirror or pairing.
    expect(host.querySelector('[data-testid="trial-badge"]') !== null).toBe(shown);
  });
});
