import { useEffect } from 'react';
import { create } from 'zustand';

type Theme = 'light' | 'dark';

const STORAGE_KEY = 'theme';

function readInitialTheme(): Theme {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored === 'light' || stored === 'dark') return stored;
  } catch {
    // Storage blocked (private mode, kiosk policy) — fall through to the default.
  }
  return 'light';
}

function applyTheme(theme: Theme) {
  const root = document.documentElement;
  root.classList.remove('light', 'dark');
  root.classList.add(theme);
  // Native controls (scrollbars, form widgets) follow the app theme too.
  root.style.colorScheme = theme;
  try {
    localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    // Non-fatal: the theme still applies for this session.
  }
}

type ViewTransitionDocument = Document & {
  startViewTransition?: (update: () => void) => { ready: Promise<void> };
};

interface ThemeState {
  theme: Theme;
  setTheme: (theme: Theme) => void;
  /**
   * Flips the theme. With an origin (the toggle's click point) and View
   * Transitions support, the new theme is revealed as a circle growing out of
   * that point — a rare, deliberate action, so it gets the one piece of
   * ceremony on this screen. Without support, or with reduced motion, it's an
   * instant swap.
   */
  toggleTheme: (origin?: { x: number; y: number }) => void;
}

// Shared store, not per-component state: App applies the theme on boot and a
// toggle on any screen must flip the same value, not a private copy of it.
export const useThemeStore = create<ThemeState>((set, get) => ({
  theme: readInitialTheme(),
  setTheme: (theme) => {
    applyTheme(theme);
    set({ theme });
  },
  toggleTheme: (origin) => {
    const next: Theme = get().theme === 'light' ? 'dark' : 'light';
    const doc = document as ViewTransitionDocument;
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    if (!origin || !doc.startViewTransition || reduceMotion) {
      get().setTheme(next);
      return;
    }

    const transition = doc.startViewTransition(() => get().setTheme(next));
    transition.ready
      .then(() => {
        const radius = Math.hypot(
          Math.max(origin.x, window.innerWidth - origin.x),
          Math.max(origin.y, window.innerHeight - origin.y)
        );
        document.documentElement.animate(
          {
            clipPath: [
              `circle(0px at ${origin.x}px ${origin.y}px)`,
              `circle(${radius}px at ${origin.x}px ${origin.y}px)`,
            ],
          },
          {
            duration: 420,
            easing: 'cubic-bezier(0.77, 0, 0.175, 1)',
            pseudoElement: '::view-transition-new(root)',
          }
        );
      })
      .catch(() => {
        // Transition skipped (e.g. tab hidden) — the theme itself is already applied.
      });
  },
}));

export function useTheme() {
  const theme = useThemeStore((state) => state.theme);
  const setTheme = useThemeStore((state) => state.setTheme);
  const toggleTheme = useThemeStore((state) => state.toggleTheme);

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  return { theme, setTheme, toggleTheme };
}
