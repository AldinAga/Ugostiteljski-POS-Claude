import { useEffect, useState, type RefObject } from 'react';
import styles from './BackToTop.module.css';

/** Floating "Nazad na vrh" for a scrollable board. `target` is the element that actually scrolls. */
export function BackToTop({ target: ref }: { target: RefObject<HTMLElement> }) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const target = ref.current;
    if (!target) return;
    const update = () => setVisible(target.scrollTop > target.clientHeight);
    target.addEventListener('scroll', update, { passive: true });
    return () => target.removeEventListener('scroll', update);
  }, [ref]);

  if (!visible) return null;

  const onClick = () => {
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    ref.current?.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' });
  };

  return (
    <button type="button" className={styles.btn} aria-label="Nazad na vrh" onClick={onClick}>
      <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" focusable="false">
        <path
          d="M12 5l-7 7m7-7l7 7M12 5v14"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </button>
  );
}
