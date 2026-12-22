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

  it('keeps /pretplata reachable under a full block', () => {
    nav.path = '/pretplata';
    shell();
    act(() => setLicenceLockLevel('full'));
    expect(screen.getByText('sadrzaj')).toBeTruthy();
  });
});
