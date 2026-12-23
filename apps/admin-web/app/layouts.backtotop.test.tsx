/** @author Ald1n <https://ald1n.com> */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';

vi.mock('@/components/LoginBackground', () => ({ LoginBackground: () => null }));

import AuthLayout from './(auth)/layout';
import DeviceLayout from './uredjaj/layout';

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
});
