/** @author Ald1n <https://ald1n.com> */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import BackToTop from '../BackToTop';

const scrollTo = vi.fn();
const setScroll = (y: number) => {
  Object.defineProperty(window, 'scrollY', { value: y, configurable: true });
  act(() => {
    window.dispatchEvent(new Event('scroll'));
  });
};
const mockReducedMotion = (reduce: boolean) => {
  window.matchMedia = ((query: string) => ({
    matches: reduce && query.includes('prefers-reduced-motion'),
    media: query,
  })) as unknown as typeof window.matchMedia;
};

afterEach(() => {
  scrollTo.mockReset();
  setScroll(0);
});
window.scrollTo = scrollTo as unknown as typeof window.scrollTo;

describe('BackToTop', () => {
  it('is hidden until the user has scrolled past one viewport height', () => {
    render(<BackToTop />);
    const name = { name: 'Nazad na vrh' };
    expect(screen.queryByRole('button', name)).toBeNull();
    setScroll(window.innerHeight);
    expect(screen.queryByRole('button', name)).toBeNull();
    setScroll(window.innerHeight + 1);
    expect(screen.getByRole('button', name)).toBeTruthy();
    setScroll(0);
    expect(screen.queryByRole('button', name)).toBeNull();
  });

  it('scrolls smoothly to the top', () => {
    mockReducedMotion(false);
    render(<BackToTop />);
    setScroll(5000);
    fireEvent.click(screen.getByRole('button', { name: 'Nazad na vrh' }));
    expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' });
  });

  it('scrolls instantly when the user prefers reduced motion', () => {
    mockReducedMotion(true);
    render(<BackToTop />);
    setScroll(5000);
    const button = screen.getByRole('button', { name: 'Nazad na vrh' });
    fireEvent.click(button);
    expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'auto' });
  });
});
