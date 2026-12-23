import { useEffect, useState, type CSSProperties, type RefObject } from 'react';

interface BackToTopProps {
  /** The element that actually scrolls (the till scrolls inner panels, never the window). */
  scrollRef: RefObject<HTMLElement | null>;
  /** True inside a modal: the button must sit above the dialog overlay. */
  inDialog?: boolean;
}

interface Placement {
  visible: boolean;
  right: number;
  bottom: number;
}

const HIDDEN: Placement = { visible: false, right: 0, bottom: 0 };

const FOCUSABLE = 'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled])';

/**
 * "Nazad na vrh" for a scrolling panel. It is pinned (position: fixed) to the bottom-right corner
 * of THAT panel, not of the viewport: on the orders screen the viewport corner is the cart, and the
 * button must never cover "Pošalji u kuhinju" or "Naplati". Shown once the panel has scrolled past
 * its first screen. The owner's rule for every screen that scrolls (admin-web has the same
 * control, apps/admin-web/components/BackToTop.tsx).
 *
 * @author Ald1n <https://ald1n.com>
 */
export function BackToTop({ scrollRef, inDialog = false }: BackToTopProps) {
  const [place, setPlace] = useState<Placement>(HIDDEN);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      const next: Placement = {
        visible: el.scrollTop > el.clientHeight,
        right: Math.max(0, Math.round(window.innerWidth - rect.right)),
        bottom: Math.max(0, Math.round(window.innerHeight - rect.bottom)),
      };
      setPlace((prev) =>
        prev.visible === next.visible && prev.right === next.right && prev.bottom === next.bottom
          ? prev
          : next
      );
    };
    update();
    el.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    return () => {
      el.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, [scrollRef]);

  if (!place.visible) return null;

  function toTop() {
    const el = scrollRef.current;
    if (!el) return;
    const reduce =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    // The button unmounts once the panel is back at the top; park keyboard focus on the first
    // control of the panel instead of dropping it on <body>.
    el.querySelector<HTMLElement>(FOCUSABLE)?.focus({ preventScroll: true });
    el.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' });
  }

  return (
    <button
      type="button"
      className={`back-to-top${inDialog ? ' back-to-top--dialog' : ''}`}
      style={
        {
          '--btt-right': `${place.right}px`,
          '--btt-bottom': `${place.bottom}px`,
        } as CSSProperties
      }
      onClick={toTop}
      aria-label="Nazad na vrh"
    >
      <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
        <path
          d="M12 19V5M5 12l7-7 7 7"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </button>
  );
}
