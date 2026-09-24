import { useCallback, useRef } from 'react';

// Horizontal "no" shake for a failed submit. WAAPI rather than a CSS class:
// it restarts cleanly on every failure (a class that's already applied would
// not re-run for a second identical error) and never remounts the form, so
// typed values survive. Decaying amplitude reads as a head-shake, not a jolt.
const SHAKE_KEYFRAMES: Keyframe[] = [
  { transform: 'translateX(0)' },
  { transform: 'translateX(-6px)' },
  { transform: 'translateX(5px)' },
  { transform: 'translateX(-3px)' },
  { transform: 'translateX(2px)' },
  { transform: 'translateX(0)' },
];

export function useShake<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const shake = useCallback(() => {
    const el = ref.current;
    if (!el || typeof el.animate !== 'function') return;
    // Reduced motion: the error message itself already carries the meaning.
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    el.animate(SHAKE_KEYFRAMES, { duration: 320, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' });
  }, []);
  return [ref, shake] as const;
}
