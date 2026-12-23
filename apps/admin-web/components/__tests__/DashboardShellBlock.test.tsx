import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';

const nav = { path: '/orders' };
vi.mock('next/navigation', () => ({ usePathname: () => nav.path }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock('../DashboardSidebar', () => ({ default: () => null }));
vi.mock('../DashboardHeader', () => ({ default: () => null }));
vi.mock('../BackToTop', () => ({ default: () => null }));
vi.mock('../licence/LicenceBanner', () => ({ default: () => null }));
const licence: { data: unknown } = { data: undefined };
vi.mock('@/hooks/useLicenceStatus', () => ({ useLicenceStatus: () => licence }));

import DashboardShell from '../DashboardShell';
import { setLicenceLockLevel } from '@/lib/licenceLock';

afterEach(() => {
  setLicenceLockLevel('none');
  nav.path = '/orders';
});

const shell = () =>
  render(
    <DashboardShell>
      <p>sadrzaj</p>
    </DashboardShell>
  );

describe('DashboardShell with a licence block', () => {
  it('shows the page for none and for a real expiry (reading works)', () => {
    shell();
    expect(screen.getByText('sadrzaj')).toBeTruthy();
    act(() => setLicenceLockLevel('writes'));
    expect(screen.getByText('sadrzaj')).toBeTruthy();
  });

  it('hides the page and shows the block text under a full block', () => {
    shell();
    act(() => setLicenceLockLevel('full'));
    expect(screen.queryByText('sadrzaj')).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain(
      'Licenca je blokirana. Obratite se podršci.'
    );
  });

  it.each([
    [{ state: 'EXPIRED', reason: 'suspended' }, 'Licenca je suspendovana', /Rad je blokiran/],
    [{ state: 'EXPIRED', reason: 'revoked' }, 'Licenca je opozvana', /Rad je blokiran/],
    [{ state: 'EXPIRED', reason: 'cancelled' }, 'Pretplata je otkazana', /ponovno aktiviranje/],
    [{ state: 'NONE' }, 'Nema licence', /Nema aktivne licence/],
  ])('names the reason under a full block: %j', (status, heading, text) => {
    licence.data = status;
    shell();
    act(() => setLicenceLockLevel('full'));
    expect(screen.getByRole('heading', { name: heading })).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toMatch(text);
    expect(screen.getByRole('alert').textContent).not.toMatch(/nije aktivirana|istekla/);
    licence.data = undefined;
  });

  it('keeps /pretplata reachable under a full block', () => {
    nav.path = '/pretplata';
    shell();
    act(() => setLicenceLockLevel('full'));
    expect(screen.getByText('sadrzaj')).toBeTruthy();
  });
});
