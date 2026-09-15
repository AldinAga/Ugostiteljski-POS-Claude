/**
 * Small hand-drawn line icons for the catalog's category.icon keywords (seed.ts: 'coffee',
 * 'glass', 'pizza', 'meat', 'cake'). Deliberately not an icon library dependency -- this is
 * the only place the app would need one, and five paths are cheaper than a package. Every
 * icon is a single-colour stroke on `currentColor` so the wrapper controls colour, matching
 * how .product-tile-image / .category-tab already work.
 */
import type { ReactNode } from 'react';

type IconName = 'coffee' | 'glass' | 'pizza' | 'meat' | 'cake';

const ICON_PATHS: Record<IconName, ReactNode> = {
  coffee: (
    <>
      <path d="M4 8h13v6a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5V8Z" />
      <path d="M17 10h1.5a2.5 2.5 0 0 1 0 5H17" />
      <path d="M8 4.5c0 .8-.7 1-.7 1.8s.7 1 .7 1.8" />
      <path d="M12 4.5c0 .8-.7 1-.7 1.8s.7 1 .7 1.8" />
    </>
  ),
  glass: (
    <>
      <path d="M6 3h12l-1.5 15.5a2 2 0 0 1-2 1.5h-5a2 2 0 0 1-2-1.5L6 3Z" />
      <path d="M6.7 8h10.6" />
    </>
  ),
  pizza: (
    <>
      <path d="M4 5.5 12 21l8-15.5A19.7 19.7 0 0 0 4 5.5Z" />
      <circle cx="11" cy="10" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="14.5" cy="13" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="10" cy="14.5" r="0.9" fill="currentColor" stroke="none" />
    </>
  ),
  meat: (
    <>
      <path d="M15 4c3 0 5 2 5 4.5 0 1.8-1 3-2.3 3.8" />
      <path d="M6.5 20.5c-1.7-1.7-2-4.3-.7-6.2L14.3 4.8c1.6-1.6 4.2-1.6 5.8 0 1.6 1.6 1.6 4.2 0 5.8L9.6 21.1c-1 1-2.4 1-3.4 0Z" />
      <path d="M11 9.5 15 13.5" />
    </>
  ),
  cake: (
    <>
      <path d="M4 12h16v6a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-6Z" />
      <path d="M4 12c0-2.5 2-3.5 4-3.5s3 1 4 1 2-1 4-1 4 1 4 3.5" />
      <path d="M12 8.5V5" />
      <path d="M12 5c-.8 0-1.2-.6-1.2-1.2S11.2 2.5 12 2.5s1.2.6 1.2 1.3S12.8 5 12 5Z" />
    </>
  ),
};

const DEFAULT_ICON: IconName = 'coffee';

export function CategoryIcon({ icon, className }: { icon?: string | null; className?: string }) {
  const name = (icon && icon in ICON_PATHS ? icon : DEFAULT_ICON) as IconName;
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      {ICON_PATHS[name]}
    </svg>
  );
}
