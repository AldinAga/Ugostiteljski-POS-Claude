import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import Footer from '../Footer';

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
// The banner needs a QueryClient; it has its own tests (LicenceBanner.test.tsx).
vi.mock('../licence/LicenceBanner', () => ({ default: () => null }));
vi.mock('@/hooks/useLicenceStatus', () => ({ useLicenceStatus: () => ({ data: undefined }) }));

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

  it('opens via the hamburger, moves focus in, locks body scroll', async () => {
    render(<DashboardShell>x</DashboardShell>);
    const trigger = hamburger();
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('sidebar-backdrop')).toBeTruthy();
    // Focus moves on the next animation frame, once the drawer is visible.
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Zatvori meni' }))
    );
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

  it('keeps the sidebar title on one line with the full text reachable', () => {
    render(<DashboardShell>x</DashboardShell>);
    const title = screen.getByText('Upravljanje lokalom');
    expect(title.getAttribute('title')).toBe('Upravljanje lokalom');
  });

  it('traps Tab and Shift+Tab inside the open drawer', () => {
    render(<DashboardShell>x</DashboardShell>);
    const trigger = hamburger();
    fireEvent.click(trigger);
    const aside = document.getElementById('dashboard-sidebar')!;
    const items = Array.from(aside.querySelectorAll<HTMLElement>('a[href], button'));
    const first = items[0];
    const last = items[items.length - 1];
    last.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);
    // Focus that escaped to the page behind is pulled back in.
    trigger.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(aside.contains(document.activeElement)).toBe(true);
  });

  it('makes the page behind the drawer inert while open, and restores it on close', () => {
    const { container } = render(
      <>
        <DashboardShell>x</DashboardShell>
        <Footer />
      </>
    );
    const main = container.querySelector('main')!;
    const header = container.querySelector('header')!;
    const footer = screen.getByRole('contentinfo');
    const background = main.parentElement!;
    background.setAttribute('aria-hidden', 'false');
    footer.setAttribute('inert', 'preserved');
    fireEvent.click(hamburger());
    expect(main.closest('[inert]')).toBe(background);
    expect(header.closest('[inert]')).toBe(background);
    expect(footer.getAttribute('inert')).toBe('');
    expect(footer.getAttribute('aria-hidden')).toBe('true');
    expect(screen.queryByRole('main')).toBeNull();
    expect(screen.getByTestId('sidebar-backdrop').hasAttribute('inert')).toBe(false);
    expect(document.getElementById('dashboard-sidebar')!.hasAttribute('inert')).toBe(false);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByRole('main')).toBe(main);
    expect(background.hasAttribute('inert')).toBe(false);
    expect(background.getAttribute('aria-hidden')).toBe('false');
    expect(footer.getAttribute('inert')).toBe('preserved');
    expect(footer.hasAttribute('aria-hidden')).toBe(false);
  });

  it('closes the drawer and releases the scroll lock when the viewport crosses to lg', () => {
    let onChange: ((e: { matches: boolean }) => void) | undefined;
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      addEventListener: (_: string, cb: typeof onChange) => {
        if (query === '(min-width: 1024px)') onChange = cb;
      },
      removeEventListener: () => {
        if (query === '(min-width: 1024px)') onChange = undefined;
      },
    })) as unknown as typeof window.matchMedia;
    try {
      render(<DashboardShell>x</DashboardShell>);
      const trigger = hamburger();
      fireEvent.click(trigger);
      expect(document.body.style.overflow).toBe('hidden');
      act(() => onChange!({ matches: true }));
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(document.body.style.overflow).toBe('');
      expect(document.activeElement).toBe(screen.getByRole('main'));
    } finally {
      window.matchMedia = original;
    }
  });

  it('renders the back-to-top button in the shell', () => {
    render(<DashboardShell>x</DashboardShell>);
    Object.defineProperty(window, 'scrollY', { value: 5000, configurable: true });
    act(() => {
      window.dispatchEvent(new Event('scroll'));
    });
    expect(screen.getByRole('button', { name: 'Nazad na vrh' })).toBeTruthy();
    fireEvent.click(hamburger());
    expect(screen.queryByRole('button', { name: 'Nazad na vrh' })).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    Object.defineProperty(window, 'scrollY', { value: 0, configurable: true });
  });

  it('names rail links when their visual labels are hidden', () => {
    mockPathname = '/';
    render(<DashboardShell>x</DashboardShell>);
    fireEvent.click(screen.getByRole('button', { name: 'Svedi meni' }));
    const label = screen.getByText('Nadzorna ploča');
    // jsdom does not evaluate the desktop media query.
    label.style.display = 'none';
    expect(screen.getByRole('link', { name: 'Nadzorna ploča' })).toBe(label.closest('a'));
  });

  it('desktop collapse shrinks header offset and main padding to the rail', () => {
    const { container } = render(<DashboardShell>x</DashboardShell>);
    expect(container.querySelector('main')!.className).toContain('lg:pl-64');
    fireEvent.click(screen.getByRole('button', { name: 'Svedi meni' }));
    expect(container.querySelector('main')!.className).toContain('lg:pl-16');
    expect(container.querySelector('header')!.className).toContain('lg:left-16');
  });
});
