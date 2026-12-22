import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { BackToTop } from './BackToTop';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function board(scrollTop: number) {
  const el = document.createElement('div');
  Object.defineProperty(el, 'clientHeight', { value: 800 });
  el.scrollTop = scrollTop;
  el.scrollTo = vi.fn() as unknown as typeof el.scrollTo;
  return el;
}
const scrollTo = (el: HTMLElement, top: number) => {
  el.scrollTop = top;
  fireEvent.scroll(el);
};

describe('BackToTop', () => {
  it('is hidden at the top and within the first screen', () => {
    const el = board(0);
    render(<BackToTop target={{ current: el }} />);
    expect(screen.queryByRole('button')).toBeNull();
    scrollTo(el, 800);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows after the first screen with a Serbian label, hides again at top', () => {
    const el = board(0);
    render(<BackToTop target={{ current: el }} />);
    scrollTo(el, 801);
    expect(screen.getByRole('button', { name: 'Nazad na vrh' })).toBeInTheDocument();
    scrollTo(el, 0);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('click scrolls the board to the top, smooth by default', () => {
    const el = board(2000);
    render(<BackToTop target={{ current: el }} />);
    fireEvent.scroll(el);
    fireEvent.click(screen.getByRole('button'));
    expect(el.scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' });
  });

  it('does not animate under prefers-reduced-motion', () => {
    window.matchMedia = vi
      .fn()
      .mockReturnValue({ matches: true }) as unknown as typeof window.matchMedia;
    const el = board(2000);
    render(<BackToTop target={{ current: el }} />);
    fireEvent.scroll(el);
    fireEvent.click(screen.getByRole('button'));
    expect(el.scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'auto' });
    // @ts-expect-error cleanup of the stub
    delete window.matchMedia;
  });
});
