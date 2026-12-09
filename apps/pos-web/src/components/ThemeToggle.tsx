import type { MouseEvent } from 'react';
import { useTheme } from '@/hooks';

function SunIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
    </svg>
  );
}

function MoonIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
    </svg>
  );
}

/**
 * Light/dark switch. Both icons stay mounted and cross-fade with a quarter
 * turn, so the swap reads as one icon becoming the other rather than a pop.
 * The click point is handed to the store so the new theme can grow out of it.
 */
export function ThemeToggle() {
  const { theme, toggleTheme } = useTheme();
  const isDark = theme === 'dark';

  function handleClick(event: MouseEvent<HTMLButtonElement>) {
    // Keyboard activation reports 0,0 — grow from the button's centre instead.
    const rect = event.currentTarget.getBoundingClientRect();
    const fromPointer = event.clientX !== 0 || event.clientY !== 0;
    toggleTheme({
      x: fromPointer ? event.clientX : rect.left + rect.width / 2,
      y: fromPointer ? event.clientY : rect.top + rect.height / 2,
    });
  }

  return (
    <button
      type="button"
      className="theme-toggle"
      data-theme-state={theme}
      onClick={handleClick}
      aria-label={isDark ? 'Uključi svetlu temu' : 'Uključi tamnu temu'}
      title={isDark ? 'Svetla tema' : 'Tamna tema'}
    >
      <span className="theme-toggle-icon theme-toggle-icon--sun">
        <SunIcon />
      </span>
      <span className="theme-toggle-icon theme-toggle-icon--moon">
        <MoonIcon />
      </span>
    </button>
  );
}
