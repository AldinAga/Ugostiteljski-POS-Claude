import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';

vi.mock('@/lib/licenceStatusFlag', () => ({ LICENCE_STATUS_ENABLED: true }));
vi.mock('next/navigation', () => ({ usePathname: () => '/pretplata' }));
const licenceQuery = vi.fn();
vi.mock('@/hooks/useModules', () => ({
  useModules: () => ({ isLoading: false, isError: false, data: { data: [] } }),
}));
vi.mock('@/hooks/useLicenceStatus', () => ({ useLicenceStatus: () => licenceQuery() }));
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock('@/lib/env', () => ({ getSupportContact: () => '' }));
vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (sel: (s: unknown) => unknown) =>
    sel({ user: { permissions: ['tenancy.modules.manage'] } }),
}));

import LicenceBanner from '../licence/LicenceBanner';
import SubscriptionPage from '../licence/SubscriptionPage';
import { dismissBanner, isBannerDismissed, useBannerDismissed } from '@/lib/licenceBannerDismiss';

// sessionStorage can be full: getItem still works (and says "not closed") while setItem throws.
// The in-memory fallback is then the only thing that knows the strip was closed, so it must win.
beforeEach(() => {
  sessionStorage.clear();
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('quota', 'QuotaExceededError');
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

const withDays = (n: number) => ({
  data: {
    state: 'VALID',
    currentPeriodEnd: new Date(Date.now() + n * 86_400_000).toISOString(),
    graceUntil: null,
    modules: [],
    limits: {},
    usage: { locations: 0, devices: 0, users: 0 },
  },
  isLoading: false,
  isError: false,
  dataUpdatedAt: Date.now(),
});

describe('closing the strip when sessionStorage is full', () => {
  it('hook: dismissBanner is remembered although setItem throws', () => {
    const { result } = renderHook(() => useBannerDismissed('d14'));
    expect(result.current).toBe(false);
    act(() => dismissBanner('d14'));
    expect(isBannerDismissed('d14')).toBe(true);
    expect(result.current).toBe(true);
  });

  it('strip closes with the X and the card copy is exposed at the same time', () => {
    licenceQuery.mockReturnValue(withDays(3)); // level d7
    render(
      <>
        <LicenceBanner />
        <SubscriptionPage />
      </>
    );
    const cardCopy = () =>
      screen
        .getAllByText(/Licenca ističe za 3 dana/)
        .at(-1)!
        .closest('p')!;
    expect(screen.getAllByRole('status').length).toBeGreaterThan(0); // the strip is a live region
    expect(cardCopy().getAttribute('aria-hidden')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Zatvori obaveštenje' }));

    expect(screen.queryByRole('button', { name: 'Zatvori obaveštenje' })).toBeNull();
    // Strip gone: only the card copy is left, and it is no longer hidden from assistive tech.
    expect(screen.getAllByText(/Licenca ističe za 3 dana/)).toHaveLength(1);
    expect(cardCopy().hasAttribute('aria-hidden')).toBe(false);
  });
});
