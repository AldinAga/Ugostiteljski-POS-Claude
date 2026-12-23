import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { dismissBanner } from '@/lib/licenceBannerDismiss';

vi.mock('@/lib/licenceStatusFlag', () => ({ LICENCE_STATUS_ENABLED: true }));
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

import SubscriptionPage from '../licence/SubscriptionPage';

const data = (over: object = {}) => ({
  state: 'VALID',
  currentPeriodEnd: new Date(Date.now() + 60 * 86_400_000).toISOString(),
  graceUntil: null,
  modules: [],
  limits: {},
  usage: { locations: 0, devices: 0, users: 0 },
  ...over,
});
const ok = (d: unknown, dataUpdatedAt: number) => ({
  isLoading: false,
  isError: false,
  data: d,
  dataUpdatedAt,
});

beforeEach(() => {
  licenceQuery.mockReset();
  sessionStorage.clear();
});

describe('Licenca screen extras', () => {
  it('shows the time of the last successful check', () => {
    licenceQuery.mockReturnValue(ok(data(), new Date(2026, 11, 22, 9, 7).getTime()));
    render(<SubscriptionPage />);
    expect(screen.getByTestId('licence-refreshed-at').textContent).toBe(
      'Podaci osveženi: 22.12.2026. 09:07'
    );
  });

  it('never-fetched data shows "još nisu učitani", not 1970', () => {
    licenceQuery.mockReturnValue(ok(data(), 0));
    render(<SubscriptionPage />);
    expect(screen.getByTestId('licence-refreshed-at').textContent).toContain('još nisu učitani');
    expect(screen.queryByText(/1970/)).toBeNull();
  });

  it('expired licence shows the renewal message', () => {
    licenceQuery.mockReturnValue(
      ok(data({ state: 'EXPIRED', reason: 'expired', modules: [] }), Date.now())
    );
    render(<SubscriptionPage />);
    expect(screen.getByText(/Za obnovu se obratite podršci/)).toBeTruthy();
  });

  it('a healthy licence shows no renewal message', () => {
    licenceQuery.mockReturnValue(ok(data(), Date.now()));
    render(<SubscriptionPage />);
    expect(screen.queryByText(/se obratite podršci/)).toBeNull();
  });

  it('an expired period end is not worded as "važi do"', () => {
    licenceQuery.mockReturnValue(
      ok(
        data({
          state: 'EXPIRED',
          reason: 'expired',
          currentPeriodEnd: '2026-12-01T00:00:00Z',
        }),
        Date.now()
      )
    );
    render(<SubscriptionPage />);
    expect(screen.queryByText(/važi do/)).toBeNull();
    expect(screen.getByText(/Licenca je istekla:/)).toBeTruthy();
  });

  it.each([
    [data({ currentPeriodEnd: new Date(Date.now() + 3 * 86_400_000).toISOString() }), /ističe za/],
    [data({ state: 'EXPIRED', reason: 'expired' }), /Licenca je istekla\. Izmene/],
    [data({ state: 'EXPIRED', reason: 'suspended' }), /suspendovana\. Rad/],
  ])('the card does not announce the strip text a second time (live regions)', (d, text) => {
    licenceQuery.mockReturnValue(ok(d, Date.now()));
    render(<SubscriptionPage />);
    const announced = [...screen.queryAllByRole('status'), ...screen.queryAllByRole('alert')];
    expect(announced.filter((el) => text.test(el.textContent ?? ''))).toHaveLength(0);
    // The text is still on screen for sighted users.
    expect(screen.getAllByText(text).length).toBeGreaterThan(0);
  });

  describe('card copy of the warning follows the strip', () => {
    const threeDays = () =>
      data({ currentPeriodEnd: new Date(Date.now() + 3 * 86_400_000).toISOString() });
    const cardCopy = () => screen.getByText(/Licenca ističe za 3 dana/).closest('p')!;

    it('strip on screen: the card copy is hidden from assistive tech', () => {
      licenceQuery.mockReturnValue(ok(threeDays(), Date.now()));
      render(<SubscriptionPage />);
      expect(cardCopy().getAttribute('aria-hidden')).toBe('true');
    });

    it('strip closed: the card copy is the only one left and is exposed', () => {
      sessionStorage.setItem('licence-banner-dismissed:d7', '1');
      licenceQuery.mockReturnValue(ok(threeDays(), Date.now()));
      render(<SubscriptionPage />);
      expect(cardCopy().hasAttribute('aria-hidden')).toBe(false);
    });

    it('closing the strip while the page is open exposes the card copy at once', () => {
      licenceQuery.mockReturnValue(ok(threeDays(), Date.now()));
      render(<SubscriptionPage />);
      expect(cardCopy().getAttribute('aria-hidden')).toBe('true');
      act(() => dismissBanner('d7'));
      expect(cardCopy().hasAttribute('aria-hidden')).toBe(false);
    });

    it('a strip that cannot be closed (expiry) keeps the card copy hidden', () => {
      sessionStorage.setItem('licence-banner-dismissed:expired', '1');
      licenceQuery.mockReturnValue(ok(data({ state: 'EXPIRED', reason: 'expired' }), Date.now()));
      render(<SubscriptionPage />);
      const p = screen.getByText(/Licenca je istekla\. Izmene/).closest('p')!;
      expect(p.getAttribute('aria-hidden')).toBe('true');
    });
  });

  it('the card dates are Belgrade days (23:30 UTC is already the next day)', () => {
    licenceQuery.mockReturnValue(
      ok(data({ currentPeriodEnd: '2030-06-29T23:30:00Z' }), Date.now())
    );
    const { unmount } = render(<SubscriptionPage />);
    expect(screen.getByText('30.06.2030.')).toBeTruthy();
    unmount();
    licenceQuery.mockReturnValue(
      ok(data({ state: 'GRACE', graceUntil: '2030-12-31T23:30:00Z' }), Date.now())
    );
    render(<SubscriptionPage />);
    expect(screen.getByText('01.01.2031.')).toBeTruthy();
  });

  it('the page heading is Licenca', () => {
    licenceQuery.mockReturnValue(ok(data(), Date.now()));
    render(<SubscriptionPage />);
    expect(screen.getByRole('heading', { level: 1, name: 'Licenca' })).toBeTruthy();
  });
});
