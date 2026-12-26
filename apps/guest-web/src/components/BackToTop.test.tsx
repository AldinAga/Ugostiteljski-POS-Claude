/** @author Ald1n <https://ald1n.com> */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { setLang } from '@/i18n';
import { BackToTop } from './BackToTop';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const scrollTo = vi.fn();

function mockReducedMotion(reduce: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: reduce && query === '(prefers-reduced-motion: reduce)',
  }));
}

function scrollYTo(y: number) {
  act(() => {
    vi.stubGlobal('scrollY', y);
    window.dispatchEvent(new Event('scroll'));
  });
}

beforeEach(() => {
  setLang('sr');
  vi.stubGlobal('innerHeight', 800);
  vi.stubGlobal('scrollY', 0);
  vi.stubGlobal('scrollTo', scrollTo);
  scrollTo.mockClear();
  mockReducedMotion(false);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(<BackToTop />));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const button = () => host.querySelector<HTMLButtonElement>('button[aria-label="Nazad na vrh"]');

describe('BackToTop', () => {
  it('is hidden until the guest scrolls past one viewport height', () => {
    expect(button()).toBeNull();
    scrollYTo(800);
    expect(button()).toBeNull();
    scrollYTo(801);
    expect(button()).not.toBeNull();
  });

  it.each([
    ['sr', 'Nazad na vrh'],
    ['en', 'Back to top'],
    ['de', 'Nach oben'],
  ] as const)('labels the button in %s', (lang, label) => {
    act(() => setLang(lang));
    scrollYTo(1500);
    expect(host.querySelector(`button[aria-label="${label}"]`)).not.toBeNull();
  });

  it('scrolls smoothly to the top on click', () => {
    scrollYTo(1500);
    act(() => button()!.click());
    expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' });
  });

  it('scrolls instantly when the guest prefers reduced motion', () => {
    mockReducedMotion(true);
    scrollYTo(1500);
    act(() => button()!.click());
    expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'auto' });
  });

  it('hides while a modal sheet is open and reappears when it closes', async () => {
    scrollYTo(1500);
    expect(button()).not.toBeNull();
    const sheet = document.createElement('div');
    sheet.setAttribute('aria-modal', 'true');
    try {
      await act(async () => {
        document.body.appendChild(sheet);
      });
      expect(button()).toBeNull();
    } finally {
      await act(async () => {
        sheet.remove();
      });
    }
    expect(button()).not.toBeNull();
  });
});
