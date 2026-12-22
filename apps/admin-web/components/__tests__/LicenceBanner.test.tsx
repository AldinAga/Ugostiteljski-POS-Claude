import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const flag = { on: true };
vi.mock('@/lib/licenceStatusFlag', () => ({
  get LICENCE_STATUS_ENABLED() {
    return flag.on;
  },
}));
const nav = { path: '/orders' };
vi.mock('next/navigation', () => ({ usePathname: () => nav.path }));
const query = vi.fn();
vi.mock('@/hooks/useLicenceStatus', () => ({ useLicenceStatus: () => query() }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import LicenceBanner from '../licence/LicenceBanner';
import { bannerFor, dayWord } from '@/lib/licence';

const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();
const base = {
  state: 'VALID',
  currentPeriodEnd: inDays(60),
  graceUntil: null,
  modules: [],
  limits: {},
  usage: {},
};
const data = (over: object) => ({ data: { ...base, ...over } });

beforeEach(() => {
  flag.on = true;
  nav.path = '/orders';
  sessionStorage.clear();
  query.mockReturnValue({ data: undefined });
});

describe('LicenceBanner', () => {
  it('renders nothing without data', () => {
    const { container } = render(<LicenceBanner />);
    expect(container.innerHTML).toBe('');
  });

  it('renders nothing with the flag off, even if data exists', () => {
    flag.on = false;
    query.mockReturnValue(data({ state: 'EXPIRED' }));
    const { container } = render(<LicenceBanner />);
    expect(container.innerHTML).toBe('');
  });

  it('GRACE: yellow status strip with the date and a link', () => {
    query.mockReturnValue(data({ state: 'GRACE', graceUntil: '2027-01-03T10:00:00Z' }));
    render(<LicenceBanner />);
    expect(screen.getByRole('status').textContent).toContain(
      'Licenca je istekla, radite u prelaznom roku do 03.01.2027.'
    );
    expect(screen.getByRole('link', { name: 'Pretplata i moduli' }).getAttribute('href')).toBe(
      '/pretplata'
    );
  });

  it('EXPIRED: alert', () => {
    query.mockReturnValue(data({ state: 'EXPIRED', reason: 'expired' }));
    render(<LicenceBanner />);
    expect(screen.getByRole('alert').textContent).toContain(
      'Licenca je istekla. Pregled radi, izmene su zaključane'
    );
  });

  it('30 days left does not warn', () => {
    query.mockReturnValue(data({ currentPeriodEnd: inDays(30) }));
    render(<LicenceBanner />);
    expect(screen.queryByRole('status')).toBeNull();
  });
});

describe('expiry messages', () => {
  it.each([
    [14, 'Licenca ističe za 14 dana, '],
    [8, 'Licenca ističe za 8 dana, '],
    [7, 'Licenca ističe za 7 dana, '],
    [2, 'Licenca ističe za 2 dana, '],
  ])('%i days left', (n, start) => {
    query.mockReturnValue(data({ currentPeriodEnd: inDays(n) }));
    render(<LicenceBanner />);
    const t = screen.getByRole('status').textContent ?? '';
    expect(t).toContain(start);
    expect(t).toMatch(/\d\d\.\d\d\.\d{4}\. Obnovite je na vreme\./);
  });

  it('1 day left: "Sutra ističe licenca."', () => {
    query.mockReturnValue(data({ currentPeriodEnd: inDays(1) }));
    render(<LicenceBanner />);
    expect(screen.getByRole('status').textContent).toContain('Sutra ističe licenca.');
  });

  it('15 days, 0 and negative produce no expiry warning', () => {
    for (const n of [15, 0, -3]) {
      const status = { ...base, currentPeriodEnd: inDays(n) } as never;
      expect(bannerFor(status, new Date(Date.now() + 1))).toBeNull();
    }
  });

  it('Serbian plurals', () => {
    expect([1, 2, 4, 5, 11, 12, 14, 21, 22, 25].map(dayWord)).toEqual([
      'dan',
      'dana',
      'dana',
      'dana',
      'dana',
      'dana',
      'dana',
      'dan',
      'dana',
      'dana',
    ]);
  });

  it('each level has an icon and its own tone', () => {
    const tones: Array<[number, string]> = [
      [14, 'bg-blue-100'],
      [8, 'bg-blue-100'],
      [7, 'bg-amber-100'],
      [1, 'bg-red-100'],
    ];
    for (const [n, cls] of tones) {
      query.mockReturnValue(data({ currentPeriodEnd: inDays(n) }));
      const r = render(<LicenceBanner />);
      expect(r.container.querySelector('svg')).not.toBeNull();
      expect(r.container.firstElementChild?.className).toContain(cls);
      r.unmount();
    }
  });

  it('is in normal flow, never fixed over the content', () => {
    query.mockReturnValue(data({ currentPeriodEnd: inDays(7) }));
    const { container } = render(<LicenceBanner />);
    expect(container.innerHTML).not.toMatch(/fixed|absolute|sticky/);
  });
});

describe('dismissal', () => {
  const closeBtn = () => screen.queryByRole('button', { name: 'Zatvori obaveštenje' });

  it('a 7 day warning closes and stays closed for the session', () => {
    query.mockReturnValue(data({ currentPeriodEnd: inDays(7) }));
    const { unmount } = render(<LicenceBanner />);
    fireEvent.click(closeBtn()!);
    expect(screen.queryByRole('status')).toBeNull();
    expect(sessionStorage.getItem('licence-banner-dismissed:d7')).toBe('1');
    unmount();
    render(<LicenceBanner />);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('a closed d7 does not hide d14', () => {
    sessionStorage.setItem('licence-banner-dismissed:d7', '1');
    query.mockReturnValue(data({ currentPeriodEnd: inDays(14) }));
    render(<LicenceBanner />);
    expect(screen.getByRole('status')).toBeTruthy();
    expect(closeBtn()).not.toBeNull();
  });

  it.each([
    ['1 day', { currentPeriodEnd: inDays(1) }, 'd1'],
    ['GRACE', { state: 'GRACE', graceUntil: inDays(3) }, 'grace'],
    ['EXPIRED', { state: 'EXPIRED' }, 'expired'],
  ])('%s cannot be closed, even with a stale key', (_n, over, level) => {
    sessionStorage.setItem(`licence-banner-dismissed:${level}`, '1');
    query.mockReturnValue(data(over));
    render(<LicenceBanner />);
    expect(closeBtn()).toBeNull();
    expect(screen.getByRole('link', { name: 'Pretplata i moduli' })).toBeTruthy();
  });
});

describe('failed status request', () => {
  const fail = (status?: number) =>
    query.mockReturnValue({ data: undefined, isError: true, error: { status } });

  it('network error on /pretplata: discreet note, never "istekla"', () => {
    nav.path = '/pretplata';
    fail(undefined);
    render(<LicenceBanner />);
    expect(screen.getByRole('status').textContent).toContain('Stanje licence nije proverljivo');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(document.body.textContent).not.toContain('istekla');
  });

  it('5xx on /pretplata: same note', () => {
    nav.path = '/pretplata';
    fail(503);
    render(<LicenceBanner />);
    expect(screen.getByRole('status').textContent).toContain('nije proverljivo');
  });

  it('network error elsewhere: nothing in the header', () => {
    fail(undefined);
    const { container } = render(<LicenceBanner />);
    expect(container.innerHTML).toBe('');
  });

  it('404 and 403: no note, no expired claim', () => {
    nav.path = '/pretplata';
    for (const s of [404, 403]) {
      fail(s);
      const { container, unmount } = render(<LicenceBanner />);
      expect(container.innerHTML).toBe('');
      unmount();
    }
  });
});
