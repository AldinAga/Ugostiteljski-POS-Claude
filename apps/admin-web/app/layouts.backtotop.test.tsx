/** @author Ald1n <https://ald1n.com> */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';

vi.mock('@/components/LoginBackground', () => ({ LoginBackground: () => null }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock('@/lib/report-crash', () => ({ reportCrash: vi.fn() }));

import AuthLayout from './(auth)/layout';
import DeviceLayout from './uredjaj/layout';
import NotFound from './not-found';
import ErrorPage from './error';

afterEach(() => {
  cleanup();
  Object.defineProperty(window, 'scrollY', { value: 0, configurable: true });
});

function scrollPastFirstScreen() {
  Object.defineProperty(window, 'scrollY', { value: window.innerHeight + 50, configurable: true });
  act(() => {
    window.dispatchEvent(new Event('scroll'));
  });
}

describe('Nazad na vrh izvan dashboarda', () => {
  it.each([
    ['prijava i aktivacija', AuthLayout],
    ['uredjaj', DeviceLayout],
  ])('layout %s ima dugme posle prvog ekrana skrola', (_name, Layout) => {
    render(
      <Layout>
        <p>sadrzaj</p>
      </Layout>
    );
    expect(screen.queryByRole('button', { name: 'Nazad na vrh' })).toBeNull();
    scrollPastFirstScreen();
    expect(screen.getByRole('button', { name: 'Nazad na vrh' })).toBeTruthy();
  });

  it.each([
    ['404', () => <NotFound />],
    ['greska u segmentu', () => <ErrorPage error={new globalThis.Error('x')} reset={() => {}} />],
  ])('stranica %s ima dugme posle prvog ekrana skrola', (_name, page) => {
    render(page());
    scrollPastFirstScreen();
    expect(screen.getByRole('button', { name: 'Nazad na vrh' })).toBeTruthy();
  });
});
