import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

let mockPathname = '/';
vi.mock('next/navigation', () => ({ usePathname: () => mockPathname }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock('@/stores/auth-store', () => ({
  useAuthStore: () => ({
    user: { name: 'Marko', email: 'm@x.rs', permissions: [], tenantId: '' },
    logout: vi.fn(),
  }),
}));
vi.mock('@/hooks', () => ({ useTenant: () => ({ data: undefined }) }));
vi.mock('@/hooks/useTheme', () => ({ useTheme: () => ({ theme: 'light', toggleTheme: vi.fn() }) }));
vi.mock('../DemoChip', () => ({ DemoChip: () => null }));

const { default: DashboardShell } = await import('../DashboardShell');

const hamburger = () => screen.getByRole('button', { name: 'Otvori meni' });

describe('DashboardShell mobile drawer', () => {
  it('is closed by default: no backdrop, hamburger collapsed', () => {
    render(<DashboardShell>x</DashboardShell>);
    expect(hamburger().getAttribute('aria-expanded')).toBe('false');
    expect(hamburger().getAttribute('aria-controls')).toBe('dashboard-sidebar');
    expect(screen.queryByTestId('sidebar-backdrop')).toBeNull();
    expect(document.getElementById('dashboard-sidebar')!.className).toContain('-translate-x-full');
  });

  it('opens via the hamburger, moves focus in, locks body scroll', () => {
    render(<DashboardShell>x</DashboardShell>);
    fireEvent.click(hamburger());
    expect(hamburger().getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('sidebar-backdrop')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Zatvori meni' }));
    expect(document.body.style.overflow).toBe('hidden');
  });

  it('closes on Escape and returns focus to the hamburger', () => {
    render(<DashboardShell>x</DashboardShell>);
    fireEvent.click(hamburger());
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(hamburger().getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('sidebar-backdrop')).toBeNull();
    expect(document.activeElement).toBe(hamburger());
    expect(document.body.style.overflow).toBe('');
  });

  it('closes on backdrop click and on the close button', () => {
    render(<DashboardShell>x</DashboardShell>);
    fireEvent.click(hamburger());
    fireEvent.click(screen.getByTestId('sidebar-backdrop'));
    expect(hamburger().getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(hamburger());
    fireEvent.click(screen.getByRole('button', { name: 'Zatvori meni' }));
    expect(hamburger().getAttribute('aria-expanded')).toBe('false');
  });

  it('closes on navigation (link click and pathname change)', () => {
    const { rerender } = render(<DashboardShell>x</DashboardShell>);
    fireEvent.click(hamburger());
    fireEvent.click(screen.getByRole('link', { name: 'Nadzorna ploča' }));
    expect(hamburger().getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(hamburger());
    mockPathname = '/catalog';
    rerender(<DashboardShell>x</DashboardShell>);
    expect(hamburger().getAttribute('aria-expanded')).toBe('false');
  });

  it('desktop collapse shrinks header offset and main padding to the rail', () => {
    const { container } = render(<DashboardShell>x</DashboardShell>);
    expect(container.querySelector('main')!.className).toContain('lg:pl-64');
    fireEvent.click(screen.getByRole('button', { name: 'Svedi meni' }));
    expect(container.querySelector('main')!.className).toContain('lg:pl-16');
    expect(container.querySelector('header')!.className).toContain('lg:left-16');
  });
});
