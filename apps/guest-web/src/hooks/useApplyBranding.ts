import { useEffect } from 'react';
import { useSessionStore } from '@/stores/session';
import { deriveAccentPalette } from '@/utils/color';

// Theme-independent tokens are set directly. The three that differ between the light and dark
// theme go through --tenant-* inputs instead: styles/index.css and theme-dark.css pick the right
// one per prefers-color-scheme, which an inline :root override of --color-accent* could not.
const OVERRIDDEN_PROPERTIES = [
  '--color-accent-fill',
  '--color-accent-fill-hover',
  '--color-accent-fill-top',
  '--color-accent-fill-top-submit',
  '--color-on-accent',
  '--tenant-accent',
  '--tenant-accent-soft',
  '--tenant-accent-text',
  '--tenant-accent-dark',
  '--tenant-accent-soft-dark',
  '--tenant-accent-text-dark',
] as const;

/**
 * Applies the current session's tenant branding (accent colour) as inline custom-property
 * overrides on the root element. Inline styles on :root beat the stylesheet's own :root rule
 * (equal specificity, later/inline wins), so this needs no !important and no build step --
 * an unbranded tenant (no primaryColor, or a value that fails to parse) simply never sets
 * these properties and guest-web keeps its own default saffron palette untouched.
 *
 * Call once, near the app root (App.tsx) -- reacts to session changes so switching tables
 * (a fresh QR redeem) re-applies branding for whichever tenant that table belongs to, and
 * clears overrides on logout/session-clear rather than leaving a stale colour behind.
 */
export function useApplyBranding() {
  const primaryColor = useSessionStore((state) => state.session?.branding?.primaryColor);

  useEffect(() => {
    const root = document.documentElement;
    const palette = primaryColor ? deriveAccentPalette(primaryColor) : null;

    if (!palette) {
      for (const prop of OVERRIDDEN_PROPERTIES) root.style.removeProperty(prop);
      return;
    }

    root.style.setProperty('--tenant-accent', palette.accent);
    root.style.setProperty('--tenant-accent-soft', palette.accentSoft);
    root.style.setProperty('--tenant-accent-text', palette.accentText);
    root.style.setProperty('--tenant-accent-dark', palette.accentDark);
    root.style.setProperty('--tenant-accent-soft-dark', palette.accentSoftDark);
    root.style.setProperty('--tenant-accent-text-dark', palette.accentTextDark);
    root.style.setProperty('--color-accent-fill', palette.accentFill);
    root.style.setProperty('--color-accent-fill-hover', palette.accentFillHover);
    // The palette picks on-accent text with readableTextColor and keeps the fill flat (the
    // gradient's lighter stops equal the fill), so contrast holds over the whole control.
    root.style.setProperty('--color-accent-fill-top', palette.accentFillTop);
    root.style.setProperty('--color-accent-fill-top-submit', palette.accentFillTop);
    root.style.setProperty('--color-on-accent', palette.onAccent);

    return () => {
      for (const prop of OVERRIDDEN_PROPERTIES) root.style.removeProperty(prop);
    };
  }, [primaryColor]);
}
