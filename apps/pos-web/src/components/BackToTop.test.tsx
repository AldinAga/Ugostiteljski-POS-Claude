import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createRef, type RefObject } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { BackToTop } from './BackToTop';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let panel: HTMLDivElement;
let scrollTo: ReturnType<typeof vi.fn>;
const panelRef: RefObject<HTMLDivElement | null> = createRef<HTMLDivElement>();

function setScroll(top: number) {
  panel.scrollTop = top;
  act(() => {
    panel.dispatchEvent(new Event('scroll'));
  });
}

function mockReducedMotion(reduce: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: reduce && query.includes('prefers-reduced-motion'),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
}

const button = () => host.querySelector<HTMLButtonElement>('button.back-to-top');

describe('BackToTop', () => {
  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    panel = document.createElement('div');
    panel.innerHTML = '<button id="first">Prvi</button><button>Drugi</button>';
    document.body.appendChild(panel);
    // jsdom has no layout: the panel is one 600px screen tall and 2400px of content.
    Object.defineProperty(panel, 'clientHeight', { value: 600, configurable: true });
    Object.defineProperty(panel, 'scrollHeight', { value: 2400, configurable: true });
    scrollTo = vi.fn();
    panel.scrollTo = scrollTo as unknown as typeof panel.scrollTo;
    (panelRef as { current: HTMLDivElement | null }).current = panel;
    mockReducedMotion(false);
    act(() => root.render(<BackToTop scrollRef={panelRef} />));
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    panel.remove();
  });

  it('is absent until the panel has scrolled past its first screen', () => {
    expect(button()).toBeNull();
    setScroll(500);
    expect(button()).toBeNull();
    setScroll(601);
    expect(button()).not.toBeNull();
  });

  it('is a real button with a Serbian accessible name', () => {
    setScroll(900);
    expect(button()?.type).toBe('button');
    expect(button()?.getAttribute('aria-label')).toBe('Nazad na vrh');
  });

  it('hides again once the panel is back at the top', () => {
    setScroll(900);
    setScroll(0);
    expect(button()).toBeNull();
  });

  it('scrolls the panel to the top, smoothly by default', () => {
    setScroll(900);
    act(() => button()?.click());
    expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' });
  });

  it('does not animate when the user prefers reduced motion', () => {
    mockReducedMotion(true);
    setScroll(900);
    act(() => button()?.click());
    expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'auto' });
  });

  it('keeps keyboard focus inside the panel instead of dropping it on the page', () => {
    setScroll(900);
    button()?.focus();
    act(() => button()?.click());
    expect(document.activeElement?.id).toBe('first');
  });

  it('is placed at the bottom-right corner of the panel, not of the viewport', () => {
    panel.getBoundingClientRect = () =>
      ({ right: window.innerWidth - 380, bottom: window.innerHeight - 20 }) as DOMRect;
    setScroll(900);
    expect(button()?.style.getPropertyValue('--btt-right')).toBe('380px');
    expect(button()?.style.getPropertyValue('--btt-bottom')).toBe('20px');
  });
});
