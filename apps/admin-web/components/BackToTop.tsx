'use client';

import { useEffect, useState } from 'react';
import { ArrowUp } from 'lucide-react';

/**
 * "Nazad na vrh" for every dashboard page. The dashboard has no inner scroll
 * container (neither <main> nor <body> sets overflow), so the window scrolls and
 * that is what we listen to. Shown after one viewport height of scrolling; sits
 * below the mobile drawer and its backdrop.
 *
 * @author Ald1n <https://ald1n.com>
 */
export default function BackToTop() {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const onScroll = () => setVisible(window.scrollY > window.innerHeight);
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    return () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
    };
  }, []);

  if (!visible) return null;

  const toTop = () => {
    const reduce =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    window.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' });
  };

  // Leave room for the fixed footer before accounting for the home indicator.
  return (
    <button
      type="button"
      onClick={toTop}
      aria-label="Nazad na vrh"
      className="fixed right-4 bottom-12 supports-[right:max(1rem,env(safe-area-inset-right))]:right-[max(1rem,env(safe-area-inset-right))] supports-[bottom:max(1rem,env(safe-area-inset-bottom))]:bottom-[calc(2rem_+_max(1rem,env(safe-area-inset-bottom)))] z-30 flex h-11 w-11 items-center justify-center rounded-full border border-gray-200 bg-white text-gray-700 shadow-lg transition-colors hover:bg-gray-100 motion-reduce:transition-none dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:focus-visible:ring-primary-500"
    >
      <ArrowUp className="h-5 w-5" aria-hidden="true" />
    </button>
  );
}
