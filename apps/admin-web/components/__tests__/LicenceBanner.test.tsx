import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

const flag = { on: true };
vi.mock('@/lib/licenceStatusFlag', () => ({
  get LICENCE_STATUS_ENABLED() {
    return flag.on;
  },
}));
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

const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();
const data = (over: object) => ({
  data: {
    state: 'VALID',
    currentPeriodEnd: inDays(60),
    graceUntil: null,
    modules: [],
    limits: {},
    usage: {},
    ...over,
  },
});

beforeEach(() => {
  flag.on = true;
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
    query.mockReturnValue(data({ state: 'EXPIRED' }));
    render(<LicenceBanner />);
    expect(screen.getByRole('alert').textContent).toContain('Licenca je istekla. Rad je ograničen');
  });

  it('VALID with 7 days left warns; with 30 does not', () => {
    query.mockReturnValue(data({ currentPeriodEnd: inDays(7) }));
    const { unmount } = render(<LicenceBanner />);
    expect(screen.getByRole('status').textContent).toContain('Licenca ističe za 7 dana');
    unmount();
    query.mockReturnValue(data({ currentPeriodEnd: inDays(30) }));
    render(<LicenceBanner />);
    expect(screen.queryByRole('status')).toBeNull();
  });
});
